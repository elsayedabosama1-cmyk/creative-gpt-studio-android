// Runs the Cloudflare Worker code under Node with shims for D1, the Workers AI
// binding and static assets. The AI shim is a fixture that speaks the Workers AI
// streaming shape, so the Worker's own routing, auth, SQL and streaming are what
// gets exercised here.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const DB_FILE = process.env.DB_FILE || '/tmp/cgs-worker.db';
const PORT = Number(process.env.PORT || 4311);

class Stmt {
  constructor(db, sql) { this.db = db; this.sql = sql; this.params = []; }
  bind(...p) { this.params = p; return this; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.params) }; }
  async first() { return this.db.prepare(this.sql).get(...this.params) ?? null; }
  async run() { const r = this.db.prepare(this.sql).run(...this.params); return { meta: { changes: r.changes } }; }
}
class D1Shim {
  constructor(file) { this.db = new DatabaseSync(file); this.db.exec('PRAGMA foreign_keys = ON'); }
  prepare(sql) { return new Stmt(this.db, sql); }
}

const db = new D1Shim(DB_FILE);
db.db.exec(fs.readFileSync(path.join(ROOT, 'worker/migrations/0001_init.sql'), 'utf8'));

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

const ASSETS = {
  async fetch(request) {
    const url = new URL(request.url);
    let file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!file.startsWith(PUBLIC)) return new Response('forbidden', { status: 403 });
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      if (url.pathname.startsWith('/api/')) return new Response('not found', { status: 404 });
      file = path.join(PUBLIC, 'index.html');
    }
    return new Response(fs.readFileSync(file), { headers: { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' } });
  },
};

const AI = {
  async run(model, opts) {
    const messages = opts.messages || [];
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const system = messages.find((m) => m.role === 'system');
    if (!opts.stream) return { response: 'جاهز' };
    const reply = `## رد من مزوّد الاختبار\nاستلمت: «${lastUser?.content || ''}»\n\n- تعليمات النظام: ${system ? 'وصلت' : 'غير موجودة'}\n- عدد الرسائل: ${messages.length}\n- الموديل: ${model}`;
    const chunks = reply.match(/[\s\S]{1,18}/g) || [];
    return new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        let i = 0;
        const tick = () => {
          if (i < chunks.length) {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ response: chunks[i++] })}\n\n`));
            setTimeout(tick, 8);
          } else {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ response: '', usage: { prompt_tokens: 120, completion_tokens: 40 } })}\n\n`));
            controller.close();
          }
        };
        tick();
      },
    });
  },
};

const env = {
  DB: db, AI, ASSETS,
  APP_PASSWORD: process.env.APP_PASSWORD || 'test-pass-1234',
  SESSION_SECRET: 'harness-secret',
};
const ctx = { waitUntil() {}, passThroughOnException() {} };

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const url = `http://127.0.0.1:${PORT}${req.url}`;
    const request = new Request(url, { method: req.method, headers: req.headers, body });
    const response = await worker.fetch(request, env, ctx);
    const headers = {};
    response.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
    const cookies = response.headers.getSetCookie?.() || [];
    if (cookies.length) headers['set-cookie'] = cookies;
    res.writeHead(response.status, headers);
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    }
    res.end();
  } catch (err) {
    console.error('harness error', err);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(err) }));
  }
});
server.listen(PORT, () => console.log(`worker harness on http://127.0.0.1:${PORT}`));
