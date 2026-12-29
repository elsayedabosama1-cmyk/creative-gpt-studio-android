'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR } = require('./db');

function masterKey() {
  const fromEnv = process.env.STUDIO_SECRET;
  if (fromEnv && fromEnv.length >= 32) return crypto.createHash('sha256').update(fromEnv).digest();
  const file = path.join(DATA_DIR, '.secret');
  if (fs.existsSync(file)) return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key.toString('hex'), { mode: 0o600 });
  return key;
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), enc.toString('base64')].join(':');
}

function decrypt(blob) {
  if (!blob) return null;
  const [v, iv, tag, data] = String(blob).split(':');
  if (v !== 'v1') throw new Error('unknown cipher version');
  const d = crypto.createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

function maskKey(key) {
  if (!key) return '';
  const k = String(key);
  if (k.length <= 12) return '****';
  return `${k.slice(0, 3)}…${k.slice(-4)}`;
}

module.exports = { encrypt, decrypt, maskKey };
