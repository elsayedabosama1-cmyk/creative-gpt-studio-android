import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = process.env.BASE || 'http://127.0.0.1:4310';
const OUT = process.env.OUT || '/downloads/cgs-shots';
fs.mkdirSync(OUT, { recursive: true });
const errors = [];
const shot = async (page, name) => { await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false }); };

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ar-EG' });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

const step = async (name, fn) => { try { await fn(); console.log(`ok  ${name}`); } catch (e) { console.log(`FAIL ${name}: ${e.message}`); throw e; } };

await step('load app', async () => {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#shell:not(.hidden)', { timeout: 10000 });
  await shot(page, '01-empty-dark');
});

await step('save provider key through settings UI', async () => {
  await page.click('.nav-item[data-view="settings"]');
  await page.waitForSelector('#key-input');
  await page.fill('#key-input', 'sk-test-0123456789abcdefghijklmn');
  await page.click('#save-key');
  await page.waitForSelector('.notice.ok, .toast', { timeout: 10000 });
  await page.waitForTimeout(600);
});

await step('send message and receive streamed reply', async () => {
  await page.click('.nav-item[data-view="chat"]');
  await page.click('.suggestion');
  await page.waitForTimeout(200);
  await page.click('#send-btn');
  await page.waitForFunction(() => {
    const el = document.querySelector('.msg.assistant .md');
    return el && el.innerText.includes('رد من المزوّد التجريبي');
  }, { timeout: 15000 });
  await page.waitForTimeout(300);
  await shot(page, '02-chat');
});

await step('conversation survives reload', async () => {
  const before = await page.innerText('.msg.assistant .md');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.msg.assistant .md', { timeout: 10000 });
  const after = await page.innerText('.msg.assistant .md');
  if (!after.includes('رد من المزوّد التجريبي') || after.length < 20) throw new Error('reply not restored');
  if (!before.includes('استلمت')) throw new Error('unexpected reply content');
});

await step('key never reaches the browser', async () => {
  const settings = await page.evaluate(() => fetch('/api/settings').then((r) => r.text()));
  if (settings.includes('sk-test-0123456789abcdefghijklmn')) throw new Error('key leaked in /api/settings');
  const html = await page.evaluate(() => fetch('/').then((r) => r.text()));
  if (html.includes('sk-test-')) throw new Error('key leaked in page');
  const js = await page.evaluate(() => fetch('/js/app.js').then((r) => r.text()));
  if (js.includes('sk-test-')) throw new Error('key leaked in bundle');
});

await step('rename conversation', async () => {
  await page.hover('.conv');
  await page.click('.conv [data-act="rename"]');
  await page.fill('.modal input[name="title"]', 'محادثة اختبار التسمية');
  await page.click('.modal button[type="submit"]');
  await page.waitForTimeout(600);
  const title = await page.innerText('#conv-title');
  if (!title.includes('اختبار التسمية')) throw new Error(`title not updated: ${title}`);
});

await step('project created and instructions reach provider', async () => {
  await page.click('.nav-item[data-view="projects"]');
  await page.click('#new-project');
  await page.fill('.modal input[name="name"]', 'مشروع صحافة');
  await page.fill('.modal input[name="description"]', 'إنفوجرافات صحفية');
  await page.fill('.modal textarea[name="instructions"]', 'استخدم أسلوبًا صحفيًا رصينًا ولونًا كحليًا.');
  await page.click('.modal button[type="submit"]');
  await page.waitForSelector('.project-card');
  await shot(page, '03-projects');
  await page.click('.project-card [data-act="open"]');
  await page.waitForTimeout(300);
  await page.fill('#input', 'اختبر وصول تعليمات المشروع');
  await page.click('#send-btn');
  await page.waitForFunction(() => {
    const els = [...document.querySelectorAll('.msg.assistant .md')];
    const last = els[els.length - 1];
    return last && last.innerText.includes('تعليمات النظام: وصلت');
  }, { timeout: 15000 });
  await page.waitForTimeout(300);
  await shot(page, '04-project-chat');
});

await step('usage recorded and shown in settings', async () => {
  await page.click('.nav-item[data-view="settings"]');
  await page.waitForFunction(() => {
    const b = document.querySelector('#usage-block');
    return b && b.innerText.includes('توكنز الدخل');
  }, { timeout: 10000 });
  const text = await page.innerText('#usage-block');
  if (!/246|٢٤٦/.test(text)) throw new Error(`usage not shown: ${text.slice(0, 120)}`);
  if (!/90|٩٠/.test(text)) throw new Error(`output tokens not shown: ${text.slice(0, 120)}`);
  await shot(page, '05-settings');
});

await step('light theme', async () => {
  await page.click('[data-theme-btn="light"]');
  await page.waitForTimeout(400);
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  if (theme !== 'light') throw new Error('theme not applied');
  await page.click('.nav-item[data-view="chat"]');
  await page.waitForTimeout(300);
  await shot(page, '06-chat-light');
  await page.click('[data-theme-btn="dark"]').catch(() => {});
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; localStorage.setItem('theme', 'dark'); });
});

await step('mobile viewport', async () => {
  const mob = await ctx.newPage();
  await mob.setViewportSize({ width: 390, height: 844 });
  await mob.goto(BASE, { waitUntil: 'networkidle' });
  await mob.waitForSelector('#shell:not(.hidden)');
  await mob.waitForTimeout(600);
  await mob.screenshot({ path: `${OUT}/07-mobile.png` });
  await mob.click('#menu-btn');
  await mob.waitForTimeout(400);
  await mob.screenshot({ path: `${OUT}/08-mobile-sidebar.png` });
  await mob.close();
});

await step('error path: malformed key rejected', async () => {
  const res = await page.evaluate(async () => {
    const r = await fetch('/api/settings/key', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'abc' }),
    });
    return { status: r.status, body: await r.text() };
  });
  if (res.status === 200) throw new Error('malformed key accepted');
  if (!res.body.includes('message')) throw new Error('no error message returned');
});

await step('local request without cookie works', async () => {
  const bare = await browser.newContext();
  const p2 = await bare.newPage();
  await p2.goto(BASE);
  await p2.waitForSelector('#shell:not(.hidden)');
  const code = await p2.evaluate(async () => {
    const r = await fetch('/api/conversations', { credentials: 'omit' });
    return r.status;
  });
  await bare.close();
  if (code !== 200) throw new Error(`local request should pass, got ${code}`);
});

await browser.close();
console.log('\nconsole/page errors:', errors.length ? JSON.stringify(errors, null, 1) : 'none');
console.log('screenshots →', OUT);
