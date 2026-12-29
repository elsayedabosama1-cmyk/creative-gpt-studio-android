'use strict';
// Fixture only: mimics the OpenAI Responses streaming shape so the app's
// transport, persistence and UI can be tested without spending API credit.
const http = require('http');
const port = Number(process.env.STUB_PORT || 4399);

http.createServer((req, res) => {
  if (req.url.startsWith('/v1/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'gpt-5-test', created: Math.floor(Date.now() / 1000) }] }));
    return;
  }
  if (req.url.startsWith('/v1/responses') || req.url.startsWith('/v1/chat/completions')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let json = {};
      try { json = JSON.parse(body || '{}'); } catch { /* ignore */ }
      const sys = json.instructions || '';
      const input = json.input || json.messages || [];
      const lastUser = [...input].reverse().find((i) => i.role === 'user');
      const text = typeof lastUser?.content === 'string'
        ? lastUser.content
        : (lastUser?.content || []).map((c) => c.text || '').join(' ');
      const reply = `## رد من المزوّد التجريبي\nاستلمت رسالتك: «${text}»\n\n- تعليمات النظام: ${sys ? 'وصلت' : 'غير موجودة'}\n- عدد عناصر السياق: ${input.length}`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks = reply.match(/[\s\S]{1,16}/g) || [];
      let i = 0;
      const timer = setInterval(() => {
        if (i < chunks.length) {
          res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: chunks[i++] })}\n\n`);
        } else {
          clearInterval(timer);
          res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 123, output_tokens: 45 } } })}\n\n`);
          res.end();
        }
      }, 10);
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":{"message":"not found"}}');
}).listen(port, () => console.log(`stub provider on ${port}`));
