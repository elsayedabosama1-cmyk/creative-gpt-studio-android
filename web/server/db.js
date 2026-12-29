'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'studio.db'));
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', system_prompt TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ok', error TEXT NOT NULL DEFAULT '',
  tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
  conversation_id TEXT, filename TEXT NOT NULL, mime TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'file',
  stored_path TEXT NOT NULL, text_content TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_log (
  id TEXT PRIMARY KEY, ts TEXT NOT NULL, model TEXT, tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, conversation_id TEXT
);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_conv_updated ON conversations(archived, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_att_message ON attachments(message_id);
`);
db.exec('PRAGMA foreign_keys = ON');

const now = () => new Date().toISOString();
const uid = () => require('node:crypto').randomUUID();

/* ---------- settings ---------- */
function setting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}
function setSetting(key, value) {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, JSON.stringify(value), now());
  return value;
}
function deleteSetting(key) { db.prepare('DELETE FROM settings WHERE key = ?').run(key); }
function allSettings() {
  const out = {};
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    try { out[row.key] = JSON.parse(row.value); } catch { out[row.key] = row.value; }
  }
  return out;
}

/* ---------- projects ---------- */
function listProjects() {
  return db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id AND c.archived = 0) AS conversation_count
                     FROM projects p WHERE p.archived = 0 ORDER BY p.updated_at DESC`).all();
}
function getProject(id) { return db.prepare('SELECT * FROM projects WHERE id = ?').get(id) || null; }
function createProject({ name, description = '', instructions = '', color = '' }) {
  const id = uid(), t = now();
  db.prepare(`INSERT INTO projects (id, name, description, instructions, color, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, name, description, instructions, color, t, t);
  return getProject(id);
}
function updateProject(id, patch) {
  const p = getProject(id); if (!p) return null;
  const next = { ...p, ...patch, updated_at: now() };
  db.prepare(`UPDATE projects SET name=?, description=?, instructions=?, color=?, archived=? WHERE id=?`)
    .run(next.name, next.description, next.instructions, next.color, next.archived ? 1 : 0, id);
  return getProject(id);
}
function deleteProject(id) {
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
}

/* ---------- conversations ---------- */
function listConversations({ projectId = null, archived = 0, q = '' } = {}) {
  let sql = `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
                    p.name AS project_name, p.color AS project_color
             FROM conversations c LEFT JOIN projects p ON p.id = c.project_id
             WHERE c.archived = ?`;
  const params = [archived ? 1 : 0];
  if (projectId) { sql += ' AND c.project_id = ?'; params.push(projectId); }
  if (q) { sql += ' AND (c.title LIKE ? OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.content LIKE ?))'; params.push(`%${q}%`, `%${q}%`); }
  sql += ' ORDER BY c.pinned DESC, c.updated_at DESC LIMIT 300';
  return db.prepare(sql).all(...params);
}
function getConversation(id) { return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) || null; }
function createConversation({ title = 'محادثة جديدة', projectId = null, model = '', systemPrompt = '' }) {
  const id = uid(), t = now();
  db.prepare(`INSERT INTO conversations (id, project_id, title, model, system_prompt, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, projectId, title, model, systemPrompt, t, t);
  return getConversation(id);
}
function updateConversation(id, patch) {
  const c = getConversation(id); if (!c) return null;
  const next = { ...c, ...patch, updated_at: now() };
  db.prepare(`UPDATE conversations SET title=?, project_id=?, model=?, system_prompt=?, pinned=?, archived=?, updated_at=? WHERE id=?`)
    .run(next.title, next.project_id, next.model, next.system_prompt, next.pinned ? 1 : 0, next.archived ? 1 : 0, next.updated_at, id);
  return getConversation(id);
}
function touchConversation(id) { db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now(), id); }
function deleteConversation(id) {
  const atts = db.prepare('SELECT stored_path FROM attachments WHERE conversation_id = ?').all(id);
  db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
  return atts;
}

/* ---------- messages ---------- */
function listMessages(conversationId) {
  const rows = db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC').all(conversationId);
  const atts = db.prepare('SELECT * FROM attachments WHERE conversation_id = ? ORDER BY created_at ASC').all(conversationId);
  const byMsg = new Map();
  for (const a of atts) {
    if (!a.message_id) continue;
    if (!byMsg.has(a.message_id)) byMsg.set(a.message_id, []);
    byMsg.get(a.message_id).push(publicAttachment(a));
  }
  return rows.map((m) => ({ ...m, attachments: byMsg.get(m.id) || [] }));
}
function publicAttachment(a) {
  return { id: a.id, filename: a.filename, mime: a.mime, size: a.size, kind: a.kind, has_text: !!a.text_content };
}
function getMessage(id) { return db.prepare('SELECT * FROM messages WHERE id = ?').get(id) || null; }
function addMessage({ conversationId, role, content = '', model = '', status = 'ok', error = '', tokensIn = 0, tokensOut = 0, cost = 0 }) {
  const id = uid();
  db.prepare(`INSERT INTO messages (id, conversation_id, role, content, model, status, error, tokens_in, tokens_out, cost_usd, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, conversationId, role, content, model, status, error, tokensIn, tokensOut, cost, now());
  return getMessage(id);
}
function updateMessage(id, patch) {
  const m = getMessage(id); if (!m) return null;
  const n = { ...m, ...patch };
  db.prepare(`UPDATE messages SET content=?, status=?, error=?, tokens_in=?, tokens_out=?, cost_usd=? WHERE id=?`)
    .run(n.content, n.status, n.error, n.tokens_in, n.tokens_out, n.cost_usd, id);
  return getMessage(id);
}
function deleteMessage(id) { db.prepare('DELETE FROM messages WHERE id = ?').run(id); }
function lastAssistantMessage(conversationId) {
  return db.prepare(`SELECT * FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(conversationId) || null;
}

/* ---------- attachments ---------- */
function addAttachment({ id = uid(), messageId = null, conversationId = null, filename, mime = '', size = 0, kind = 'file', storedPath, textContent = '' }) {
  db.prepare(`INSERT INTO attachments (id, message_id, conversation_id, filename, mime, size, kind, stored_path, text_content, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, messageId, conversationId, filename, mime, size, kind, storedPath, textContent, now());
  return db.prepare('SELECT * FROM attachments WHERE id = ?').get(id);
}
function getAttachment(id) { return db.prepare('SELECT * FROM attachments WHERE id = ?').get(id) || null; }
function claimAttachments(ids, messageId, conversationId) {
  if (!ids || !ids.length) return [];
  const out = [];
  for (const id of ids) {
    const a = getAttachment(id);
    if (!a || a.message_id) continue;
    db.prepare('UPDATE attachments SET message_id = ?, conversation_id = ? WHERE id = ?').run(messageId, conversationId, id);
    out.push(getAttachment(id));
  }
  return out;
}
function deleteUnclaimedAttachments(conversationId) {
  const rows = db.prepare('SELECT * FROM attachments WHERE conversation_id = ? AND message_id IS NULL').all(conversationId);
  db.prepare('DELETE FROM attachments WHERE conversation_id = ? AND message_id IS NULL').run(conversationId);
  return rows;
}

/* ---------- usage ---------- */
function logUsage({ model, tokensIn, tokensOut, cost, conversationId }) {
  db.prepare('INSERT INTO usage_log (id, ts, model, tokens_in, tokens_out, cost_usd, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(uid(), now(), model || '', tokensIn || 0, tokensOut || 0, cost || 0, conversationId || null);
}
function usageSummary(days = 30) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const totals = db.prepare(`SELECT COALESCE(SUM(tokens_in),0) AS tin, COALESCE(SUM(tokens_out),0) AS tout,
                                    COALESCE(SUM(cost_usd),0) AS cost, COUNT(*) AS calls
                             FROM usage_log WHERE ts >= ?`).get(since);
  const byDay = db.prepare(`SELECT substr(ts,1,10) AS day, SUM(tokens_in) AS tin, SUM(tokens_out) AS tout, SUM(cost_usd) AS cost
                            FROM usage_log WHERE ts >= ? GROUP BY day ORDER BY day DESC`).all(since);
  const byModel = db.prepare(`SELECT model, SUM(tokens_in) AS tin, SUM(tokens_out) AS tout, SUM(cost_usd) AS cost, COUNT(*) AS calls
                              FROM usage_log WHERE ts >= ? GROUP BY model ORDER BY cost DESC`).all(since);
  return { days, totals, byDay, byModel };
}

/* ---------- sessions ---------- */
function createSession() {
  const id = require('node:crypto').randomBytes(32).toString('hex');
  const t = now();
  const exp = new Date(Date.now() + 30 * 86400000).toISOString();
  db.prepare('INSERT INTO sessions (id, created_at, expires_at) VALUES (?, ?, ?)').run(id, t, exp);
  return id;
}
function getSession(id) {
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
  if (!s) return null;
  if (s.expires_at < now()) { db.prepare('DELETE FROM sessions WHERE id = ?').run(id); return null; }
  return s;
}
function deleteSession(id) { db.prepare('DELETE FROM sessions WHERE id = ?').run(id); }

module.exports = {
  DATA_DIR, UPLOAD_DIR, db, now, uid,
  setting, setSetting, deleteSetting, allSettings,
  listProjects, getProject, createProject, updateProject, deleteProject,
  listConversations, getConversation, createConversation, updateConversation, touchConversation, deleteConversation,
  listMessages, getMessage, addMessage, updateMessage, deleteMessage, lastAssistantMessage, publicAttachment,
  addAttachment, getAttachment, claimAttachments, deleteUnclaimedAttachments,
  logUsage, usageSummary,
  createSession, getSession, deleteSession,
};
