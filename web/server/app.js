'use strict';
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const db = require('./db');
const ai = require('./providers');

const app = express();
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_UPLOAD = 25 * 1024 * 1024;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|js|ts|jsx|tsx|css|html|xml|yml|yaml|srt|log|ini|py|sql)$/i;

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

/* ---------------- auth ---------------- */
function password() {
  return (process.env.APP_PASSWORD || db.setting('app_password', '') || '').trim();
}
function isLocal(req) {
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}
function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}
function authed(req) {
  const pw = password();
  if (!pw) return isLocal(req); // no password set: local only
  const sid = readCookie(req, 'studio_sid');
  return !!(sid && db.getSession(sid));
}
function requireAuth(req, res, next) {
  if (authed(req)) return next();
  if (!password() && !isLocal(req)) {
    return res.status(403).json({
      error: 'locked',
      message: 'التطبيق غير مفتوح للوصول الخارجي بعد. عيّن كلمة مرور APP_PASSWORD لتشغيله على الإنترنت.',
    });
  }
  res.status(401).json({ error: 'unauthorized', message: 'سجّل الدخول للمتابعة' });
}

app.post('/api/login', express.json(), (req, res) => {
  const pw = password();
  if (!pw) return res.json({ ok: true, noPassword: true });
  const given = String(req.body?.password || '');
  const a = Buffer.from(crypto.createHash('sha256').update(given).digest());
  const b = Buffer.from(crypto.createHash('sha256').update(pw).digest());
  if (!crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'wrong', message: 'كلمة المرور غير صحيحة' });
  const sid = db.createSession();
  res.setHeader('Set-Cookie', `studio_sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${req.secure ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  const sid = readCookie(req, 'studio_sid');
  if (sid) db.deleteSession(sid);
  res.setHeader('Set-Cookie', 'studio_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/auth', (req, res) => {
  res.json({ authed: authed(req), passwordRequired: !!password(), local: isLocal(req) });
});

/* ---------------- settings ---------------- */
const PUBLIC_SETTINGS = ['model', 'theme', 'system_prompt', 'pricing', 'language', 'show_usage'];

app.get('/api/settings', requireAuth, async (req, res) => {
  const all = db.allSettings();
  const out = {};
  for (const k of PUBLIC_SETTINGS) out[k] = all[k] === undefined ? null : all[k];
  out.provider = ai.providerId();
  out.providers = ai.providerList();
  out.key = ai.keyInfo();
  out.has_password = !!password();
  out.api_base = ai.API_BASE;
  out.test_mode = !!(process.env.OPENAI_BASE_URL && process.env.OPENAI_BASE_URL !== 'https://api.openai.com/v1');
  res.json(out);
});

app.put('/api/settings/provider', requireAuth, express.json(), (req, res) => {
  const id = String(req.body?.provider || '');
  try { ai.setProvider(id); } catch { return res.status(400).json({ error: 'unknown provider' }); }
  res.json({ ok: true, provider: ai.providerId() });
});

app.put('/api/settings', requireAuth, express.json(), (req, res) => {
  const body = req.body || {};
  for (const k of PUBLIC_SETTINGS) {
    if (body[k] === undefined) continue;
    if (k === 'pricing') {
      if (typeof body.pricing !== 'object' || Array.isArray(body.pricing)) return res.status(400).json({ error: 'pricing must be an object' });
      const clean = {};
      for (const [model, p] of Object.entries(body.pricing)) {
        const tin = Number(p?.in), tout = Number(p?.out);
        if (!model || !Number.isFinite(tin) || !Number.isFinite(tout) || tin < 0 || tout < 0) {
          return res.status(400).json({ error: `سعر غير صالح للموديل ${model}` });
        }
        clean[model] = { in: tin, out: tout };
      }
      db.setSetting('pricing', clean);
      continue;
    }
    db.setSetting(k, body[k]);
  }
  res.json({ ok: true });
});

app.post('/api/settings/key', requireAuth, express.json(), async (req, res) => {
  const key = String(req.body?.key || '').trim();
  const provider = String(req.body?.provider || '').trim();
  if (!key) return res.status(400).json({ error: 'missing', message: 'اكتب المفتاح أولًا' });
  try {
    if (provider && provider !== ai.providerId()) ai.setProvider(provider);
    const info = await ai.saveKey(ai.providerId(), key);
    const models = await ai.listModels({ fresh: true }).catch(() => []);
    const chosen = ai.currentModel(models);
    if (!db.setting('model', '')) db.setSetting('model', chosen);
    res.json({ ok: true, key: info, models, model: chosen, provider: ai.providerId() });
  } catch (err) {
    res.status(err.status === 401 ? 401 : 400).json({ error: 'invalid', message: ai.describeError(err) });
  }
});

app.delete('/api/settings/key', requireAuth, (req, res) => {
  res.json({ ok: true, key: ai.clearKey(req.query.provider || ai.providerId()) });
});

app.post('/api/settings/test', requireAuth, async (req, res) => {
  res.json(await ai.testConnection());
});

app.get('/api/models', requireAuth, async (req, res) => {
  try {
    const models = await ai.listModels({ fresh: req.query.fresh === '1' });
    res.json({ models, current: ai.currentModel(models), default: ai.defaultModel(models) });
  } catch (err) {
    res.status(200).json({ models: [], current: db.setting('model', ''), error: ai.describeError(err), status: err.status || 0 });
  }
});

app.get('/api/usage', requireAuth, (req, res) => {
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  res.json(db.usageSummary(days));
});

/* ---------------- projects ---------------- */
app.get('/api/projects', requireAuth, (req, res) => res.json({ projects: db.listProjects() }));

app.post('/api/projects', requireAuth, express.json(), (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  res.json({ project: db.createProject({ name, description: req.body.description || '', instructions: req.body.instructions || '', color: req.body.color || '' }) });
});

app.patch('/api/projects/:id', requireAuth, express.json(), (req, res) => {
  const p = db.updateProject(req.params.id, req.body || {});
  if (!p) return res.status(404).json({ error: 'not found' });
  res.json({ project: p });
});

app.delete('/api/projects/:id', requireAuth, (req, res) => {
  db.deleteProject(req.params.id);
  res.json({ ok: true });
});

/* ---------------- conversations ---------------- */
app.get('/api/conversations', requireAuth, (req, res) => {
  res.json({
    conversations: db.listConversations({
      projectId: req.query.project_id || null,
      archived: req.query.archived === '1' ? 1 : 0,
      q: String(req.query.q || '').trim(),
    }),
  });
});

app.post('/api/conversations', requireAuth, express.json(), (req, res) => {
  const c = db.createConversation({
    title: (req.body?.title || 'محادثة جديدة').slice(0, 120),
    projectId: req.body?.project_id || null,
    model: req.body?.model || '',
  });
  res.json({ conversation: c });
});

app.get('/api/conversations/:id', requireAuth, (req, res) => {
  const c = db.getConversation(req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  const project = c.project_id ? db.getProject(c.project_id) : null;
  res.json({ conversation: c, messages: db.listMessages(c.id), project });
});

app.patch('/api/conversations/:id', requireAuth, express.json(), (req, res) => {
  const c = db.updateConversation(req.params.id, req.body || {});
  if (!c) return res.status(404).json({ error: 'not found' });
  res.json({ conversation: c });
});

app.delete('/api/conversations/:id', requireAuth, (req, res) => {
  const files = db.deleteConversation(req.params.id);
  for (const f of files) { try { fs.unlinkSync(f.stored_path); } catch { /* already gone */ } }
  res.json({ ok: true });
});

/* ---------------- uploads ---------------- */
app.post('/api/uploads', requireAuth, express.raw({ type: () => true, limit: MAX_UPLOAD }), (req, res) => {
  const rawName = String(req.query.name || 'file').slice(0, 180);
  const name = path.basename(rawName).replace(/[^\p{L}\p{N}._ ()\-]/gu, '_');
  const mime = String(req.query.mime || req.headers['content-type'] || 'application/octet-stream');
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: 'empty file' });
  const id = db.uid();
  const safe = `${id}-${name}`;
  const stored = path.join(db.UPLOAD_DIR, safe);
  fs.writeFileSync(stored, buf, { mode: 0o600 });
  const isImage = /^image\/(png|jpe?g|webp|gif)$/i.test(mime);
  let kind = isImage ? 'image' : 'file';
  let textContent = '';
  if (!isImage && (TEXT_EXT.test(name) || /^text\//i.test(mime))) {
    textContent = buf.toString('utf8').slice(0, 200000);
    kind = 'text';
  }
  const att = db.addAttachment({ id, filename: name, mime, size: buf.length, kind, storedPath: stored, textContent });
  res.json({ attachment: db.publicAttachment(att) });
});

app.get('/api/uploads/:id/raw', requireAuth, (req, res) => {
  const a = db.getAttachment(req.params.id);
  if (!a || !fs.existsSync(a.stored_path)) return res.status(404).end();
  res.setHeader('Content-Type', a.mime || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  fs.createReadStream(a.stored_path).pipe(res);
});

/* ---------------- chat ---------------- */
function buildHistory(conversation, messages) {
  const history = [];
  for (const m of messages) {
    if (m.status === 'error') continue;
    if (!m.content && !(m.attachments || []).length) continue;
    history.push(m);
  }
  return history;
}

function hydrateAttachments(msg) {
  return (msg.attachments || []).map((a) => {
    const full = db.getAttachment(a.id);
    if (!full) return a;
    const out = { ...a, dataUrl: null, text: full.text_content || '' };
    if (full.kind === 'image' && full.size < 8 * 1024 * 1024) {
      try {
        const buf = fs.readFileSync(full.stored_path);
        out.dataUrl = `data:${full.mime};base64,${buf.toString('base64')}`;
      } catch { /* missing file */ }
    }
    return out;
  });
}

app.post('/api/conversations/:id/messages', requireAuth, express.json(), async (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'not found' });

  const regenerate = !!req.body?.regenerate;
  const text = String(req.body?.content || '').trim();
  const attachmentIds = Array.isArray(req.body?.attachment_ids) ? req.body.attachment_ids : [];

  if (!regenerate) {
    if (!text && !attachmentIds.length) return res.status(400).json({ error: 'empty message' });
    const userMsg = db.addMessage({ conversationId: conversation.id, role: 'user', content: text });
    db.claimAttachments(attachmentIds, userMsg.id, conversation.id);
    if (conversation.title === 'محادثة جديدة' || !conversation.title) {
      const title = (text || 'محادثة').replace(/\s+/g, ' ').slice(0, 60);
      db.updateConversation(conversation.id, { title });
      conversation.title = title;
    }
    db.touchConversation(conversation.id);
  } else {
    const last = db.lastAssistantMessage(conversation.id);
    if (last) db.deleteMessage(last.id);
  }

  const messages = db.listMessages(conversation.id);
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  if (!lastUser) return res.status(400).json({ error: 'nothing to answer' });

  const settings = db.allSettings();
  const project = conversation.project_id ? db.getProject(conversation.project_id) : null;
  const systemParts = [];
  if (settings.system_prompt) systemParts.push(String(settings.system_prompt));
  if (project?.instructions) systemParts.push(`تعليمات المشروع «${project.name}»:\n${project.instructions}`);
  if (conversation.system_prompt) systemParts.push(conversation.system_prompt);

  const history = buildHistory(conversation, messages).map((m) => {
    const atts = hydrateAttachments(m);
    let content = m.content;
    const texts = atts.filter((a) => a.kind === 'text' && a.text);
    for (const t of texts) content += `\n\n--- ملف مرفق: ${t.filename} ---\n${t.text.slice(0, 120000)}`;
    return { role: m.role, content, attachments: atts };
  });

  let models = [];
  try { models = await ai.listModels(); } catch { /* offline: keep stored model */ }
  const model = conversation.model || ai.currentModel(models);

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const send = (type, data) => res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);

  const controller = new AbortController();
  let closed = false;
  req.on('close', () => { if (!closed) { closed = true; controller.abort(); } });

  send('meta', { conversationId: conversation.id, model, title: conversation.title });

  let acc = '';
  const startedAt = Date.now();
  try {
    const result = await ai.streamChat({
      model,
      system: systemParts.join('\n\n'),
      history,
      signal: controller.signal,
      onDelta: (d) => { acc += d; send('delta', { text: d }); },
    });
    const usage = result.usage || {};
    const cost = ai.estimateCost(model, usage);
    const msg = db.addMessage({
      conversationId: conversation.id, role: 'assistant', content: result.text || acc, model,
      tokensIn: usage.input_tokens || 0, tokensOut: usage.output_tokens || 0, cost,
    });
    db.logUsage({ model, tokensIn: usage.input_tokens || 0, tokensOut: usage.output_tokens || 0, cost, conversationId: conversation.id });
    db.touchConversation(conversation.id);
    send('done', {
      message: msg, usage, cost, api: result.api, elapsedMs: Date.now() - startedAt,
      title: db.getConversation(conversation.id)?.title,
    });
    res.end();
  } catch (err) {
    const aborted = controller.signal.aborted || err?.name === 'AbortError';
    const message = aborted ? 'تم إيقاف التوليد' : ai.describeError(err);
    const msg = db.addMessage({
      conversationId: conversation.id, role: 'assistant', content: acc, model,
      status: aborted ? 'stopped' : 'error', error: message,
    });
    if (!aborted) db.touchConversation(conversation.id);
    send('error', { message, status: msg.status, messageId: msg.id, partial: acc, statusCode: err?.status || 0 });
    res.end();
  }
});

/* ---------------- backup + data reset ---------------- */
app.get('/api/backup', requireAuth, (req, res) => {
  const conversations = db.listConversations({ archived: 0 }).concat(db.listConversations({ archived: 1 }));
  const dump = {
    app: 'creative-gpt-studio', version: 1, exported_at: db.now(),
    projects: db.listProjects(),
    conversations: conversations.map((c) => ({ ...c, messages: db.listMessages(c.id) })),
  };
  res.setHeader('Content-Disposition', `attachment; filename="creative-gpt-studio-backup-${db.now().slice(0, 10)}.json"`);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(dump, null, 2));
});

app.post('/api/data/reset', requireAuth, express.json(), (req, res) => {
  if (String(req.body?.confirm || '') !== 'DELETE') {
    return res.status(400).json({ error: 'confirm', message: 'التأكيد مطلوب' });
  }
  const files = db.db.prepare('SELECT stored_path FROM attachments').all();
  db.db.exec('DELETE FROM messages; DELETE FROM attachments; DELETE FROM conversations; DELETE FROM usage_log;');
  for (const f of files) { try { fs.unlinkSync(f.stored_path); } catch { /* gone */ } }
  res.json({ ok: true });
});

/* ---------------- static ---------------- */
app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: '1h', etag: true }));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

module.exports = app;
