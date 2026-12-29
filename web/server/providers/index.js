'use strict';
const db = require('../db');
const openai = require('./openai');
const gemini = require('./gemini');

const REGISTRY = { openai, gemini };
const ORDER = ['openai', 'gemini'];
const DEFAULT_PROVIDER = 'openai'; // المواصفات: GPT من OpenAI هو العقل الأساسي

function providerId() {
  const saved = db.setting('provider', DEFAULT_PROVIDER);
  return REGISTRY[saved] ? saved : DEFAULT_PROVIDER;
}
function current() { return REGISTRY[providerId()]; }
function get(id) { return REGISTRY[id] || null; }

function providerList() {
  return ORDER.map((id) => {
    const p = REGISTRY[id];
    return {
      id, label: p.label, hasKey: p.keyInfo().hasKey, key: p.keyInfo(),
      keyEnv: p.keyEnv, keyDocs: p.keyDocs, billingNote: p.billingNote, baseUrl: p.baseUrl,
    };
  });
}

function setProvider(id) {
  if (!REGISTRY[id]) throw new Error('unknown provider');
  db.setSetting('provider', id);
  db.setSetting('model', '');
  return id;
}

function keyInfo() {
  const p = current();
  return { ...p.keyInfo(), provider: p.id, providerLabel: p.label, providers: providerList() };
}

async function saveKey(providerIdToUse, key) {
  const p = REGISTRY[providerIdToUse] || current();
  const clean = String(key || '').trim();
  if (!clean) throw new Error('empty key');
  if (clean.length < 20 || /\s/.test(clean)) throw new Error('key format looks wrong');
  await p.validateKey(clean); // يرفض المفتاح غير الصالح قبل الحفظ
  p.saveKey(clean);
  db.setSetting('model', '');
  return keyInfo();
}

function clearKey(id) { (REGISTRY[id] || current()).clearKey(); db.setSetting('model', ''); return keyInfo(); }

async function listModels(opts) { return current().listModels(opts); }
function defaultModel(models) { return current().defaultModel(models); }

function currentModel(models) {
  const saved = db.setting('model', '');
  if (saved && (!models || !models.length || models.some((m) => m.id === saved))) return saved;
  return defaultModel(models);
}

function priceTable() { return db.setting('pricing', {}) || {}; }
function estimateCost(model, usage) {
  if (!model || !usage) return 0;
  const table = priceTable();
  const keys = Object.keys(table).sort((a, b) => b.length - a.length);
  const key = keys.find((k) => model === k || model.startsWith(k));
  if (!key) return 0;
  const p = table[key] || {};
  const cost = ((usage.input_tokens || 0) / 1e6) * (Number(p.in) || 0) + ((usage.output_tokens || 0) / 1e6) * (Number(p.out) || 0);
  return Math.round(cost * 1e6) / 1e6;
}

async function streamChat(opts) { return current().streamChat(opts); }

async function testConnection() {
  const p = current();
  const started = Date.now();
  try {
    const models = await p.listModels({ fresh: true });
    return {
      ok: true, provider: p.id, providerLabel: p.label, latencyMs: Date.now() - started,
      modelCount: models.length, models, defaultModel: p.defaultModel(models), key: keyInfo(),
    };
  } catch (err) {
    return { ok: false, provider: p.id, providerLabel: p.label, latencyMs: Date.now() - started, error: describeError(err), status: err.status || 0, key: keyInfo() };
  }
}

function describeError(err) {
  const status = err?.status || 0;
  const msg = err?.message || '';
  if (status === 0 && msg === 'NO_KEY') return 'لا يوجد مفتاح API محفوظ لهذا المزوّد';
  if (err?.name === 'AbortError') return 'تم إيقاف الطلب';
  if (status === 401) return 'المفتاح غير صحيح أو أُلغي (401)';
  if (status === 403) return 'المفتاح لا يملك صلاحية لهذا الطلب (403)';
  if (status === 404) return `الموديل أو المسار غير متاح (404)${msg ? ': ' + msg : ''}`;
  if (status === 400 && /api key not valid/i.test(msg)) return 'مفتاح API غير صالح (400)';
  if (status === 429) {
    if (/quota|billing|insufficient|exceeded/i.test(msg + ' ' + (err?.code || ''))) {
      return 'تم تجاوز الحد أو لا يوجد رصيد كافٍ (429). لو كنت على OpenAI: اشتراك ChatGPT لا يشمل رصيد API، أضف رصيدًا في Billing.';
    }
    return 'تجاوزنا حد الطلبات (429). انتظر قليلاً ثم أعد المحاولة.';
  }
  if (status >= 500) return `خطأ من مزوّد النموذج (${status}). أعد المحاولة.`;
  if (status === 0) return 'تعذر الوصول إلى مزوّد النموذج. تحقق من الشبكة.';
  return msg || 'خطأ غير معروف';
}

module.exports = {
  REGISTRY, ORDER, DEFAULT_PROVIDER, providerId, current, get, providerList, setProvider,
  keyInfo, saveKey, clearKey, listModels, defaultModel, currentModel, priceTable, estimateCost,
  streamChat, testConnection, describeError,
  get API_BASE() { return current().baseUrl; },
};
