const crypto = require('crypto');
const { Telegraf, Markup } = require('telegraf');
const { evaluateEssay } = require('./claude');
const { formatEvaluation, escapeHtml, splitLongText } = require('./format');
const store = require('./store');
const { buildExcelReport } = require('./report');

const BOT_TOKEN = process.env.BOT_TOKEN;
const GROUP_ID = process.env.GROUP_ID; // a'zolikni tekshirish guruhi
const ESSE_GROUP_ID = process.env.ESSE_GROUP_ID;
// MANUAL_MODE=1 — esselar AI bilan baholanmaydi, faqat adminga yuboriladi va /jamlash orqali yig'iladi
const MANUAL_MODE = process.env.MANUAL_MODE === '1'; // natijalar e'lon qilinadigan esse guruhi
const ADMIN_ID = process.env.ADMIN_ID;
// Esselar navbatda yig'iladi; navbat shuncha essega yetganda API'ga ketma-ket yuboriladi (kesh arzonlashadi).
// Natijalar faqat /yakunlash bosilganda e'lon qilinadi.
const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || '30', 10);
let queueRunning = false;

if (!BOT_TOKEN || !GROUP_ID || !ADMIN_ID) {
  console.error('BOT_TOKEN, GROUP_ID va ADMIN_ID Railway Variables bo\'limida sozlanishi shart!');
  process.exit(1);
}

if (!ESSE_GROUP_ID) {
  console.warn('ESSE_GROUP_ID sozlanmagan: /yakunlash guruhga yubormaydi!');
}

const bot = new Telegraf(BOT_TOKEN);

bot.use((ctx, next) => {
  if (ctx.chat && ctx.chat.type !== 'private') {
    return;
  }
  return next();
});

const sessions = new Map();

function isAdmin(ctx) {
  return String(ctx.from.id) === String(ADMIN_ID);
}

async function isGroupMember(ctx) {
  try {
    const member = await ctx.telegram.getChatMember(GROUP_ID, ctx.from.id);
    return ['creator', 'administrator', 'member'].includes(member.status);
  } catch (e) {
    console.error('Guruh a\'zoligini tekshirishda xato:', e.message);
    return false;
  }
}

function getUserLabel(from) {
  const username = from.username ? `@${from.username}` : null;
  const fullName = [from.first_name, from.last_name].filter(Boolean).join(' ');
  return username ? `${fullName} (${username})` : fullName || `ID:${from.id}`;
}

function wordCount(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function looksLikeName(text) {
  const trimmed = text.trim();
  const words = trimmed.split(/\s+/);
  if (words.length < 1 || words.length > 3) return false;
  const namePattern = /^[A-ZА-ЯЎҚҒҲЁ][a-zа-яўқғҳёʻ']*$/;
  return words.every((w) => namePattern.test(w));
}

function looksLikeTopic(text) {
  const wc = wordCount(text);
  const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim().length > 0).length;
  if (looksLikeName(text)) return false;
  return wc >= 3 && wc <= 40 && paragraphs <= 1;
}

function looksLikeEssay(text) {
  return wordCount(text) >= 100;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Guruhga xabar yuborishning "xavfsiz" varianti — flood-limit (Telegram cheklovi)
// yuz bersa avtomatik kutib qayta uradi, va har xabardan keyin kichik pauza qo'yadi
async function sendGroupMessageSafe(chatId, text, opts) {
  const MAX_TRIES = 4;
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    try {
      const res = await bot.telegram.sendMessage(chatId, text, opts);
      await sleep(700); // guruh flood-limitidan saqlanish uchun kichik pauza
      return res;
    } catch (e) {
      const retryAfter = e?.response?.parameters?.retry_after || e?.parameters?.retry_after;
      if (retryAfter) {
        console.warn(`Flood control: ${retryAfter}s kutamiz...`);
        await sleep((retryAfter + 1) * 1000);
        continue;
      }
      if (attempt < MAX_TRIES) {
        await sleep(1500 * attempt);
        continue;
      }
      throw e;
    }
  }
}

// ============ Guruhga xabar havolasini yasash ============

let groupChatInfoCache = null;
async function getGroupChatInfo() {
  if (!groupChatInfoCache) {
    try {
      groupChatInfoCache = await bot.telegram.getChat(ESSE_GROUP_ID);
    } catch (e) {
      console.error('Guruh ma\'lumotini olishda xato:', e.message);
      groupChatInfoCache = {};
    }
  }
  return groupChatInfoCache;
}

async function buildGroupMessageLink(messageId) {
  const chatInfo = await getGroupChatInfo();
  if (chatInfo.username) {
    return `https://t.me/${chatInfo.username}/${messageId}`;
  }
  const idStr = String(ESSE_GROUP_ID);
  if (idStr.startsWith('-100')) {
    const internalId = idStr.slice(4);
    return `https://t.me/c/${internalId}/${messageId}`;
  }
  return null;
}

bot.start(async (ctx) => {
  const member = await isGroupMember(ctx);
  if (!member) {
    return ctx.reply(
      "❌ Kechirasiz, siz guruh a'zosi emassiz.\n\nXizmatdan foydalanish uchun avval tegishli guruhga a'zo bo'ling."
    );
  }

  if (!isAdmin(ctx) && store.hasSubmittedToday(ctx.from.id)) {
    return ctx.reply(
      "✅ Siz esse yubordingiz, qabul qilindi.\n\n📊 Natijasini kuting — Nargiza Olimovna barcha esselarni yakunlagach e'lon qilinadi."
    );
  }

  const currentTopic = store.getCurrentTopic();
  if (currentTopic) {
    sessions.set(ctx.from.id, { state: 'awaiting_essay_or_topic', defaultTopic: currentTopic });
    return ctx.reply(
      `✅ Xush kelibsiz!\n\n📌 <b>Joriy mavzu:</b>\n"${escapeHtml(currentTopic)}"\n\n📝 <b>Shu mavzuda ESSENING TO'LIQ MATNINI yuboring</b> (bitta xabarda, kamida 100 so'z).\n\n<i>Agar boshqa mavzuda esse yozmoqchi bo'lsangiz, avval o'sha mavzuni (faqat mavzuni, qisqa qilib) yuboring — keyin esse matnini so'rayman.</i>`,
      { parse_mode: 'HTML' }
    );
  }

  sessions.set(ctx.from.id, { state: 'awaiting_topic' });
  return ctx.reply(
    "✅ Xush kelibsiz!\n\n📌 <b>ESSE MAVZUSINI kiriting.</b>\n\n<i>Faqat mavzuni yuboring — esse matnini emas.</i> Qisqa, aniq, bitta xabar qilib yozing.",
    { parse_mode: 'HTML' }
  );
});

bot.command('bekor', (ctx) => {
  sessions.delete(ctx.from.id);
  ctx.reply("Bekor qilindi. Qaytadan boshlash uchun /start bosing.");
});

// ============ ADMIN: Joriy mavzuni o'rnatish ============
// Admin oldindan mavzu kiritib qo'ysa, foydalanuvchilar /start bosganda
// shu mavzuni ko'radi va to'g'ridan-to'g'ri esse yuborsa — shu mavzuda deb qabul qilinadi.
// Agar foydalanuvchi o'zi boshqa mavzu yuborsa — o'sha o'z mavzusida davom etadi (eski tartib).

bot.command('mavzu', async (ctx) => {
  if (!isAdmin(ctx)) return;

  const argText = ctx.message.text.replace(/^\/mavzu(@\S+)?\s*/, '').trim();
  if (argText) {
    store.setCurrentTopic(argText);
    return ctx.reply(
      `✅ Joriy mavzu o'rnatildi:\n"${escapeHtml(argText)}"\n\nEndi foydalanuvchilar /start bosganda shu mavzuni ko'radi. To'g'ridan-to'g'ri esse yuborishsa — shu mavzuda deb qabul qilinadi.\n\nO'chirish uchun: /mavzu_ochirish`,
      { parse_mode: 'HTML' }
    );
  }

  const current = store.getCurrentTopic();
  sessions.set(ctx.from.id, { state: 'admin_awaiting_topic' });
  const currentLine = current
    ? `📌 Hozirgi joriy mavzu:\n"${escapeHtml(current)}"\n\n`
    : "📌 Hozircha joriy mavzu o'rnatilmagan.\n\n";
  return ctx.reply(
    `${currentLine}Yangi joriy mavzuni matn ko'rinishida yuboring.\n\nBekor qilish uchun /bekor bosing.`,
    { parse_mode: 'HTML' }
  );
});

bot.command('mavzu_ochirish', async (ctx) => {
  if (!isAdmin(ctx)) return;
  store.clearCurrentTopic();
  return ctx.reply(
    "✅ Joriy mavzu o'chirildi. Endi har bir foydalanuvchi /start bosganda o'z mavzusini kiritishi kerak bo'ladi (avvalgi tartib)."
  );
});

// ============ ADMIN: Qabulni yakunlash ============

async function askFinalizeConfirm() {
  const pending = store.getAllUnfinalizedSubmissions();
  const stuck = store.getAllFailedOrPending();
  if (pending.length === 0) {
    return bot.telegram.sendMessage(ADMIN_ID, "Hozircha yakunlanadigan esse yo'q — hammasi yakunlangan yoki hech kim topshirmagan.");
  }
  let note = '';
  if (stuck.length > 0) {
    note = `\n\n⚠️ ${stuck.length} ta esse baholanmadi va e'londa BO'LMAYDI: ${stuck.map((x) => x.fullName).join(', ')}`;
  }
  await bot.telegram.sendMessage(
    ADMIN_ID,
    `${pending.length} ta esse baholangan va e'lonni kutmoqda.\n\nBarchasining natijasini talabgorlarga yuboraman, GURUHGA e'lon qilaman, TOP-3 reyting chiqaraman va hisobot tayyorlayman. Davom etaymi?${note}${usageSummary(pending) ? '\n\n' + usageSummary(pending) : ''}`,
    Markup.inlineKeyboard([
      [Markup.button.callback('✅ Ha, yakunlash', 'finalize_confirm')],
      [Markup.button.callback('❌ Bekor qilish', 'finalize_cancel')],
    ])
  );
  for (const x of stuck) {
    await bot.telegram
      .sendMessage(ADMIN_ID, `⚠️ ${escapeHtml(x.fullName)} — xato: ${escapeHtml(x.errorMessage || 'noma\'lum')}`, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback("🔄 Qayta urinib ko'rish", `retry_${x.id}`)]]),
      })
      .catch(() => {});
  }
}

bot.command('yakunlash', async (ctx) => {
  if (!isAdmin(ctx)) return;
  if (!ESSE_GROUP_ID) return ctx.reply('⚠️ ESSE_GROUP_ID Railway Variables da sozlanmagan. Natijalar guruhga yuborilmaydi.');
  if (queueRunning) return ctx.reply('⏳ Esselar hozir baholanmoqda. Tugagach o\'zim xabar beraman.');

  const waiting = store.getAllFailedOrPending();
  if (waiting.length === 0) {
    return askFinalizeConfirm();
  }

  const progressMsg = await ctx.reply(`⏳ ${waiting.length} ta esse baholanmoqda... (navbatdagi 30 tagacha bo'lmagan qoldiq)`);
  // Uzoq ish — handler vaqt chegarasiga tushmasligi uchun orqa fonda ishlaydi
  processQueue(async (done, total) => {
    if (done % 5 === 0 && done !== total) {
      await bot.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, undefined, `⏳ Baholanmoqda: ${done}/${total}`);
    }
  })
    .then(async (r) => {
      if (r && r.busy) return;
      await bot.telegram.sendMessage(ADMIN_ID, `✅ Baholash tugadi: ${r.ok} ta muvaffaqiyatli${r.failed ? `, ⚠️ ${r.failed} tasida xato` : ''}. 💵 $${r.costUsd.toFixed(2)}`);
      await askFinalizeConfirm();
    })
    .catch((e) => {
      console.error('Yakunlashdagi baholashda xato:', e);
      bot.telegram.sendMessage(ADMIN_ID, `⚠️ Baholashda xato: ${e.message}`).catch(() => {});
    });
});

bot.action('finalize_cancel', async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx)) return;
  await ctx.editMessageText('Bekor qilindi.');
});

bot.action('finalize_confirm', async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx)) return;
  if (!ESSE_GROUP_ID) return ctx.reply('⚠️ ESSE_GROUP_ID Railway Variables da sozlanmagan. Natijalar guruhga yuborilmaydi.');

  const pending = store.getAllUnfinalizedSubmissions();
  if (pending.length === 0) {
    return ctx.editMessageText('Yuborish uchun natija topilmadi.');
  }

  await ctx.editMessageText(`⏳ ${pending.length} ta natija qayta ishlanmoqda... Bu biroz vaqt olishi mumkin.`);

  // 1) Har biriga shaxsiy natija yuborish
  let sentCount = 0;
  for (const sub of pending) {
    try {
      const personalHeader =
        `Assalomu alaykum, <b>${escapeHtml(sub.fullName)}</b>!\n` +
        `📌 Mavzu: ${escapeHtml(sub.topic)}\n\n` +
        `Essangizning tahlili va natijasi quyida:\n\n`;
      const fullMessage = personalHeader + sub.resultText;
      for (const chunk of splitLongText(fullMessage)) {
        await bot.telegram.sendMessage(sub.userId, chunk, { parse_mode: 'HTML' });
      }
      sentCount++;
    } catch (e) {
      console.error(`Foydalanuvchi ${sub.userId} ga yuborishda xato:`, e.message);
    }
  }

  // 2) Har birini GURUHGA e'lon qilish (ism-familiya + esse matni + tahlil), orada ➡️➡️➡️ ajratgich
  //    MUHIM: flood-limitdan saqlanish uchun sendGroupMessageSafe ishlatiladi, xato bo'lsa adminga xabar beriladi
  const groupLinks = {}; // submissionId -> link
  const groupFailures = [];
  for (const sub of pending) {
    try {
      const groupHeader =
        `👤 <b>${escapeHtml(sub.fullName)}</b>\n` +
        `📌 Mavzu: ${escapeHtml(sub.topic)}\n` +
        `📊 Natija: <b>${sub.total} / 24 → ${sub.total75} / 75</b>\n\n` +
        `📝 <b>Esse matni:</b>\n\n${escapeHtml(sub.essayText)}`;

      let firstMessageId = null;
      for (const chunk of splitLongText(groupHeader)) {
        const sentMsg = await sendGroupMessageSafe(ESSE_GROUP_ID, chunk, { parse_mode: 'HTML' });
        if (!firstMessageId && sentMsg) firstMessageId = sentMsg.message_id;
      }

      for (const chunk of splitLongText(sub.resultText)) {
        await sendGroupMessageSafe(ESSE_GROUP_ID, chunk, { parse_mode: 'HTML' });
      }

      if (firstMessageId) {
        const link = await buildGroupMessageLink(firstMessageId);
        if (link) groupLinks[sub.id] = link;
      }

      await sendGroupMessageSafe(ESSE_GROUP_ID, '➡️➡️➡️');
    } catch (e) {
      console.error(`Guruhga yuborishda xato (esse ${sub.id}):`, e.message);
      groupFailures.push(sub.fullName);
    }
  }

  if (groupFailures.length > 0) {
    await bot.telegram
      .sendMessage(
        ADMIN_ID,
        `⚠️ Quyidagi ${groupFailures.length} ta essening guruhga yuborilishida xato bo'ldi:\n${groupFailures.map((n) => `— ${escapeHtml(n)}`).join('\n')}`,
        { parse_mode: 'HTML' }
      )
      .catch(() => {});
  }

  // 3) TOP-3 reyting (teng ball bo'lsa, hammasi shu o'ringa kiradi)
  try {
    const sorted = [...pending].sort((a, b) => b.total75 - a.total75);
    const distinctScores = [...new Set(sorted.map((s) => s.total75))].slice(0, 3);
    const medals = ['🥇', '🥈', '🥉'];
    const rankLabels = ['1-o\'rin', '2-o\'rin', '3-o\'rin'];

    let leaderboardMsg = '🏆 <b>TOP-3 NATIJALAR</b>\n\n';
    distinctScores.forEach((score, idx) => {
      const people = sorted.filter((s) => s.total75 === score);
      leaderboardMsg += `${medals[idx]} <b>${rankLabels[idx]} — ${score} ball</b>\n`;
      people.forEach((p) => {
        leaderboardMsg += `👤 ${escapeHtml(p.fullName)}\n`;
        const link = groupLinks[p.id];
        if (link) {
          leaderboardMsg += `📝 <a href="${link}">Esseni o'qish</a>\n`;
        }
        leaderboardMsg += '\n';
      });
    });

    for (const chunk of splitLongText(leaderboardMsg)) {
      await sendGroupMessageSafe(ESSE_GROUP_ID, chunk, { parse_mode: 'HTML', disable_web_page_preview: true });
    }
  } catch (e) {
    console.error('TOP-3 reyting yuborishda xato:', e.message);
  }

  // 4) Excel hisobot + yakunlash
  try {
    const buffer = await buildExcelReport(pending);
    store.markFinalized(pending.map((s) => s.id));
    const hadTopic = !!store.getCurrentTopic();
    store.clearCurrentTopic(); // yakunlangach joriy mavzu avtomatik o'chadi
    await bot.telegram.sendDocument(
      ADMIN_ID,
      { source: buffer, filename: `hisobot-${store.todayStr()}.xlsx` },
      { caption: `📊 ${pending.length} ta esse bo'yicha hisobot${usageSummary(pending) ? '\n' + usageSummary(pending) : ''}` }
    );
    const failNote = groupFailures.length > 0 ? `\n⚠️ ${groupFailures.length} ta esse guruhga yuborilmadi (yuqoridagi xabarga qarang).` : '';
    await ctx.reply(`✅ Yakunlandi. ${sentCount}/${pending.length} ta natija yuborildi, guruhga e'lon qilindi, TOP-3 chop etildi va hisobot fayli tayyor.${hadTopic ? "\n🧹 Joriy mavzu o'chirildi — yangi mavzu uchun /mavzu bosing." : ''}${failNote}`);
  } catch (e) {
    console.error('Hisobot yaratishda xato:', e.message);
    await ctx.reply(`⚠️ Natijalar yuborildi (${sentCount}/${pending.length}), lekin hisobot faylini yaratishda xato: ${e.message}`);
  }
});

// ============ ADMIN: xato/kutilayotgan esselarni ko'rish va qayta urinish ============

bot.action(/^retry_(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx)) return;
  const submissionId = ctx.match[1];
  const sub = store.getSubmission(submissionId);
  if (!sub) {
    return ctx.reply('Bu esse topilmadi (ehtimol allaqachon o\'chirilgan).');
  }
  if (sub.status === 'evaluated') {
    return ctx.reply('Bu esse allaqachon muvaffaqiyatli baholangan.');
  }
  await ctx.reply('⏳ Qayta urinilmoqda...');
  const okRetry = await evaluateAndStore(sub);
  await ctx.reply(okRetry ? `✅ ${sub.fullName} essesi baholandi.` : `⚠️ ${sub.fullName} essesi yana baholanmadi: ${store.getSubmission(sub.id).errorMessage}`);
});

// Admin: baholanmagan esselarni bitta matn fayl qilib oladi
bot.command(['xatolar_fayl', 'tekshirilmaganlar'], async (ctx) => {
  if (!isAdmin(ctx)) return;
  const list = store.getAllFailedOrPending();
  if (list.length === 0) return ctx.reply('Baholanmagan esse yo\'q.');
  const BATCH = 30; // bitta faylga 30 tadan esse
  const total = Math.ceil(list.length / BATCH);
  for (let p = 0; p < total; p++) {
    const slice = list.slice(p * BATCH, (p + 1) * BATCH);
    const text = slice
      .map((s, k) => `=== ${p * BATCH + k + 1}. ${s.fullName || 'Nomsiz'} ${s.username || ''} (ID: ${s.userId}) ===\nMavzu: ${s.topic}\n\n${s.essayText}\n`)
      .join('\n\n');
    await ctx.replyWithDocument(
      { source: Buffer.from(text, 'utf8'), filename: `esselar-${p + 1}-qism.txt` },
      { caption: `${p + 1}/${total}-qism: ${p * BATCH + 1}–${p * BATCH + slice.length}-esselar (jami ${list.length} ta)` }
    );
    await sleep(500);
  }
});

// Admin: esselarni 25 tadan alohida text fayllarga yig'ib beradi
// /jamlash — hali jamlanmaganlar; /jamlash hammasi — barcha esselar
bot.command('jamlash', async (ctx) => {
  if (!isAdmin(ctx)) return;
  const all = /hammasi/i.test(ctx.message.text);
  const list = store.getUncollected(all);
  if (list.length === 0) return ctx.reply("Yangi (jamlanmagan) esse yo'q. Hammasini qayta olish uchun: /jamlash hammasi");
  const BATCH = 25;
  const sana = store.todayStr();
  const total = Math.ceil(list.length / BATCH);
  for (let p = 0; p < total; p++) {
    const slice = list.slice(p * BATCH, (p + 1) * BATCH);
    const text = slice
      .map((s, k) =>
        `=== ${p * BATCH + k + 1}. ${s.fullName || 'Nomsiz'} ${s.username || ''} (ID: ${s.userId}) ===\n` +
        `Mavzu: ${s.topic}\n\n${s.essayText}\n`)
      .join('\n\n');
    await ctx.replyWithDocument(
      { source: Buffer.from(text, 'utf8'), filename: `${p + 1}-fayl ${sana}.txt` },
      { caption: `${p + 1}-fayl · ${sana} · ${slice.length} ta esse (${p * BATCH + 1}–${p * BATCH + slice.length}, jami ${list.length})` }
    );
    await sleep(600);
  }
  store.markCollected(list.map((s) => s.id));
});

bot.command('xatolar', async (ctx) => {
  if (!isAdmin(ctx)) return;
  const stuck = store.getAllFailedOrPending();
  if (stuck.length === 0) {
    return ctx.reply('✅ Xato/kutilayotgan esse yo\'q — hammasi baholangan.');
  }
  for (const sub of stuck) {
    const label = sub.username ? `${sub.fullName} (${sub.username})` : sub.fullName;
    const statusLabel = sub.status === 'pending' ? '⏳ Kutilmoqda' : `❌ Xato: ${escapeHtml(sub.errorMessage || 'noma\'lum')}`;
    await ctx.reply(
      `👤 ${escapeHtml(label)} (ID: ${sub.userId})\n📌 ${escapeHtml(sub.topic)}\n${statusLabel}`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔄 Qayta urinib ko\'rish', `retry_${sub.id}`)]]),
      }
    );
  }
});

// ============ Esseni qabul qilish (umumiy) ============

async function submitEssayFlow(ctx, topic, essayText) {
  const userId = ctx.from.id;

  if (!isAdmin(ctx) && store.hasSubmittedToday(userId)) {
    sessions.delete(userId);
    return ctx.reply("✅ Siz esse yubordingiz, qabul qilindi. Natijasini kuting.");
  }

  sessions.delete(userId);

  const userLabel = getUserLabel(ctx.from);
  const fullName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || 'Nomsiz';

  const submission = {
    id: crypto.randomUUID(),
    userId,
    fullName,
    username: ctx.from.username ? `@${ctx.from.username}` : null,
    topic,
    essayText,
    status: 'pending',
    resultText: null,
    total: null,
    total75: null,
    errorMessage: null,
    date: store.todayStr(),
    submittedAt: new Date().toISOString(),
    finalized: false,
  };
  store.addSubmission(submission);

  await ctx.reply(
    "✅ <b>Essangiz qabul qilindi.</b>\n\n⚠️ Diqqat: bundan keyin o'zgartirish yoki tuzatish kiritib bo'lmaydi.\n\n📊 Natijangiz Nargiza Olimovna barcha esselarni yakunlagach e'lon qilinadi.",
    { parse_mode: 'HTML' }
  );

  await runEvaluation(submission.id, topic, essayText, userLabel);
}

// ============ ASOSIY OQIM ============

bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return;

  const userId = ctx.from.id;
  const session = sessions.get(userId);

  if (!session) {
    return ctx.reply("Boshlash uchun /start bosing.");
  }

  const member = await isGroupMember(ctx);
  if (!member) {
    sessions.delete(userId);
    return ctx.reply("❌ Siz hozir guruh a'zosi emassiz. Xizmatdan foydalana olmaysiz.");
  }

  // Admin joriy mavzuni kiritmoqda
  if (session.state === 'admin_awaiting_topic') {
    if (!isAdmin(ctx)) {
      sessions.delete(userId);
      return;
    }
    store.setCurrentTopic(text);
    sessions.delete(userId);
    return ctx.reply(
      `✅ Joriy mavzu o'rnatildi:\n"${escapeHtml(text)}"\n\nEndi foydalanuvchilar /start bosganda shu mavzuni ko'radi.`,
      { parse_mode: 'HTML' }
    );
  }

  if (session.state === 'awaiting_topic') {
    if (!looksLikeTopic(text)) {
      return ctx.reply(
        "⚠️ Bu <b>mavzu</b> ko'rinishida emas (ism-familiyaga, esse matniga, juda qisqa yoki juda uzun matnga o'xshaydi).\n\n<b>Iltimos, FAQAT esse mavzusini yuboring</b> — esse matnini emas. Masalan: <i>\"Zamonaviy texnologiyalarning ta'lim jarayoniga ta'siri\"</i>",
        { parse_mode: 'HTML' }
      );
    }
    session.topic = text;
    session.state = 'awaiting_essay';
    return ctx.reply(
      `📌 Mavzu qabul qilindi:\n"${escapeHtml(text)}"\n\n📝 <b>Endi ESSENING TO'LIQ MATNINI yuboring.</b>\n\n<i>Matningizni boshidan oxirigacha, BITTA xabarda yuboring</i> (kamida 100 so'z).\n\n⚠️ <b>D I Q Q A T</b>\nFaqat bitta esse qabul qilinadi. Yuborgach, tahrirlash yoki tuzatish mumkin emas. Shuning uchun avval o'zingiz qayta o'qib, to'g'ri ekanligiga ishonch hosil qilib, so'ng yuboring.`,
      { parse_mode: 'HTML' }
    );
  }

  // Joriy mavzu oldindan o'rnatilgan holat: foydalanuvchi to'g'ridan-to'g'ri esse yuborsa —
  // joriy mavzuda deb qabul qilinadi. O'zi boshqa mavzu yuborsa — o'sha mavzuda davom etadi.
  if (session.state === 'awaiting_essay_or_topic') {
    if (looksLikeEssay(text)) {
      return submitEssayFlow(ctx, session.defaultTopic, text);
    }
    if (looksLikeTopic(text)) {
      session.topic = text;
      session.state = 'awaiting_essay';
      delete session.defaultTopic;
      return ctx.reply(
        `📌 Mavzu qabul qilindi:\n"${escapeHtml(text)}"\n\n📝 <b>Endi ESSENING TO'LIQ MATNINI yuboring.</b>\n\n<i>Matningizni boshidan oxirigacha, BITTA xabarda yuboring</i> (kamida 100 so'z).\n\n⚠️ <b>D I Q Q A T</b>\nFaqat bitta esse qabul qilinadi. Yuborgach, tahrirlash yoki tuzatish mumkin emas. Shuning uchun avval o'zingiz qayta o'qib, to'g'ri ekanligiga ishonch hosil qilib, so'ng yuboring.`,
        { parse_mode: 'HTML' }
      );
    }
    return ctx.reply(
      `⚠️ Bu xabar na <b>esse</b>ga, na <b>mavzu</b>ga o'xshamayapti.\n\n📌 Joriy mavzu: "${escapeHtml(session.defaultTopic)}"\n\nAgar shu mavzuda yozayotgan bo'lsangiz — <b>to'liq esse matnini</b> (kamida 100 so'z) yuboring.\nAgar boshqa mavzuda yozmoqchi bo'lsangiz — avval o'sha mavzuni (qisqa, bitta xabar) yuboring.`,
      { parse_mode: 'HTML' }
    );
  }

  if (session.state === 'awaiting_essay') {
    if (!looksLikeEssay(text)) {
      return ctx.reply(
        "⚠️ Bu <b>esse</b> uchun juda qisqa ko'rinadi (kamida 100 so'zdan iborat bo'lishi kerak).\n\n<b>Iltimos, to'liq esse matnini, bitta xabarda yuboring.</b>",
        { parse_mode: 'HTML' }
      );
    }
    return submitEssayFlow(ctx, session.topic, text);
  }
});

async function runEvaluation(submissionId, topic, essayText, userLabel) {
  const sub = store.getSubmission(submissionId);
  if (!sub) return;

  // QO'LDA TEKSHIRISH rejimi: AI chaqirilmaydi, esse ism bilan adminga to'liq yuboriladi
  if (MANUAL_MODE) {
    const head =
      `📥 <b>Yangi esse</b>\n👤 ${escapeHtml(sub.fullName || 'Nomsiz')} ${escapeHtml(sub.username || '')}\n🆔 ID: ${sub.userId}\n` +
      `📌 <b>Mavzu:</b> ${escapeHtml(topic)}\n\n📝 <b>Esse matni:</b>\n\n`;
    try {
      for (const chunk of splitLongText(head + escapeHtml(essayText))) {
        await bot.telegram.sendMessage(ADMIN_ID, chunk, { parse_mode: 'HTML' });
        await sleep(300);
      }
    } catch (e) {
      console.error('Adminga esse yuborishda xato:', e.message);
    }
    return;
  }

  // Esse navbatga qo'shildi. Navbat BATCH_SIZE ga yetsa, hammasi API'ga ketma-ket yuboriladi.
  // Adminga esse bo'yicha alohida xabar yuborilmaydi — natijalar /yakunlash bosilganda e'lon qilinadi.
  const waiting = store.getAllFailedOrPending().filter((x) => x.status === 'pending').length;
  if (waiting >= BATCH_SIZE) {
    processQueue()
      .then((r) => {
        if (!r || r.busy) return;
        return bot.telegram.sendMessage(
          ADMIN_ID,
          `✅ ${r.ok} ta esse baholandi${r.failed ? `, ⚠️ ${r.failed} tasida xato (yakunlashda qayta uriniladi)` : ''}. 💵 $${r.costUsd.toFixed(2)}\nNatijalar /yakunlash bosilganda e'lon qilinadi.`
        );
      })
      .catch((e) => console.error('Navbatni qayta ishlashda xato:', e));
  }
}

// Sarf xulosasi: ro'yxatdagi esselarning jami va o'rtacha narxi
function usageSummary(list) {
  const withUsage = list.filter((x) => x.usage && typeof x.usage.costUsd === 'number');
  if (withUsage.length === 0) return '';
  const total = withUsage.reduce((a, x) => a + x.usage.costUsd, 0);
  return `💵 Claude sarfi: $${total.toFixed(2)} (${withUsage.length} ta esse, o'rtacha $${(total / withUsage.length).toFixed(3)})`;
}

// Bitta essseni baholab saqlaydi (adminga hech narsa yubormaydi). true/false qaytaradi.
async function evaluateAndStore(sub) {
  try {
    const evaluation = await evaluateEssay(sub.topic, sub.essayText);
    const usage = evaluation._usage || null;
    const { text: resultText, total, total75 } = formatEvaluation(evaluation);
    store.updateSubmission(sub.id, { status: 'evaluated', resultText, total, total75, errorMessage: null, usage });
    return true;
  } catch (err) {
    console.error('Baholashda xato:', err.message);
    store.updateSubmission(sub.id, { status: 'failed', errorMessage: err.message });
    return false;
  }
}

// Kutayotgan (va xato bo'lgan) esselarni ketma-ket baholaydi — kesh issiq qoladi.
async function processQueue(onProgress) {
  if (queueRunning) return { busy: true };
  queueRunning = true;
  try {
    const list = store.getAllFailedOrPending();
    let ok = 0;
    let failed = 0;
    for (let i = 0; i < list.length; i++) {
      const done = await evaluateAndStore(list[i]);
      if (done) ok++;
      else failed++;
      if (onProgress) await onProgress(i + 1, list.length).catch(() => {});
    }
    const costUsd = list.reduce((a, x) => { const f = store.getSubmission(x.id); return a + (f && f.usage ? f.usage.costUsd : 0); }, 0);
    return { ok, failed, total: list.length, costUsd };
  } finally {
    queueRunning = false;
  }
}

bot.catch((err, ctx) => {
  console.error('Bot xatosi:', err);
});

bot.launch().then(() => {
  console.log('Bot ishga tushdi.');
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
