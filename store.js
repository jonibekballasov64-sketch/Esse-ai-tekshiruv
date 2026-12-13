const fs = require('fs');
const path = require('path');

// Railway'da /data volume ulangan bo'lsa shundan foydalanamiz (doimiy saqlash).
// Volume mavjud bo'lmasa (masalan lokal test paytida), konteyner ichidagi data/ papkasiga tushadi.
const DATA_DIR = fs.existsSync('/data') ? '/data' : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'submissions.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function load() {
  ensureDataDir();
  if (!fs.existsSync(DATA_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {
    console.error('Submissions faylini o\'qishda xato:', e.message);
    return [];
  }
}

let submissions = load();

function save() {
  ensureDataDir();
  fs.writeFileSync(DATA_FILE, JSON.stringify(submissions, null, 2));
}

// ============ Joriy mavzu (admin tomonidan oldindan kiritiladi) ============

function loadSettings() {
  ensureDataDir();
  if (!fs.existsSync(SETTINGS_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch (e) {
    console.error('Settings faylini o\'qishda xato:', e.message);
    return {};
  }
}

let settings = loadSettings();

function saveSettings() {
  ensureDataDir();
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

function getCurrentTopic() {
  return settings.currentTopic || null;
}

function setCurrentTopic(topic) {
  settings.currentTopic = topic;
  saveSettings();
}

function clearCurrentTopic() {
  settings.currentTopic = null;
  saveSettings();
}

// Toshkent vaqti (UTC+5) bo'yicha bugungi sana, kunlik limitni to'g'ri hisoblash uchun
function todayStr() {
  const now = new Date();
  const tashkent = new Date(now.getTime() + 5 * 60 * 60 * 1000);
  return tashkent.toISOString().slice(0, 10);
}

function hasSubmittedToday(userId) {
  const today = todayStr();
  return submissions.some((s) => String(s.userId) === String(userId) && s.date === today);
}

function addSubmission(sub) {
  submissions.push(sub);
  save();
}

function updateSubmission(id, updates) {
  const idx = submissions.findIndex((s) => s.id === id);
  if (idx === -1) return null;
  submissions[idx] = { ...submissions[idx], ...updates };
  save();
  return submissions[idx];
}

function getSubmission(id) {
  return submissions.find((s) => s.id === id) || null;
}

function getTodaysSubmissions() {
  const today = todayStr();
  return submissions.filter((s) => s.date === today);
}

function getUnfinalizedTodaySubmissions() {
  return getTodaysSubmissions().filter((s) => !s.finalized && s.status === 'evaluated');
}

function getFailedOrPendingToday() {
  return getTodaysSubmissions().filter((s) => s.status === 'failed' || s.status === 'pending');
}

// Sanadan qat'i nazar — hali yakunlanmagan BARCHA esselar
// (yarim tun o'tib, sana o'zgargan holatlar uchun — /yakunlash shuni ishlatadi)
function getAllUnfinalizedSubmissions() {
  return submissions.filter((s) => !s.finalized && s.status === 'evaluated');
}

// Sanadan qat'i nazar — xato/kutilayotgan BARCHA esselar
function getAllFailedOrPending() {
  return submissions.filter((s) => s.status === 'failed' || s.status === 'pending');
}

// /jamlash uchun: hali jamlanmagan esselar (all=true bo'lsa — hammasi)
function getUncollected(all = false) {
  // Eski (13.12.2026 gacha) esselar qo'lda tekshirib bo'lingan — ular kirmaydi
  const FROM = '2026-12-13';
  return submissions.filter((s) => all || (!s.collected && (s.date || '') >= FROM));
}

function markCollected(ids) {
  const idSet = new Set(ids);
  submissions.forEach((s) => {
    if (idSet.has(s.id)) s.collected = true;
  });
  save();
}

function markFinalized(ids) {
  const idSet = new Set(ids);
  submissions.forEach((s) => {
    if (idSet.has(s.id)) s.finalized = true;
  });
  save();
}

module.exports = {
  getUncollected,
  markCollected,
  todayStr,
  hasSubmittedToday,
  addSubmission,
  updateSubmission,
  getSubmission,
  getTodaysSubmissions,
  getUnfinalizedTodaySubmissions,
  getFailedOrPendingToday,
  getAllUnfinalizedSubmissions,
  getAllFailedOrPending,
  markFinalized,
  getCurrentTopic,
  setCurrentTopic,
  clearCurrentTopic,
};
