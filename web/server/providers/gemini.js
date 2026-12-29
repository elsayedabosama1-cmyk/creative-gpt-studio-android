'use strict';
const db = require('../db');
const { encrypt, decrypt, maskKey } = require('../crypto');

const API_BASE = process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta';
const SETTING_KEY = 'gemini_key_enc';
const cache = { models: null, at: 0 };
const NON_CHAT = /(embedding|aqa|imagen|image|tts|veo|live|audio|learnlm)/i;

class ProviderError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code || ''; }
}

function envKey() { return (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim(); }
function storedKey() {
  const enc = db.setting(SETTING_KEY, null);
  if (!enc) return null;
  try { return decrypt(enc); } catch { return null; }
}
function apiKey() { return envKey() || storedKey(); }
function keyInfo() {
  const env = envKey();
  if (env) return { provider: 'gemini', source: 'env', masked: maskKey(env), hasKey: true };
  const k = storedKey();
  if (k) return { provider: 'gemini', source: 'stored', masked: maskKey(k), hasKey: true };
  return { provider: 'gemini', source: 'none', masked: '', hasKey: false };
}
function saveKey(key) { db.setSetting(SETTING_KEY, encrypt(String(key).trim())); cache.models = null; return keyInfo(); }
function clearKey() { db.deleteSetting(SETTING_KEY); cache.models = null; return keyInfo(); }

async function call(pathname, { method = 'GET', body, signal, key } = {}) {
  const k = key || apiKey();
  if (!k) throw new ProviderError(0, 'NO_KEY');
  const res = await fetch(`${API_BASE}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-goog-api-key': k },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  if (!res.ok) {
    let detail = '', code = '';
    try { const j = await res.json(); detail = j?.error?.message || ''; code = j?.error?.status || ''; } catch { /* no body */ }
    throw new ProviderError(res.status, detail || `HTTP ${res.status}`, code);
  }
  return res;
}

async function fetchModels(key) {
  const res = await call('/models?pageSize=200', { key });
  const json = await res.json();
  return (json.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => ({ id: String(m.name || '').replace(/^models\//, ''), created: 0, label: m.displayName || '' }))
    .filter((m) => m.id && !NON_CHAT.test(m.id))
    .sort((a, b) => a.id.localeCompare(b.id));
}
async function listModels({ fresh = false } = {}) {
  if (!fresh && cache.models && Date.now() - cache.at < 10 * 60 * 1000) return cache.models;
  const models = await fetchModels();
  cache.models = models; cache.at = Date.now();
  return models;
}
async function validateKey(key) { return fetchModels(key); }

function defaultModel(models) {
  const list = models || [];
  const flash = list.find((m) => /flash/i.test(m.id) && !/lite|8b|thinking/i.test(m.id));
  const pro = list.find((m) => /pro/i.test(m.id) && !/vision|thinking/i.test(m.id));
  return (flash || pro || list[0] || { id: '' }).id;
}

function toContents(history) {
  const contents = [];
  for (const m of history) {
    if (m.role === 'system') continue;
    const role = m.role === 'assistant' ? 'model' : 'user';
    const parts = [];
    if (m.content) parts.push({ text: m.content });
    for (const a of m.attachments || []) {
      if (a.kind === 'image' && a.dataUrl) {
        const [meta, data] = a.dataUrl.split(',');
        const mimeType = (meta.match(/data:([^;]+)/) || [])[1] || 'image/png';
        parts.push({ inlineData: { mimeType, data } });
      }
    }
    if (!parts.length) parts.push({ text: ' ' });
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts });
  }
  return contents;
}

function readSSE(reader, onEvent) {
  const decoder = new TextDecoder();
  let buf = '';
  return (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try { onEvent(JSON.parse(payload)); } catch { /* skip */ }
      }
    }
  })();
}

async function streamChat({ model, system, history, signal, onDelta }) {
  const body = { contents: toContents(history) };
  if (system) body.systemInstruction = { role: 'user', parts: [{ text: system }] };
  const res = await call(`/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, { method: 'POST', body, signal });
  let text = '';
  let usage = null;
  let failure = '';
  await readSSE(res.body.getReader(), (ev) => {
    if (ev.error) { failure = ev.error.message || 'فشل التوليد'; return; }
    const cand = (ev.candidates || [])[0];
    if (cand) {
      for (const p of cand.content?.parts || []) {
        if (typeof p.text === 'string' && p.text) { text += p.text; onDelta(p.text); }
      }
      if (cand.finishReason && /SAFETY|BLOCK|PROHIBITED|RECITATION/.test(cand.finishReason) && !text) {
        failure = `توقف التوليد بسبب سياسة المحتوى (${cand.finishReason})`;
      }
    }
    if (ev.usageMetadata) {
      usage = { input_tokens: ev.usageMetadata.promptTokenCount || 0, output_tokens: ev.usageMetadata.candidatesTokenCount || 0 };
    }
  });
  if (failure) throw new ProviderError(502, failure);
  return { text, usage: usage || { input_tokens: 0, output_tokens: 0 }, api: 'gemini' };
}

module.exports = {
  id: 'gemini', label: 'Google Gemini', baseUrl: API_BASE,
  keyEnv: 'GEMINI_API_KEY', keyDocs: 'https://aistudio.google.com/apikey',
  billingNote: 'طبقة مجانية بدون بطاقة بحدود معدل يومية؛ الفوترة اختيارية.',
  ProviderError, apiKey, keyInfo, saveKey, clearKey, listModels, validateKey, defaultModel, streamChat,
};
