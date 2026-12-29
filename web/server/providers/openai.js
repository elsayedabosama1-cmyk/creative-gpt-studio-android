'use strict';
const db = require('../db');
const { encrypt, decrypt, maskKey } = require('../crypto');

const API_BASE = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
const SETTING_KEY = 'openai_key_enc';
const cache = { models: null, at: 0 };
const NON_CHAT = /(embedding|moderation|tts|whisper|transcribe|dall-e|audio|realtime|image|search|codex|rerank)/i;

class ProviderError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code || ''; }
}

function envKey() { return (process.env.OPENAI_API_KEY || '').trim(); }
function storedKey() {
  const enc = db.setting(SETTING_KEY, null);
  if (!enc) return null;
  try { return decrypt(enc); } catch { return null; }
}
function apiKey() { return envKey() || storedKey(); }
function keyInfo() {
  const env = envKey();
  if (env) return { provider: 'openai', source: 'env', masked: maskKey(env), hasKey: true };
  const k = storedKey();
  if (k) return { provider: 'openai', source: 'stored', masked: maskKey(k), hasKey: true };
  return { provider: 'openai', source: 'none', masked: '', hasKey: false };
}
function saveKey(key) {
  db.setSetting(SETTING_KEY, encrypt(String(key).trim()));
  cache.models = null;
  return keyInfo();
}
function clearKey() { db.deleteSetting(SETTING_KEY); cache.models = null; return keyInfo(); }

async function api(pathname, { method = 'GET', body, signal, key } = {}) {
  const k = key || apiKey();
  if (!k) throw new ProviderError(0, 'NO_KEY');
  const res = await fetch(`${API_BASE}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  if (!res.ok) {
    let detail = '', code = '';
    try { const j = await res.json(); detail = j?.error?.message || ''; code = j?.error?.code || j?.error?.type || ''; } catch { /* no body */ }
    throw new ProviderError(res.status, detail || `HTTP ${res.status}`, code);
  }
  return res;
}

async function fetchModels(key) {
  const res = await api('/models', { key });
  const json = await res.json();
  return (json.data || [])
    .filter((m) => /^(gpt-|o[0-9]|chatgpt-)/i.test(m.id) && !NON_CHAT.test(m.id))
    .sort((a, b) => (b.created || 0) - (a.created || 0))
    .map((m) => ({ id: m.id, created: m.created || 0 }));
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
  const preferred = list.find((m) => !/(mini|nano|small|audio|realtime|pro)/i.test(m.id));
  return (preferred || list[0] || { id: '' }).id;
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
        if (payload === '[DONE]') return;
        try { onEvent(JSON.parse(payload)); } catch { /* skip */ }
      }
    }
  })();
}

function toResponsesInput(history) {
  const items = [];
  for (const m of history) {
    if (m.role === 'system') continue;
    const imgs = (m.attachments || []).filter((a) => a.kind === 'image' && a.dataUrl);
    if (m.role === 'user' && imgs.length) {
      const content = [];
      if (m.content) content.push({ type: 'input_text', text: m.content });
      for (const a of imgs) content.push({ type: 'input_image', image_url: a.dataUrl });
      items.push({ role: 'user', content: content.length ? content : [{ type: 'input_text', text: '(صورة)' }] });
    } else {
      items.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content || '' });
    }
  }
  return items;
}
function toChatMessages(system, history) {
  const out = [];
  if (system) out.push({ role: 'system', content: system });
  for (const m of history) {
    if (m.role === 'system') continue;
    const imgs = (m.attachments || []).filter((a) => a.kind === 'image' && a.dataUrl);
    if (m.role === 'user' && imgs.length) {
      out.push({
        role: 'user',
        content: [...(m.content ? [{ type: 'text', text: m.content }] : []),
          ...imgs.map((a) => ({ type: 'image_url', image_url: { url: a.dataUrl } }))],
      });
    } else out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content || '' });
  }
  return out;
}

async function streamResponses({ model, system, history, signal, onDelta }) {
  const body = { model, input: toResponsesInput(history), stream: true, store: false };
  if (system) body.instructions = system;
  const res = await api('/responses', { method: 'POST', body, signal });
  let text = '', usage = null, failure = '';
  await readSSE(res.body.getReader(), (ev) => {
    const type = ev.type || '';
    if (type.endsWith('output_text.delta') && typeof ev.delta === 'string') { text += ev.delta; onDelta(ev.delta); }
    else if (type === 'response.completed' || type === 'response.incomplete') {
      const r = ev.response || {};
      if (r.usage) usage = { input_tokens: r.usage.input_tokens || 0, output_tokens: r.usage.output_tokens || 0 };
      if (!text && Array.isArray(r.output)) {
        for (const item of r.output) for (const c of item.content || []) {
          if (c.type === 'output_text' && c.text) { text += c.text; onDelta(c.text); }
        }
      }
    } else if (type === 'response.failed' || type === 'error') {
      failure = ev.response?.error?.message || ev.error?.message || ev.message || 'فشل التوليد';
    }
  });
  if (failure) throw new ProviderError(502, failure);
  return { text, usage: usage || { input_tokens: 0, output_tokens: 0 }, api: 'responses' };
}

async function streamChatCompletions({ model, system, history, signal, onDelta }) {
  const body = { model, messages: toChatMessages(system, history), stream: true, stream_options: { include_usage: true } };
  const res = await api('/chat/completions', { method: 'POST', body, signal });
  let text = '', usage = null;
  await readSSE(res.body.getReader(), (ev) => {
    const d = ev.choices?.[0]?.delta?.content;
    if (typeof d === 'string' && d) { text += d; onDelta(d); }
    if (ev.usage) usage = { input_tokens: ev.usage.prompt_tokens || 0, output_tokens: ev.usage.completion_tokens || 0 };
  });
  return { text, usage: usage || { input_tokens: 0, output_tokens: 0 }, api: 'chat' };
}

async function streamChat(opts) {
  try {
    return await streamResponses(opts);
  } catch (err) {
    const retryable = err instanceof ProviderError && (err.status === 404 || err.status === 405 ||
      (err.status === 400 && /not supported|unsupported|unknown|does not exist|invalid url/i.test(err.message || '')));
    if (!retryable || opts.signal?.aborted) throw err;
    return await streamChatCompletions(opts);
  }
}

module.exports = {
  id: 'openai', label: 'OpenAI GPT', baseUrl: API_BASE,
  keyEnv: 'OPENAI_API_KEY', keyDocs: 'https://platform.openai.com/api-keys',
  billingNote: 'فوترة API مستقلة عن اشتراك ChatGPT. الحد الأدنى للشحن ٥ دولارات.',
  ProviderError, apiKey, keyInfo, saveKey, clearKey, listModels, validateKey, defaultModel, streamChat,
};
