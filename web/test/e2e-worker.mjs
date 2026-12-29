import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = process.env.BASE || 'http://127.0.0.1:4311';
const PASSWORD = process.env.PASSWORD || 'test-pass-1234';
const OUT = process.env.OUT || '/downloads/cgs-worker-shots';
fs.mkdirSync(OUT, { recursive: true });
const errors = [];
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png` });
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'ar-EG', deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
const step = async (name, fn) => { try { await fn(); console.log(`ok  ${name}`); } catch (e) { console.log(`FAIL ${name}: ${e.message}`); throw e; } };

await step('login required, then accepted', async () => {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#login:not(.hidden)', { timeout: 10000 });
  await shot(page, '01-login');
  await page.fill('#login-password', PASSWORD);
  await page.click('#login-form button[type="submit"]');
  await page.waitForSelector('#shell:not(.hidden)', { timeout: 15000 });
  await page.waitForTimeout(800);
  await shot(page, '02-home-mobile');
});

await step('wrong password refused', async () => {
  const bare = await browser.newContext();
  const p2 = await bare.newPage();
  await p2.goto(BASE);
  const status = await p2.evaluate(async () => {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'nope' }) });
    return r.status;
  });
  await bare.close();
  if (status !== 401) throw new Error(`expected 401, got ${status}`);
});

const openView = async (view) => {
  await page.evaluate((v) => document.querySelector(`.nav-item[data-view="${v}"]`).click(), view);
  await page.waitForTimeout(350);
};

await step('settings show binding provider, no key field', async () => {
  await openView('settings');
  await page.waitForSelector('#view-settings h1');
  const hasKeyInput = await page.$('#key-input');
  if (hasKeyInput) throw new Error('key field should not exist on the binding build');
  const text = await page.innerText('#view-settings');
  if (!text.includes('Workers AI')) throw new Error('provider label missing');
  if (!text.includes('١٠٠٠٠') && !text.includes('10000')) throw new Error('free quota note missing');
  const opts = await page.$$eval('#model-select option', (nodes) => nodes.map((n) => n.value));
  if (!opts.length) throw new Error('no models offered');
  if (opts.some((o) => /kimi|glm-5|deepseek|inkling/.test(o))) throw new Error(`paid-only model offered: ${opts.join(',')}`);
  await shot(page, '03-settings');

  // nothing inside the settings view may overflow the 412px viewport
  const clipped = await page.evaluate(() => {
    const vw = window.innerWidth;
    const bad = [];
    for (const el of document.querySelectorAll('#view-settings *')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0) continue;
      if (r.right > vw + 1 || r.left < -1) bad.push(`${el.tagName}.${el.className} left=${Math.round(r.left)} right=${Math.round(r.right)}`);
      else if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow !== 'ellipsis' && el.clientWidth > 0) {
        bad.push(`${el.tagName}.${el.className} scrollW=${el.scrollWidth} clientW=${el.clientWidth}`);
      }
    }
    return bad.slice(0, 6);
  });
  if (clipped.length) throw new Error(`clipped elements: ${clipped.join(' | ')}`);

  // full-height capture of the same screen for review
  await page.setViewportSize({ width: 412, height: 2600 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/03b-settings-full.png`, fullPage: false });
  await page.setViewportSize({ width: 412, height: 915 });
  await page.waitForTimeout(300);
});

await step('provider label is the real one, not OpenAI', async () => {
  const note = await page.innerText('#composer-note');
  if (/OpenAI/i.test(note)) throw new Error(`composer note still names OpenAI: ${note}`);
  if (!/Workers AI/.test(note)) throw new Error(`composer note missing provider: ${note}`);
  const pill = await page.innerText('#model-chip');
  if (!/Qwen3/i.test(pill)) throw new Error(`model pill not friendly: ${pill}`);
  if (/@cf\//.test(pill)) throw new Error(`model pill shows raw id: ${pill}`);
});

await step('connection test runs a real model call', async () => {
  await page.click('#test-key');
  await page.waitForSelector('.notice.ok, .notice.err', { timeout: 20000 });
  const text = await page.innerText('#test-result');
  if (!text.includes('الاتصال سليم')) throw new Error(`test failed: ${text}`);
});

await step('chat streams and persists', async () => {
  await openView('chat');
  await page.click('.suggestion');
  await page.click('#send-btn');
  await page.waitForFunction(() => {
    const el = document.querySelector('.msg.assistant .md');
    return el && el.innerText.includes('رد من مزوّد الاختبار');
  }, { timeout: 20000 });
  await page.waitForTimeout(400);
  await shot(page, '04-chat');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.msg.assistant .md', { timeout: 10000 });
  const after = await page.innerText('.msg.assistant .md');
  if (!after.includes('رد من مزوّد الاختبار')) throw new Error('reply not restored after reload');
});

await step('project instructions reach the model', async () => {
  await openView('projects');
  await page.click('#new-project');
  await page.fill('.modal input[name="name"]', 'مشروع تجريبي');
  await page.fill('.modal textarea[name="instructions"]', 'اكتب بإيجاز.');
  await page.click('.modal button[type="submit"]');
  await page.waitForSelector('.project-card');
  await page.click('.project-card [data-act="open"]');
  await page.waitForTimeout(300);
  await page.fill('#input', 'اختبر تعليمات المشروع');
  await page.click('#send-btn');
  await page.waitForFunction(() => {
    const els = [...document.querySelectorAll('.msg.assistant .md')];
    const last = els[els.length - 1];
    return last && last.innerText.includes('تعليمات النظام: وصلت');
  }, { timeout: 20000 });
  await shot(page, '05-project-chat');
});

await step('usage recorded', async () => {
  await openView('settings');
  await page.waitForFunction(() => {
    const b = document.querySelector('#usage-block');
    return b && /٢٤٠|240/.test(b.innerText);
  }, { timeout: 15000 });
});

await step('installable: manifest and service worker served', async () => {
  const manifest = await page.evaluate(() => fetch('/manifest.webmanifest').then((r) => r.json()).catch(() => null));
  if (!manifest || manifest.display !== 'standalone') throw new Error('manifest not served');
  const sw = await page.evaluate(() => fetch('/sw.js').then((r) => r.status));
  if (sw !== 200) throw new Error('service worker not served');
  const icons = await page.evaluate(() => fetch('/icons/icon-192.png').then((r) => r.status));
  if (icons !== 200) throw new Error('icon not served');
});

await step('data stays behind auth', async () => {
  const bare = await browser.newContext();
  const p2 = await bare.newPage();
  await p2.goto(BASE);
  const status = await p2.evaluate(() => fetch('/api/conversations').then((r) => r.status));
  await bare.close();
  if (status !== 401) throw new Error(`unauthenticated read returned ${status}`);
});

await browser.close();
console.log('\nconsole/page errors:', errors.length ? JSON.stringify(errors, null, 1) : 'none');
console.log('screenshots →', OUT);
