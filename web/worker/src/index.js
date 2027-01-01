/**
 * Creative GPT Studio — Cloudflare Worker build.
 * Static assets come from /public (shared with the Node build), data lives in D1,
 * and the model runs on Workers AI through the platform binding (no API key at runtime).
 */
import { verifyGoogleIdToken, assertAllowedOwner, GoogleAuthError } from './google-id-token.js';

const MODEL_CATALOG = [
  { id: '@cf/qwen/qwen3.8-27b', label: 'Qwen3.8 27B', vision: false },
  { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', label: 'Llama 3.3 70B (أعلى جودة، يستهلك الحصة أسرع)', vision: false },
  { id: '@cf/openai/gpt-oss-120b', label: 'GPT-OSS 120B', vision: false },
  { id: '@cf/meta/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B', vision: false },
  { id: '@cf/meta/llama-3.1-8b-instruct-fp8', label: 'Llama 3.1 8B (سريع واقتصادي)', vision: false },
  { id: '@cf/google/gemma-4-26b-a4b-it', label: 'Gemma 4 26B', vision: false },
  { id: '@cf/mistralai/mistral-small-3.1-24b-instruct', label: 'Mistral Small 3.1', vision: false },
  { id: '@cf/zai-org/glm-4.7-flash', label: 'GLM 4.7 Flash (اقتصادي)', vision: false },
  { id: '@cf/meta/llama-3.2-3b-instruct', label: 'Llama 3.2 3B (الأخف)', vision: false },
  { id: '@cf/meta/llama-3.2-11b-vision-instruct', label: 'Llama 3.2 11B Vision (يقرأ الصور)', vision: true },
];
// Models Cloudflare lists as requiring a paid billing method — never offered here.
const PAID_ONLY = new Set([
  '@cf/moonshotai/kimi-k2.6', '@cf/moonshotai/kimi-k2.7-code', '@cf/zai-org/glm-5.2',
  '@cf/zai-org/glm-5.3', '@cf/zai-org/glm-5.3-flash', '@cf/deepseek-ai/deepseek-v4-flash-0731',
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017', '@cf/deepseek-ai/deepseek-v4-pro-0813',
  '@cf/thinkingmachines/inkling-2-small',
]);
const DEFAULT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const MAX_UPLOAD = 1400 * 1024;

const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

/* ---------------- security headers ---------------- */
// Every response leaves through harden(): the app shipped without a single protective header.
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'cross-origin-opener-policy': 'same-origin',
};

function harden(response) {
  if (!response || !response.headers) return response;
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!out.headers.has(k)) out.headers.set(k, v);
  }
  // The app shell is behind a password: it must never be cached publicly.
  if ((out.headers.get('content-type') || '').includes('text/html')) {
    out.headers.set('cache-control', 'private, no-store');
  }
  return out;
}

/* ---------------- D1 helpers ---------------- */
const all = async (db, sql, ...p) => (await db.prepare(sql).bind(...p).all()).results || [];
const first = async (db, sql, ...p) => (await db.prepare(sql).bind(...p).first()) || null;
const run = async (db, sql, ...p) => db.prepare(sql).bind(...p).run();

async function setting(db, key, fallback = null) {
  const row = await first(db, 'SELECT value FROM settings WHERE key = ?', key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}
async function setSetting(db, key, value) {
  await run(db, `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key, JSON.stringify(value), now());
}

/* ---------------- auth ---------------- */
const enc = new TextEncoder();
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function cookieValue(req, name) {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}
/** مفتاح التطبيق: هيدر x-cgs-key أو ?k= — يُدمج في بناء الـAPK فقط. */
async function appKeyValid(req, env) {
  const expected = (env.APP_KEY || '').trim();
  if (!expected) return false;
  const url = new URL(req.url);
  const provided = (req.headers.get('x-cgs-key') || url.searchParams.get('k') || '').trim();
  if (!provided) return false;
  const a = await hmac('key', provided);
  const b = await hmac('key', expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function authed(req, env) {
  const pw = (env.APP_PASSWORD || '').trim();
  if (!pw) return false;
  const token = cookieValue(req, 'cgs_sid');
  if (!token) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig) return false;
  if (Number(exp) < Date.now()) return false;
  const expected = await hmac(`${pw}:${env.SESSION_SECRET || 'cgs'}`, exp);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}
async function issueSession(env) {
  const pw = (env.APP_PASSWORD || '').trim();
  const exp = String(Date.now() + 30 * 86400000);
  const sig = await hmac(`${pw}:${env.SESSION_SECRET || 'cgs'}`, exp);
  return `cgs_sid=${encodeURIComponent(`${exp}.${sig}`)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}; Secure`;
}

/* ---------------- payload builders ---------------- */
async function settingsPayload(db, env) {
  const rows = await all(db, 'SELECT key, value FROM settings');
  const map = {};
  for (const r of rows) { try { map[r.key] = JSON.parse(r.value); } catch { map[r.key] = r.value; } }
  const provider = {
    id: 'workers-ai', label: 'Cloudflare Workers AI', hasKey: true, mode: 'binding',
    keyEnv: '', keyDocs: 'https://developers.cloudflare.com/workers-ai/',
    billingNote: 'الطبقة المجانية: ١٠٠٠٠ نيورون يوميًا. النماذج التي تحتاج بطاقة دفع غير معروضة هنا.',
  };
  return {
    provider: provider.id,
    providers: [provider],
    key: { provider: provider.id, hasKey: true, mode: 'binding', source: 'binding', masked: 'ربط داخلي' },
    model: map.model || DEFAULT_MODEL,
    theme: map.theme || null,
    system_prompt: map.system_prompt || null,
    pricing: map.pricing || {},
    language: map.language || null,
    show_usage: map.show_usage ?? true,
    has_password: !!(env.APP_PASSWORD || '').trim(),
    api_base: 'workers-ai-binding',
    test_mode: false,
    models: availableModels(),
  };
}
function availableModels() {
  return MODEL_CATALOG.filter((m) => !PAID_ONLY.has(m.id));
}
function publicAttachment(a) {
  return { id: a.id, filename: a.filename, mime: a.mime, size: a.size, kind: a.kind, has_text: !!a.text_content };
}
async function listMessages(db, conversationId) {
  const rows = await all(db, 'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC', conversationId);
  const atts = await all(db, 'SELECT id, message_id, filename, mime, size, kind FROM attachments WHERE conversation_id = ?', conversationId);
  const byMsg = new Map();
  for (const a of atts) {
    if (!byMsg.has(a.message_id)) byMsg.set(a.message_id, []);
    byMsg.get(a.message_id).push(publicAttachment(a));
  }
  return rows.map((m) => ({ ...m, attachments: byMsg.get(m.id) || [] }));
}

/* ---------------- model call ---------------- */
function buildMessages(system, history) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  for (const m of history) {
    if (m.role === 'system') continue;
    messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content || ' ' });
  }
  return messages;
}

async function streamReply(env, { model, system, history, onDelta }) {
  const stream = await env.AI.run(model, { messages: buildMessages(system, history), stream: true });
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  let usage = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let ev;
      try { ev = JSON.parse(payload); } catch { continue; }
      const delta = typeof ev.response === 'string' ? ev.response
        : (typeof ev.choices?.[0]?.delta?.content === 'string' ? ev.choices[0].delta.content : '');
      if (delta) { text += delta; await onDelta(delta); }
      if (ev.usage) {
        usage = {
          input_tokens: ev.usage.prompt_tokens || ev.usage.input_tokens || 0,
          output_tokens: ev.usage.completion_tokens || ev.usage.output_tokens || 0,
        };
      }
    }
  }
  return { text, usage: usage || { input_tokens: 0, output_tokens: 0 } };
}

/* ---------------- API ---------------- */
/* ---------------- login throttle ---------------- */
// One shared password with unlimited attempts is brute-forceable. Failures are counted per client
// address in D1 (no new table: the settings table already exists), 5 failures in 15 minutes locks
// that address out for the rest of the window.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const clientIp = (request) => request.headers.get('cf-connecting-ip') || 'unknown';

async function loginFails(db, ip) {
  const since = Date.now() - LOGIN_WINDOW_MS;
  const raw = await setting(db, `login_fail:${ip}`, []);
  const list = Array.isArray(raw) ? raw.filter((t) => typeof t === 'number' && t > since) : [];
  return list;
}
async function noteLoginFailure(db, ip) {
  const list = await loginFails(db, ip);
  list.push(Date.now());
  await setSetting(db, `login_fail:${ip}`, list.slice(-20));
}
async function clearLoginFailures(db, ip) {
  await setSetting(db, `login_fail:${ip}`, []);
}

export async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const db = env.DB;
  const body = async () => { try { return await request.json(); } catch { return {}; } };

  if (path === '/api/health' && method === 'GET') {
    let dbOk = false;
    try { await db.prepare('SELECT 1 AS ok').first(); dbOk = true; } catch { dbOk = false; }
    return json({ app: 'creative-gpt-studio', ok: dbOk, db: dbOk, time: new Date().toISOString() });
  }
  if (path === '/api/auth' && method === 'GET') {
    const keyOk = await appKeyValid(request, env);
    return json({ authed: keyOk || (await authed(request, env)), passwordRequired: keyOk ? false : !!(env.APP_PASSWORD || '').trim(), googleClientId: (env.GOOGLE_CLIENT_ID || '').trim() || null, local: false });
  }
  if (path === '/api/login' && method === 'POST') {
    const pw = (env.APP_PASSWORD || '').trim();
    const ip = clientIp(request);
    const fails = await loginFails(db, ip);
    if (fails.length >= LOGIN_MAX_FAILS) {
      const wait = Math.max(1, Math.ceil((fails[0] + LOGIN_WINDOW_MS - Date.now()) / 1000));
      return json({ error: 'too_many', message: `محاولات كتير. جرّب تاني بعد ${Math.ceil(wait / 60)} دقيقة.` }, 429, { 'retry-after': String(wait) });
    }
    const given = String((await body()).password || '');
    if (!pw) return json({ error: 'locked', message: 'لم تُعيَّن كلمة مرور على الخادم بعد.' }, 403);
    if (given !== pw) {
      await noteLoginFailure(db, ip);
      return json({ error: 'wrong', message: 'كلمة المرور غير صحيحة' }, 401);
    }
    await clearLoginFailures(db, ip);
    return json({ ok: true }, 200, { 'set-cookie': await issueSession(env) });
  }
  if (path === '/api/auth/google' && method === 'POST') {
    const clientId = (env.GOOGLE_CLIENT_ID || '').trim();
    if (!clientId) return json({ error: 'google_disabled', message: 'الدخول بجوجل غير مهيأ على الخادم.' }, 503);
    const payload = await body();
    const credential = String(payload.credential || '');
    const nonce = String(payload.nonce || '');
    if (!credential || nonce.length < 16) {
      return json({ error: 'invalid_request', message: 'طلب الدخول ناقص.' }, 400);
    }
    let identity;
    try {
      identity = await verifyGoogleIdToken(credential, { clientId });
    } catch (error) {
      const code = error instanceof GoogleAuthError ? error.code : 'google_token_invalid';
      return json({ error: code, message: 'تعذر التحقق من حساب Google.' }, error instanceof GoogleAuthError ? error.status : 401);
    }
    if (!identity.nonce || identity.nonce !== nonce) {
      return json({ error: 'nonce_mismatch', message: 'محاولة الدخول غير متطابقة. ابدأ من جديد.' }, 401);
    }
    try {
      assertAllowedOwner(identity, env.OWNER_EMAIL);
    } catch (error) {
      return json({ error: 'email_not_allowed', message: 'هذا الحساب غير مسموح له بالدخول.' }, 403);
    }
    return json({ ok: true }, 200, { 'set-cookie': await issueSession(env) });
  }
  if (path === '/api/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'set-cookie': 'cgs_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure' });
  }

  // مفتاح التطبيق بيفتح كل مسارات البيانات من غير أي شاشة دخول.
  if (!(await authed(request, env)) && !(await appKeyValid(request, env))) {
    return json({ error: 'unauthorized', message: 'التطبيق مش مصرّح له بالوصول' }, 401);
  }

  /* ---- settings ---- */
  if (path === '/api/settings' && method === 'GET') return json(await settingsPayload(db, env));
  if (path === '/api/settings' && method === 'PUT') {
    const patch = await body();
    for (const key of ['model', 'theme', 'system_prompt', 'pricing', 'language', 'show_usage']) {
      if (patch[key] === undefined) continue;
      if (key === 'model' && !availableModels().some((m) => m.id === patch.model)) {
        return json({ error: 'model', message: 'الموديل غير متاح في الطبقة المجانية' }, 400);
      }
      await setSetting(db, key, patch[key]);
    }
    return json({ ok: true });
  }
  if (path === '/api/settings/provider' && method === 'PUT') return json({ ok: true, provider: 'workers-ai' });
  if (path === '/api/settings/key') {
    return json({ error: 'binding', message: 'هذا البناء يستخدم ربط Workers AI داخل الـ Worker؛ لا حاجة لمفتاح.' }, 400);
  }
  if (path === '/api/models' && method === 'GET') {
    const model = await setting(db, 'model', DEFAULT_MODEL);
    return json({ models: availableModels(), current: model, default: DEFAULT_MODEL });
  }
  if (path === '/api/settings/test' && method === 'POST') {
    const started = Date.now();
    const model = await setting(db, 'model', DEFAULT_MODEL);
    try {
      const res = await env.AI.run(model, { messages: [{ role: 'user', content: 'اكتب كلمة واحدة: جاهز' }] });
      const text = typeof res?.response === 'string' ? res.response : JSON.stringify(res).slice(0, 200);
      return json({ ok: true, provider: 'workers-ai', providerLabel: 'Cloudflare Workers AI', latencyMs: Date.now() - started, modelCount: availableModels().length, defaultModel: model, reply: text.slice(0, 120), key: { hasKey: true, mode: 'binding' } });
    } catch (err) {
      return json({ ok: false, provider: 'workers-ai', providerLabel: 'Cloudflare Workers AI', latencyMs: Date.now() - started, error: describeError(err), status: 0, key: { hasKey: true, mode: 'binding' } });
    }
  }

  /* ---- usage ---- */
  if (path === '/api/usage' && method === 'GET') {
    const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 30));
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const totals = await first(db, `SELECT COALESCE(SUM(tokens_in),0) AS tin, COALESCE(SUM(tokens_out),0) AS tout, COUNT(*) AS calls FROM usage_log WHERE ts >= ?`, since);
    const byDay = await all(db, `SELECT substr(ts,1,10) AS day, SUM(tokens_in) AS tin, SUM(tokens_out) AS tout FROM usage_log WHERE ts >= ? GROUP BY day ORDER BY day DESC`, since);
    const byModel = await all(db, `SELECT model, SUM(tokens_in) AS tin, SUM(tokens_out) AS tout, COUNT(*) AS calls FROM usage_log WHERE ts >= ? GROUP BY model ORDER BY calls DESC`, since);
    return json({ days, totals: { tin: totals?.tin || 0, tout: totals?.tout || 0, calls: totals?.calls || 0, cost: 0 }, byDay, byModel });
  }

  /* ---- projects ---- */
  if (path === '/api/projects' && method === 'GET') {
    const projects = await all(db, `SELECT p.*, (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id AND c.archived = 0) AS conversation_count
      FROM projects p WHERE p.archived = 0 ORDER BY p.updated_at DESC`);
    return json({ projects });
  }
  if (path === '/api/projects' && method === 'POST') {
    const b = await body();
    const name = String(b.name || '').trim();
    if (!name) return json({ error: 'name required', message: 'اسم المشروع مطلوب' }, 400);
    const id = uid(); const t = now();
    await run(db, `INSERT INTO projects (id, name, description, instructions, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, name, String(b.description || ''), String(b.instructions || ''), String(b.color || ''), t, t);
    return json({ project: await first(db, 'SELECT * FROM projects WHERE id = ?', id) });
  }
  if (path.startsWith('/api/projects/')) {
    const id = path.split('/')[3];
    if (method === 'PATCH') {
      const b = await body();
      const p = await first(db, 'SELECT * FROM projects WHERE id = ?', id);
      if (!p) return json({ error: 'not found' }, 404);
      await run(db, `UPDATE projects SET name = ?, description = ?, instructions = ?, color = ?, updated_at = ? WHERE id = ?`,
        b.name ?? p.name, b.description ?? p.description, b.instructions ?? p.instructions, b.color ?? p.color, now(), id);
      return json({ project: await first(db, 'SELECT * FROM projects WHERE id = ?', id) });
    }
    if (method === 'DELETE') {
      await run(db, 'UPDATE conversations SET project_id = NULL WHERE project_id = ?', id);
      await run(db, 'DELETE FROM projects WHERE id = ?', id);
      return json({ ok: true });
    }
  }

  /* ---- conversations ---- */
  if (path === '/api/conversations' && method === 'GET') {
    const archived = url.searchParams.get('archived') === '1' ? 1 : 0;
    const q = String(url.searchParams.get('q') || '').trim();
    const projectId = url.searchParams.get('project_id');
    let sql = `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
                      p.name AS project_name FROM conversations c LEFT JOIN projects p ON p.id = c.project_id
               WHERE c.archived = ?`;
    const params = [archived];
    if (projectId) { sql += ' AND c.project_id = ?'; params.push(projectId); }
    if (q) { sql += ' AND (c.title LIKE ? OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.content LIKE ?))'; params.push(`%${q}%`, `%${q}%`); }
    sql += ' ORDER BY c.pinned DESC, c.updated_at DESC LIMIT 300';
    return json({ conversations: await all(db, sql, ...params) });
  }
  if (path === '/api/conversations' && method === 'POST') {
    const b = await body();
    const id = uid(); const t = now();
    await run(db, `INSERT INTO conversations (id, project_id, title, model, system_prompt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, b.project_id || null, String(b.title || 'محادثة جديدة').slice(0, 120), String(b.model || ''), '', t, t);
    return json({ conversation: await first(db, 'SELECT * FROM conversations WHERE id = ?', id) });
  }
  if (path.startsWith('/api/conversations/')) {
    const parts = path.split('/').filter(Boolean); // api, conversations, id, [messages]
    const id = parts[2];
    const sub = parts[3];

    if (!sub && method === 'GET') {
      const conversation = await first(db, 'SELECT * FROM conversations WHERE id = ?', id);
      if (!conversation) return json({ error: 'not found' }, 404);
      const project = conversation.project_id ? await first(db, 'SELECT * FROM projects WHERE id = ?', conversation.project_id) : null;
      return json({ conversation, messages: await listMessages(db, id), project });
    }
    if (!sub && method === 'PATCH') {
      const b = await body();
      const c = await first(db, 'SELECT * FROM conversations WHERE id = ?', id);
      if (!c) return json({ error: 'not found' }, 404);
      await run(db, `UPDATE conversations SET title = ?, project_id = ?, model = ?, system_prompt = ?, pinned = ?, archived = ?, updated_at = ? WHERE id = ?`,
        b.title ?? c.title, b.project_id === undefined ? c.project_id : b.project_id, b.model ?? c.model,
        b.system_prompt ?? c.system_prompt, b.pinned === undefined ? c.pinned : (b.pinned ? 1 : 0),
        b.archived === undefined ? c.archived : (b.archived ? 1 : 0), now(), id);
      return json({ conversation: await first(db, 'SELECT * FROM conversations WHERE id = ?', id) });
    }
    if (!sub && method === 'DELETE') {
      await run(db, 'DELETE FROM attachments WHERE conversation_id = ?', id);
      await run(db, 'DELETE FROM conversations WHERE id = ?', id);
      return json({ ok: true });
    }
    if (sub === 'messages' && method === 'POST') {
      return chat(request, env, id, await body());
    }
  }

  /* ---- uploads ---- */
  if (path === '/api/uploads' && method === 'POST') {
    const name = String(url.searchParams.get('name') || 'file').slice(0, 160);
    const mime = String(url.searchParams.get('mime') || 'application/octet-stream');
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return json({ error: 'empty file', message: 'الملف فارغ' }, 400);
    if (buf.byteLength > MAX_UPLOAD) {
      return json({ error: 'too_large', message: 'حجم الملف أكبر من الحد (١٫٤ ميجابايت). صوّر أو اختر ملفًا أصغر.' }, 413);
    }
    const id = uid();
    const isImage = /^image\/(png|jpe?g|webp|gif)$/i.test(mime);
    const kind = isImage ? 'image' : 'file';
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    const data = btoa(bin);
    await run(db, `INSERT INTO attachments (id, message_id, conversation_id, filename, mime, size, kind, stored_path, text_content, data, created_at)
                   VALUES (?, NULL, NULL, ?, ?, ?, ?, '', '', ?, ?)`,
      id, name, mime, buf.byteLength, kind, data, now());
    return json({ attachment: { id, filename: name, mime, size: buf.byteLength, kind, has_text: false } });
  }
  if (path.startsWith('/api/uploads/') && path.endsWith('/raw')) {
    const id = path.split('/')[3];
    const a = await first(db, 'SELECT * FROM attachments WHERE id = ?', id);
    if (!a) return new Response('not found', { status: 404 });
    const bin = atob(a.data || '');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, { headers: { 'content-type': a.mime || 'application/octet-stream', 'cache-control': 'private, max-age=3600' } });
  }

  /* ---- backup / reset ---- */
  if (path === '/api/backup' && method === 'GET') {
    const convs = await all(db, 'SELECT * FROM conversations ORDER BY updated_at DESC');
    const dump = { app: 'creative-gpt-studio', version: 1, build: 'worker', exported_at: now(), projects: await all(db, 'SELECT * FROM projects'), conversations: [] };
    for (const c of convs) dump.conversations.push({ ...c, messages: await listMessages(db, c.id) });
    return new Response(JSON.stringify(dump, null, 2), {
      headers: { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="creative-gpt-studio-backup-${now().slice(0, 10)}.json"` },
    });
  }
  if (path === '/api/data/reset' && method === 'POST') {
    if (String((await body()).confirm || '') !== 'DELETE') return json({ error: 'confirm', message: 'التأكيد مطلوب' }, 400);
    await run(db, 'DELETE FROM messages');
    await run(db, 'DELETE FROM attachments');
    await run(db, 'DELETE FROM conversations');
    await run(db, 'DELETE FROM usage_log');
    return json({ ok: true });
  }

  return json({ error: 'not_found', message: 'مسار غير معروف' }, 404);
}

function describeError(err) {
  const msg = String(err?.message || err || 'خطأ غير معروف');
  if (/capacity|busy|3040|queue/i.test(msg)) return 'الموديل مشغول الآن. أعد المحاولة بعد لحظات.';
  if (/no such model|model.*not found|5016/i.test(msg)) return 'الموديل غير متاح على حسابك أو غير مدعوم.';
  if (/neuron|limit|quota|429/i.test(msg)) return 'انتهت الحصة المجانية اليومية أو تجاوزت الحد. تعود الحصة الساعة ٠٠:٠٠ بتوقيت UTC.';
  return msg.slice(0, 300);
}

/* ---------------- chat streaming ---------------- */
async function chat(request, env, conversationId, payload) {
  const db = env.DB;
  const conversation = await first(db, 'SELECT * FROM conversations WHERE id = ?', conversationId);
  if (!conversation) return json({ error: 'not found' }, 404);

  const regenerate = !!payload.regenerate;
  const text = String(payload.content || '').trim();
  const attachmentIds = Array.isArray(payload.attachment_ids) ? payload.attachment_ids : [];

  if (!regenerate) {
    if (!text && !attachmentIds.length) return json({ error: 'empty message', message: 'الرسالة فارغة' }, 400);
    const userMsgId = uid();
    await run(db, `INSERT INTO messages (id, conversation_id, role, content, model, status, error, tokens_in, tokens_out, cost_usd, created_at)
                   VALUES (?, ?, 'user', ?, '', 'ok', '', 0, 0, 0, ?)`, userMsgId, conversationId, text, now());
    for (const aid of attachmentIds) {
      await run(db, 'UPDATE attachments SET message_id = ?, conversation_id = ? WHERE id = ? AND message_id IS NULL', userMsgId, conversationId, aid);
    }
    if (!conversation.title || conversation.title === 'محادثة جديدة') {
      await run(db, 'UPDATE conversations SET title = ? WHERE id = ?', (text || 'محادثة').replace(/\s+/g, ' ').slice(0, 60), conversationId);
    }
    await run(db, 'UPDATE conversations SET updated_at = ? WHERE id = ?', now(), conversationId);
  } else {
    const lastAssistant = await first(db, `SELECT * FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1`, conversationId);
    if (lastAssistant) await run(db, 'DELETE FROM messages WHERE id = ?', lastAssistant.id);
  }

  const messages = await listMessages(db, conversationId);
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  if (!lastUser) return json({ error: 'nothing to answer', message: 'لا توجد رسالة للرد عليها' }, 400);

  const project = conversation.project_id ? await first(db, 'SELECT * FROM projects WHERE id = ?', conversation.project_id) : null;
  const systemParts = [];
  const sysPrompt = await setting(db, 'system_prompt', '');
  if (sysPrompt) systemParts.push(String(sysPrompt));
  if (project?.instructions) systemParts.push(`تعليمات المشروع «${project.name}»:\n${project.instructions}`);
  const system = systemParts.join('\n\n');

  const model = conversation.model || (await setting(db, 'model', DEFAULT_MODEL));
  const history = messages
    .filter((m) => m.status !== 'error' && (m.content || (m.attachments || []).length))
    .map((m) => {
      let content = m.content;
      const files = (m.attachments || []).filter((a) => a.kind === 'text' || a.kind === 'file');
      for (const f of files) content += `\n\n[مرفق: ${f.filename}]`;
      return { role: m.role, content };
    });

  const encoder = new TextEncoder();
  let controllerRef = null;
  const stream = new ReadableStream({
    start(controller) { controllerRef = controller; },
    cancel() { /* client went away */ },
  });
  const send = (obj) => { try { controllerRef.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`)); } catch { /* closed */ } };

  (async () => {
    send({ type: 'meta', conversationId, model, title: (await first(db, 'SELECT title FROM conversations WHERE id = ?', conversationId))?.title });
    const started = Date.now();
    try {
      const result = await streamReply(env, { model, system, history, onDelta: (d) => send({ type: 'delta', text: d }) });
      const usage = result.usage || { input_tokens: 0, output_tokens: 0 };
      const id = uid();
      await run(db, `INSERT INTO messages (id, conversation_id, role, content, model, status, error, tokens_in, tokens_out, cost_usd, created_at)
                     VALUES (?, ?, 'assistant', ?, ?, 'ok', '', ?, ?, 0, ?)`,
        id, conversationId, result.text, model, usage.input_tokens || 0, usage.output_tokens || 0, now());
      await run(db, 'INSERT INTO usage_log (id, ts, model, tokens_in, tokens_out, cost_usd, conversation_id) VALUES (?, ?, ?, ?, ?, 0, ?)',
        uid(), now(), model, usage.input_tokens || 0, usage.output_tokens || 0, conversationId);
      await run(db, 'UPDATE conversations SET updated_at = ? WHERE id = ?', now(), conversationId);
      const saved = await first(db, 'SELECT * FROM messages WHERE id = ?', id);
      send({ type: 'done', message: { ...saved, attachments: [] }, usage, cost: 0, api: 'workers-ai', elapsedMs: Date.now() - started });
    } catch (err) {
      const id = uid();
      await run(db, `INSERT INTO messages (id, conversation_id, role, content, model, status, error, tokens_in, tokens_out, cost_usd, created_at)
                     VALUES (?, ?, 'assistant', '', ?, 'error', ?, 0, 0, 0, ?)`, id, conversationId, model, describeError(err), now());
      send({ type: 'error', message: describeError(err), status: 'error', messageId: id, partial: '' });
    } finally {
      try { controllerRef.close(); } catch { /* closed */ }
    }
  })();

  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return harden(await handleApi(request, env));
      } catch (err) {
        return harden(json({ error: 'server', message: describeError(err) }, 500));
      }
    }
    return harden(await env.ASSETS.fetch(request));
  },
};
