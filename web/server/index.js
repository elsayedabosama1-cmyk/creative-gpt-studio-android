'use strict';
const fs = require('node:fs');
const path = require('node:path');

// tiny .env loader (no dependency)
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    if (process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const app = require('./app');
const port = Number(process.env.PORT || 4310);
const host = process.env.HOST || '0.0.0.0';
app.listen(port, host, () => {
  console.log(`Creative GPT Studio → http://localhost:${port}`);
  if (!process.env.APP_PASSWORD) console.log('لا توجد كلمة مرور (APP_PASSWORD). الوصول محلي فقط حتى تعيّنها.');
});
