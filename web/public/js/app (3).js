import { api, streamChat } from './api.js';
import { renderMarkdown, escapeHtml } from './markdown.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  settings: null,
  projects: [],
  conversations: [],
  currentId: null,
  currentProjectId: null,
  messages: [],
  models: [],
  streaming: false,
  abort: null,
  pendingAttachments: [],
  archive: false,
  search: '',
  view: 'chat',
  usage: null,
  modelLabels: {},
  providerLabel: '',
};

/* ---------------- helpers ---------------- */
function toast(message, kind = '') {
  const node = $('#toast');
  node.textContent = message;
  node.className = `toast ${kind === 'err' ? 'err' : ''}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => node.classList.add('hidden'), 3600);
}

function modal({ title, body, confirmText = 'حفظ', onConfirm, danger = false }) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-backdrop"><form class="modal"><h3>${escapeHtml(title)}</h3><div class="modal-body">${body}</div>
    <div class="row end" style="margin-top:16px">
      <button type="button" class="btn ghost" data-close>إلغاء</button>
      <button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${escapeHtml(confirmText)}</button>
    </div></form></div>`;
  const form = $('form', root);
  const close = () => { root.innerHTML = ''; };
  $('[data-close]', root).onclick = close;
  $('.modal-backdrop', root).onclick = (e) => { if (e.target.classList.contains('modal-backdrop')) close(); };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form).entries());
    try {
      const keep = await onConfirm?.(data, form);
      if (keep !== false) close();
    } catch (err) {
      toast(err.message || 'تعذر إتمام العملية', 'err');
    }
  };
  const first = $('input, textarea, select', form);
  if (first) setTimeout(() => first.focus(), 40);
  return { close, form };
}

function setStatus(kind, text) {
  const dot = $('#status-dot');
  dot.className = `dot ${kind}`;
  $('#status-text').textContent = text;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('#theme-label').textContent = theme === 'dark' ? 'الوضع الداكن' : 'الوضع الفاتح';
  const icon = $('#theme-icon use');
  if (icon) icon.setAttribute('href', theme === 'dark' ? '#i-moon' : '#i-sun');
  localStorage.setItem('theme', theme);
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
}

function modelLabel(id) {
  if (!id) return '';
  const label = state.modelLabels[id];
  if (label) return String(label).replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  return shortModel(id);
}

function shortModel(id) {
  if (!id) return '';
  const parts = String(id).replace(/^@cf\//, '').split('/');
  return parts[parts.length - 1];
}

function fmtNum(n) {
  return new Intl.NumberFormat('ar-EG').format(Math.round(Number(n) || 0));
}

function fmtCost(v) {
  const n = Number(v) || 0;
  if (!n) return '—';
  return `$${n < 0.01 ? n.toFixed(4) : n.toFixed(3)}`;
}

/* ---------------- auth ---------------- */
function showLogin(auth) {
  $('#login').classList.remove('hidden');
  $('#shell').classList.add('hidden');
  const err = $('#login-error');
  if (auth && auth.passwordRequired === false) {
    err.textContent = 'التطبيق مقفول للوصول الخارجي. عيّن APP_PASSWORD على الخادم ثم أعد التحميل.';
    $('#login-form').querySelectorAll('input,button').forEach((n) => { n.disabled = true; });
  }
  const googleBox = $('#google-signin');
  if (googleBox && auth && auth.googleClientId) {
    googleBox.hidden = false;
    const nonce = newNonce();
    const start = () => {
      const g = window.google;
      if (!g || !g.accounts || !g.accounts.id) return;
      g.accounts.id.initialize({
        client_id: auth.googleClientId,
        nonce,
        callback: async (response) => {
          if (!response || !response.credential) return;
          try {
            await api.post('/api/auth/google', { credential: response.credential, nonce });
            location.reload();
          } catch (e2) { err.textContent = e2.message || 'تعذر الدخول بحساب Google'; }
        }
      });
      g.accounts.id.renderButton(googleBox, { theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', locale: 'ar', width: 280 });
    };
    if (window.google && window.google.accounts) start();
    else {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.onload = start;
      document.head.appendChild(script);
    }
  }

  $('#login-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api.post('/api/login', { password: $('#login-password').value });
      location.reload();
    } catch (e2) { err.textContent = e2.message || 'تعذر الدخول'; }
  };
}

/* ---------------- boot ---------------- */
async function boot() {
  applyTheme(localStorage.getItem('theme') || 'dark');
  let auth;
  try { auth = await api.get('/api/auth'); } catch { auth = { authed: false, passwordRequired: true }; }
  if (!auth.authed) { showLogin(auth); return; }
  $('#login').classList.add('hidden');
  $('#shell').classList.remove('hidden');
  await loadSettings();
  await Promise.all([loadProjects(), loadConversations()]);
  wireEvents();
  await refreshModels({ silent: true });
  const last = localStorage.getItem('lastConv');
  if (last && state.conversations.some((c) => c.id === last)) await openConversation(last);
  else renderMessages();
}

async function loadSettings() {
  state.settings = await api.get('/api/settings');
  for (const m of state.settings?.models || []) if (m.label) state.modelLabels[m.id] = m.label;
  if (state.settings?.theme) applyTheme(state.settings.theme);
  updateKeyStatus();
}

function updateKeyStatus() {
  const key = state.settings?.key;
  const provider = state.settings?.providers?.find((p) => p.id === state.settings.provider);
  state.providerLabel = provider?.label || 'مزوّد النموذج';
  const note = $('#composer-note');
  if (note && !state.streaming) note.textContent = `الردود تأتي من ${state.providerLabel}`;
  if (key?.hasKey) setStatus('ok', `متصل — ${provider?.label || ''}${key.masked && key.mode !== 'binding' ? ' · ' + key.masked : ''}`);
  else if (!key?.hasKey) setStatus('err', 'لا يوجد مفتاح API بعد');
  else setStatus('warn', 'جارٍ التحقق…');
  if (state.settings?.test_mode) {
    let banner = document.getElementById('test-mode-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'test-mode-banner';
      banner.className = 'test-banner';
      banner.textContent = 'تنبيه: هذا الخادم متصل بمزوّد تجريبي محلي، وليس بالمزوّد الحقيقي.';
      document.body.appendChild(banner);
    }
  }
}

async function refreshModels({ silent = false } = {}) {
  try {
    const res = await api.get('/api/models?fresh=1');
    state.models = res.models || [];
    for (const m of state.models) if (m.label) state.modelLabels[m.id] = m.label;
    if (res.error) {
      setStatus('err', res.error);
      if (!silent) toast(res.error, 'err');
    } else if (state.models.length) {
      const cur = res.current || state.models[0].id;
      setModelChip(cur);
      const provider = state.settings?.providers?.find((p) => p.id === state.settings.provider);
      setStatus('ok', `متصل — ${provider?.label || ''} · ${state.models.length} موديل متاح`);
    } else {
      setStatus('err', 'لا توجد موديلات متاحة');
    }
    return res;
  } catch (err) {
    setStatus('err', err.message || 'تعذر الاتصال');
    if (!silent) toast(err.message || 'تعذر الاتصال', 'err');
    return { models: [], error: err.message };
  }
}

function setModelChip(model) {
  $('#model-chip').textContent = modelLabel(model) || 'بدون موديل';
  $('#model-chip').title = model ? `الموديل الحالي: ${model}` : 'اختر موديلًا من الإعدادات';
}

/* ---------------- conversations ---------------- */
async function loadConversations() {
  const params = new URLSearchParams();
  if (state.archive) params.set('archived', '1');
  if (state.search) params.set('q', state.search);
  const res = await api.get(`/api/conversations?${params}`);
  state.conversations = res.conversations || [];
  renderConversations();
}

function groupLabel(iso) {
  const d = new Date(iso);
  const now = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86400000);
  if (days <= 0) return 'اليوم';
  if (days === 1) return 'أمس';
  if (days <= 7) return 'آخر ٧ أيام';
  if (days <= 30) return 'آخر ٣٠ يومًا';
  return 'أقدم';
}

function renderConversations() {
  const root = $('#conv-list');
  if (!state.conversations.length) {
    root.innerHTML = `<div class="conv-group-title">${state.search ? 'لا نتائج للبحث' : (state.archive ? 'الأرشيف فارغ' : 'لا محادثات بعد')}</div>`;
    return;
  }
  const groups = new Map();
  for (const c of state.conversations) {
    const label = groupLabel(c.updated_at);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(c);
  }
  root.innerHTML = [...groups.entries()].map(([label, items]) => `
    <div class="conv-group-title">${label}</div>
    ${items.map((c) => `
      <div class="conv ${c.id === state.currentId ? 'active' : ''}" data-id="${c.id}" title="${escapeHtml(c.title)}">
        <span class="conv-title">${escapeHtml(c.title)}</span>
        <span class="conv-actions">
          <button data-act="rename" title="إعادة تسمية"><svg><use href="#i-pencil"/></svg></button>
          <button data-act="archive" title="${state.archive ? 'استعادة' : 'أرشفة'}"><svg><use href="#i-${state.archive ? 'restore' : 'archive'}"/></svg></button>
          <button data-act="delete" title="حذف"><svg><use href="#i-trash"/></svg></button>
        </span>
      </div>`).join('')}
  `).join('');
}

async function ensureConversation() {
  if (state.currentId) return state.currentId;
  const { conversation } = await api.post('/api/conversations', { project_id: state.currentProjectId });
  state.currentId = conversation.id;
  state.messages = [];
  localStorage.setItem('lastConv', conversation.id);
  await loadConversations();
  return conversation.id;
}

async function openConversation(id) {
  if (state.streaming) return;
  const res = await api.get(`/api/conversations/${id}`);
  state.currentId = id;
  state.messages = res.messages || [];
  state.currentProjectId = res.conversation.project_id || null;
  localStorage.setItem('lastConv', id);
  setTitle(res.conversation.title);
  setModelChip(res.conversation.model || $('#model-chip').textContent);
  renderConversations();
  renderMessages();
  showView('chat');
}

function setTitle(title) {
  $('#conv-title').textContent = title || 'محادثة جديدة';
  $('#topbar-sub').textContent = state.currentProjectId
    ? `داخل مشروع: ${state.projects.find((p) => p.id === state.currentProjectId)?.name || ''}`
    : '';
}

/* ---------------- messages ---------------- */
function messageEl(msg) {
  const isUser = msg.role === 'user';
  const wrap = document.createElement('div');
  wrap.className = `msg ${isUser ? 'user' : 'assistant'}${msg.status === 'error' ? ' error' : ''}`;
  if (msg.id) wrap.dataset.id = msg.id;
  const attachments = (msg.attachments || []).map((a) => (a.kind === 'image'
    ? `<img src="/api/uploads/${a.id}/raw" alt="${escapeHtml(a.filename)}" loading="lazy">`
    : `<span class="file-pill"><svg><use href="#i-file"/></svg> ${escapeHtml(a.filename)}</span>`)).join('');

  const body = msg.status === 'error'
    ? `<div class="error-box">${escapeHtml(msg.error || 'تعذر إكمال الرد')}</div>${msg.content ? `<div class="md">${renderMarkdown(msg.content)}</div>` : ''}`
    : `<div class="md">${renderMarkdown(msg.content || '')}</div>`;

  const usage = !isUser && (msg.tokens_in || msg.tokens_out)
    ? `<span>${fmtNum(msg.tokens_in)} داخل · ${fmtNum(msg.tokens_out)} خارج · ${fmtCost(msg.cost_usd)}</span>` : '';

  wrap.innerHTML = `
    <div class="avatar">${isUser ? 'أ' : 'C'}</div>
    <div class="msg-body">
      <div class="msg-meta"><span>${isUser ? 'أنت' : (shortModel(msg.model) || 'المساعد')}</span><span>${fmtTime(msg.created_at)}</span>${usage}</div>
      <div class="msg-content">${body}${attachments ? `<div class="msg-attachments">${attachments}</div>` : ''}
      ${msg.status === 'stopped' ? '<div class="stopped-note">تم إيقاف التوليد</div>' : ''}</div>
      <div class="msg-actions">
        ${msg.content ? '<button data-act="copy">نسخ</button>' : ''}
        ${!isUser ? '<button data-act="retry">إعادة المحاولة</button>' : ''}
      </div>
    </div>`;
  return wrap;
}

function renderMessages() {
  const root = $('#messages');
  const empty = $('#empty-state');
  const hasMessages = state.messages.length > 0;
  empty.classList.toggle('hidden', hasMessages);
  $$('.msg', root).forEach((n) => n.remove());
  const frag = document.createDocumentFragment();
  for (const m of state.messages) frag.appendChild(messageEl(m));
  root.appendChild(frag);
  scrollToBottom();
}

function scrollToBottom(force = true) {
  const root = $('#messages');
  if (!force) return;
  root.scrollTop = root.scrollHeight;
}

function appendStreamingBubble() {
  const root = $('#messages');
  $('#empty-state').classList.add('hidden');
  const holder = document.createElement('div');
  holder.className = 'msg assistant';
  holder.innerHTML = `<div class="avatar">C</div>
    <div class="msg-body">
      <div class="msg-meta"><span id="stream-model">${escapeHtml($('#model-chip').textContent)}</span><span>يكتب…</span></div>
      <div class="msg-content md cursor-blink"></div>
    </div>`;
  root.appendChild(holder);
  scrollToBottom();
  return holder;
}

let rafPending = false;
function updateStreamingBubble(holder, text) {
  if (!holder) return;
  const content = $('.msg-content', holder);
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    content.innerHTML = renderMarkdown(text);
    scrollToBottom();
  });
}

/* ---------------- attachments ---------------- */
function renderAttachments() {
  const root = $('#attachments');
  root.innerHTML = state.pendingAttachments.map((a) => `
    <span class="att-chip" data-id="${a.id}">
      ${a.kind === 'image' ? `<img src="/api/uploads/${a.id}/raw" alt="">` : '<svg class="chip-icon"><use href="#i-file"/></svg>'}
      <span>${escapeHtml(a.filename)}</span>
      <button data-remove="${a.id}" title="إزالة">✕</button>
    </span>`).join('');
}

async function shrinkImage(file) {
  if (!/^image\//.test(file.type) || file.size <= 900 * 1024) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.88));
    if (!blob) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch { return file; }
}

async function uploadFiles(files) {
  const list = Array.from(files || []);
  for (const raw of list) {
    const file = await shrinkImage(raw);
    if (file.size > 25 * 1024 * 1024) { toast(`الملف ${file.name} أكبر من ٢٥ ميجابايت`, 'err'); continue; }
    try {
      const res = await api.upload(file);
      state.pendingAttachments.push(res.attachment);
      renderAttachments();
    } catch (err) { toast(`تعذر رفع ${file.name}: ${err.message}`, 'err'); }
  }
  $('#file-input').value = '';
}

/* ---------------- streaming flow ---------------- */
async function send(overrideText) {
  if (state.streaming) return;
  const input = $('#input');
  const text = (overrideText !== undefined ? overrideText : input.value).trim();
  const atts = state.pendingAttachments.slice();
  if (!text && !atts.length) return;

  if (!state.settings?.key?.hasKey) {
    toast('أضف مفتاح API أولًا من الإعدادات', 'err');
    showView('settings');
    return;
  }

  await ensureConversation();
  input.value = '';
  input.style.height = 'auto';
  state.pendingAttachments = [];
  renderAttachments();

  state.messages.push({
    role: 'user', content: text, attachments: atts,
    created_at: new Date().toISOString(),
  });
  renderMessages();

  await runStream({ content: text, attachment_ids: atts.map((a) => a.id) });
}

async function runStream(payload) {
  state.streaming = true;
  toggleStreamingUI(true);
  const holder = appendStreamingBubble();
  let acc = '';
  const controller = new AbortController();
  state.abort = controller;
  let settled = false;

  try {
    await streamChat(state.currentId, payload, {
      onMeta: (ev) => {
        if (ev.model) {
          setModelChip(ev.model);
          const sm = $('#stream-model');
          if (sm) sm.textContent = ev.model;
        }
        if (ev.title) setTitle(ev.title);
      },
      onDelta: (ev) => { acc += ev.text; updateStreamingBubble(holder, acc); },
      onDone: (ev) => {
        settled = true;
        holder.remove();
        state.messages.push(ev.message);
        renderMessages();
        loadConversations();
      },
      onError: (ev) => {
        settled = true;
        holder.remove();
        state.messages.push({
          role: 'assistant', content: ev.partial || '', status: ev.status || 'error',
          error: ev.message, model: $('#model-chip').textContent,
          created_at: new Date().toISOString(),
        });
        renderMessages();
      },
    }, controller.signal);
  } catch (err) {
    if (err.name === 'AbortError' || controller.signal.aborted) {
      holder.remove();
      await reloadCurrent();
    } else if (!settled) {
      holder.remove();
      state.messages.push({
        role: 'assistant', content: acc, status: 'error', error: err.message || 'فشل الاتصال',
        created_at: new Date().toISOString(),
      });
      renderMessages();
    }
  } finally {
    state.streaming = false;
    state.abort = null;
    toggleStreamingUI(false);
    loadConversations();
  }
}

async function reloadCurrent() {
  if (!state.currentId) return;
  try {
    const res = await api.get(`/api/conversations/${state.currentId}`);
    state.messages = res.messages || [];
    renderMessages();
  } catch { /* keep current view */ }
}

async function regenerate() {
  if (!state.currentId || state.streaming) return;
  const lastAssistant = [...state.messages].reverse().find((m) => m.role === 'assistant');
  if (lastAssistant) state.messages = state.messages.filter((m) => m !== lastAssistant);
  renderMessages();
  await runStream({ regenerate: true });
}

function toggleStreamingUI(active) {
  $('#send-btn').classList.toggle('hidden', active);
  $('#stop-btn').classList.toggle('hidden', !active);
  $('#composer-note').textContent = active
    ? 'جارٍ التوليد… يمكنك الإيقاف في أي وقت.'
    : `Enter للإرسال · Shift+Enter لسطر جديد · ${state.providerLabel || 'مزوّد النموذج'}`;
}

/* ---------------- projects ---------------- */
async function loadProjects() {
  const res = await api.get('/api/projects');
  state.projects = res.projects || [];
}

function renderProjects() {
  const root = $('#view-projects');
  root.innerHTML = `
    <div class="page-head">
      <div><h1>المشروعات</h1><div class="muted small">كل مشروع يحتفظ بتعليماته ومحادثاته وتصميماته.</div></div>
      <button class="btn primary" id="new-project">+ مشروع جديد</button>
    </div>
    <div class="project-grid" id="project-grid"></div>`;
  const grid = $('#project-grid', root);
  if (!state.projects.length) {
    grid.innerHTML = `<div class="empty-note">لا مشروعات بعد. أنشئ مشروعًا لتجميع محادثات موضوع واحد، مع تعليمات ثابتة تُرسل مع كل رسالة.</div>`;
  } else {
    grid.innerHTML = state.projects.map((p) => `
      <div class="project-card" data-id="${p.id}">
        <h4><span class="project-dot" style="background:${escapeHtml(p.color || 'var(--accent)')}"></span>${escapeHtml(p.name)}</h4>
        <p>${escapeHtml(p.description || 'بدون وصف')}</p>
        <div class="muted small">${p.conversation_count || 0} محادثة${p.instructions ? ' · له تعليمات' : ''}</div>
        <div class="row">
          <button class="btn ghost" data-act="open">فتح</button>
          <button class="btn ghost" data-act="edit">تعديل</button>
          <button class="btn ghost danger" data-act="delete">حذف</button>
        </div>
      </div>`).join('');
  }
  $('#new-project', root).onclick = () => projectModal();
  grid.onclick = async (e) => {
    const btn = e.target.closest('button');
    const card = e.target.closest('.project-card');
    if (!btn || !card) return;
    const project = state.projects.find((p) => p.id === card.dataset.id);
    if (!project) return;
    const act = btn.dataset.act;
    if (act === 'edit') projectModal(project);
    else if (act === 'delete') {
      modal({
        title: 'حذف المشروع', danger: true, confirmText: 'حذف',
        body: `<p class="muted">سيُحذف المشروع «${escapeHtml(project.name)}». محادثاته تبقى لكن بدون مشروع.</p>`,
        onConfirm: async () => { await api.del(`/api/projects/${project.id}`); await loadProjects(); renderProjects(); loadConversations(); },
      });
    } else if (act === 'open') {
      state.currentProjectId = project.id;
      state.currentId = null;
      state.messages = [];
      localStorage.removeItem('lastConv');
      setTitle('محادثة جديدة');
      renderMessages();
      showView('chat');
      toast(`محادثة جديدة داخل «${project.name}»`);
    }
  };
}

function projectModal(project = null) {
  modal({
    title: project ? 'تعديل المشروع' : 'مشروع جديد',
    confirmText: project ? 'حفظ' : 'إنشاء',
    body: `
      <div class="field"><label>اسم المشروع</label><input name="name" required value="${escapeHtml(project?.name || '')}" placeholder="مثال: حملة رمضان"></div>
      <div class="field"><label>وصف مختصر</label><input name="description" value="${escapeHtml(project?.description || '')}"></div>
      <div class="field"><label>تعليمات المشروع</label><textarea name="instructions" placeholder="تعليمات تُرسل مع كل رسالة داخل المشروع: الأسلوب، الجمهور، الألوان، المقاسات…">${escapeHtml(project?.instructions || '')}</textarea><span class="hint">تُضاف تلقائيًا إلى سياق كل محادثة داخل المشروع.</span></div>
      <div class="field"><label>لون</label><input name="color" type="color" value="${escapeHtml(project?.color || '#6c8cff')}" style="height:42px;padding:4px"></div>`,
    onConfirm: async (data) => {
      if (project) await api.patch(`/api/projects/${project.id}`, data);
      else await api.post('/api/projects', data);
      await loadProjects();
      renderProjects();
      toast('تم الحفظ');
    },
  });
}

/* ---------------- settings ---------------- */
async function renderSettings() {
  const root = $('#view-settings');
  const s = state.settings || {};
  const key = s.key || {};
  const providers = s.providers || [];
  const current = providers.find((p) => p.id === s.provider) || providers[0] || {};
  const models = state.models || [];
  const pricing = s.pricing || {};
  const isBinding = key.mode === 'binding';
  const providerPanel = isBinding ? `
    <section class="panel">
      <h3>مزوّد النموذج</h3>
      <div class="panel-sub">${escapeHtml(current.label || 'Cloudflare Workers AI')} — مربوط داخل التطبيق نفسه، فلا يوجد مفتاح في الهاتف ولا في المتصفح.</div>
      <div class="notice">${escapeHtml(current.billingNote || '')}</div>
      <div class="row">
        <button class="btn" id="test-key">اختبار الاتصال</button>
        <a class="btn ghost" href="${escapeHtml(current.keyDocs || '#')}" target="_blank" rel="noopener">تفاصيل Workers AI</a>
      </div>
      <div id="test-result"></div>
    </section>` : `
    <section class="panel">
      <h3>مزوّد النموذج والمفتاح</h3>
      <div class="panel-sub">المفتاح يُحفظ مشفّرًا على الخادم ولا يُرسل إلى المتصفح ولا يظهر في السجلات.</div>
      <div class="field">
        <label>المزوّد</label>
        <select id="provider-select">
          ${providers.map((p) => `<option value="${p.id}" ${p.id === s.provider ? 'selected' : ''}>${escapeHtml(p.label)}${p.hasKey ? ' — مفتاح محفوظ' : ''}</option>`).join('')}
        </select>
        <span class="hint">${escapeHtml(current.billingNote || '')} · <a href="${escapeHtml(current.keyDocs || '#')}" target="_blank" rel="noopener">احصل على مفتاح</a></span>
      </div>
      <div class="field">
        <label>مفتاح API</label>
        <div class="row key-row">
          <input id="key-input" type="password" placeholder="${key.hasKey ? `محفوظ: ${escapeHtml(key.masked)} — اكتب مفتاحًا جديدًا للاستبدال` : 'الصق المفتاح هنا'}">
          <button class="btn primary" id="save-key">حفظ واختبار</button>
          <button class="btn" id="test-key">اختبار الاتصال</button>
          ${key.hasKey ? '<button class="btn danger" id="del-key">حذف</button>' : ''}
        </div>
        <span class="hint" id="key-source">${key.hasKey ? (key.source === 'env' ? 'المفتاح يُقرأ من متغير البيئة على الخادم.' : 'المفتاح محفوظ مشفّرًا في قاعدة بيانات الخادم.') : 'لا يوجد مفتاح بعد.'}</span>
      </div>
      <div id="test-result"></div>
    </section>`;

  root.innerHTML = `
    <div class="page-head"><div><h1>الإعدادات</h1><div class="muted small">المزوّد والمفتاح، الموديل، الاستهلاك، المظهر والبيانات.</div></div></div>

    ${providerPanel}

    <section class="panel">
      <h3>الموديل</h3>
      <div class="panel-sub">القائمة تأتي مباشرة من المزوّد، والموديل المختار يُستخدم في المحادثات الجديدة.</div>
      <div class="field">
        <label>الموديل الحالي</label>
        <div class="row">
          <select id="model-select" style="flex:1">
            ${models.length ? models.map((m) => `<option value="${escapeHtml(m.id)}" title="${escapeHtml(m.label || m.id)}" ${m.id === (state.models.find((x) => modelLabel(x.id) === ($('#model-chip').textContent || ''))?.id || '') ? 'selected' : ''}>${escapeHtml(modelLabel(m.id))}</option>`).join('') : '<option value="">لا موديلات متاحة</option>'}
          </select>
          <button class="btn" id="refresh-models">تحديث القائمة</button>
        </div>
      </div>
    </section>

    <section class="panel">
      <h3>الاستهلاك والتكلفة</h3>
      <div class="panel-sub">${isBinding ? 'بيانات التوكن تأتي من Workers AI نفسه. الحصة المجانية ١٠٠٠٠ نيورون يوميًا وتُصفَّر ٠٠:٠٠ UTC.' : 'بيانات التوكن تأتي من مزوّد النموذج نفسه. التكلفة تُحسب من جدول الأسعار الذي تكتبه أنت (لا نخترع أسعارًا).'}</div>
      <div id="usage-block" class="muted small">جارٍ التحميل…</div>
      ${isBinding ? '' : `<div style="margin-top:16px">
        <div class="row" style="justify-content:space-between;margin-bottom:8px"><strong>جدول الأسعار (لكل مليون توكن)</strong><button class="btn ghost" id="add-price">+ سطر</button></div>
        <div id="price-rows"></div>
        <div class="row end" style="margin-top:10px"><button class="btn" id="save-pricing">حفظ الأسعار</button></div>
      </div>`}
    </section>

    <section class="panel">
      <h3>المساعد الافتراضي</h3>
      <div class="panel-sub">تعليمات تُرسل مع كل محادثة. اتركها فارغة لاستخدام السلوك الافتراضي.</div>
      <div class="field"><textarea id="system-prompt" placeholder="مثال: أنت مساعد استوديو إبداعي…">${escapeHtml(s.system_prompt || '')}</textarea></div>
      <div class="row end"><button class="btn primary" id="save-prompt">حفظ</button></div>
    </section>

    <section class="panel">
      <h3>المظهر</h3>
      <div class="row">
        <button class="btn ${document.documentElement.dataset.theme === 'dark' ? 'primary' : ''}" data-theme-btn="dark">داكن</button>
        <button class="btn ${document.documentElement.dataset.theme === 'light' ? 'primary' : ''}" data-theme-btn="light">فاتح</button>
      </div>
    </section>

    <section class="panel">
      <h3>البيانات والخصوصية</h3>
      <div class="panel-sub">المحادثات والملفات تُخزَّن على الخادم الذي يعمل عليه التطبيق. النصوص والصور المرفقة تُرسل إلى مزوّد النموذج المختار فقط لتوليد الرد.</div>
      <div class="row">
        <button class="btn" id="export-backup">تنزيل نسخة احتياطية (JSON)</button>
        <button class="btn danger" id="reset-data">حذف كل المحادثات والملفات</button>
        <a class="btn ghost" href="https://elsayed-app-support.github.io/policies/creative-gpt-studio.html" target="_blank" rel="noopener">إشعار الخصوصية</a>
      </div>
    </section>

    <section class="panel">
      <h3>خريطة المراحل</h3>
      <div class="panel-sub">ما هو جاهز الآن وما هو قادم، بدون وعود ناقصة.</div>
      <div class="kv"><span>المرحلة ١ — الواجهة، إعدادات المفتاح، محادثة حقيقية، حفظ المحادثات والمشروعات</span><span class="badge ok">جاهزة</span></div>
      <div class="kv"><span>المرحلة ٢ — مهندس البرومبتات، تحليل الصور المرجعية، مكتبة البرومبتات</span><span class="badge">قادمة</span></div>
      <div class="kv"><span>المرحلة ٣ — محرك الإنفوجرافات، محرر الطبقات، النصوص العربية كعناصر</span><span class="badge">قادمة</span></div>
      <div class="kv"><span>المرحلة ٤ — الهويات البصرية والقوالب، حماية الملامح، الشعارات والأصول</span><span class="badge">قادمة</span></div>
      <div class="kv"><span>المرحلة ٥ — فحص الجودة، التصدير، النسخ الاحتياطي والاستعادة، الاختبارات الشاملة</span><span class="badge">قادمة</span></div>
    </section>`;

  if (!isBinding) renderPriceRows(pricing);
  wireSettings();
  loadUsage();
}

function renderPriceRows(pricing) {
  const wrap = $('#price-rows');
  const entries = Object.entries(pricing || {});
  wrap.innerHTML = (entries.length ? entries : [['', { in: '', out: '' }]]).map(([model, p]) => `
    <div class="price-row">
      <input placeholder="اسم الموديل" value="${escapeHtml(model)}" data-model>
      <input placeholder="دخل" type="number" step="0.01" min="0" value="${p.in ?? ''}" data-in>
      <input placeholder="خرج" type="number" step="0.01" min="0" value="${p.out ?? ''}" data-out>
      <button class="icon-btn" data-del-row title="حذف">✕</button>
    </div>`).join('');
  const addPriceBtn = $('#add-price', $('#view-settings'));
  if (addPriceBtn) addPriceBtn.onclick = () => {
    const div = document.createElement('div');
    div.className = 'price-row';
    div.innerHTML = `<input placeholder="اسم الموديل" data-model><input placeholder="دخل" type="number" step="0.01" min="0" data-in><input placeholder="خرج" type="number" step="0.01" min="0" data-out><button class="icon-btn" data-del-row title="حذف">✕</button>`;
    wrap.appendChild(div);
  };
  wrap.onclick = (e) => {
    const btn = e.target.closest('[data-del-row]');
    if (btn) btn.closest('.price-row').remove();
  };
}

async function loadUsage() {
  try {
    const u = await api.get('/api/usage?days=30');
    state.usage = u;
    const block = $('#usage-block');
    if (!block) return;
    block.innerHTML = `
      <div class="kv"><span>طلبات آخر ٣٠ يومًا</span><span>${fmtNum(u.totals.calls)}</span></div>
      <div class="kv"><span>توكنات الدخل</span><span>${fmtNum(u.totals.tin)}</span></div>
      <div class="kv"><span>توكنات الخرج</span><span>${fmtNum(u.totals.tout)}</span></div>
      <div class="kv"><span>التكلفة التقديرية</span><span>${fmtCost(u.totals.cost)}</span></div>
      ${u.byModel.length ? `<table class="data" style="margin-top:12px"><thead><tr><th>الموديل</th><th>طلبات</th><th>دخل</th><th>خرج</th><th>تكلفة</th></tr></thead><tbody>
        ${u.byModel.map((m) => `<tr><td>${escapeHtml(m.model || '—')}</td><td>${fmtNum(m.calls)}</td><td>${fmtNum(m.tin)}</td><td>${fmtNum(m.tout)}</td><td>${fmtCost(m.cost)}</td></tr>`).join('')}
      </tbody></table>` : ''}`;
  } catch (err) {
    const block = $('#usage-block');
    if (block) block.textContent = err.message;
  }
}

function wireSettings() {
  const root = $('#view-settings');

  const providerSelect = $('#provider-select', root);
  if (providerSelect) providerSelect.onchange = async (e) => {
    try {
      await api.put('/api/settings/provider', { provider: e.target.value });
      await loadSettings();
      await refreshModels({ silent: true });
      renderSettings();
    } catch (err) { toast(err.message, 'err'); }
  };

  const saveKeyBtn = $('#save-key', root);
  if (saveKeyBtn) saveKeyBtn.onclick = async () => {
    const input = $('#key-input', root);
    const value = input.value.trim();
    if (!value) { toast('اكتب المفتاح أولًا', 'err'); return; }
    const btn = $('#save-key', root);
    btn.disabled = true; btn.textContent = 'جارٍ التحقق…';
    try {
      const res = await api.post('/api/settings/key', { key: value, provider: state.settings.provider });
      state.settings.key = res.key;
      state.models = res.models || [];
      toast('تم حفظ المفتاح والتحقق منه');
      await loadSettings();
      await refreshModels({ silent: true });
      renderSettings();
    } catch (err) {
      const box = $('#test-result', root);
      box.innerHTML = `<div class="notice err">${escapeHtml(err.message)}</div>`;
      btn.disabled = false; btn.textContent = 'حفظ واختبار';
    }
  };

  const testKeyBtn = $('#test-key', root);
  if (testKeyBtn) testKeyBtn.onclick = async () => {
    const box = $('#test-result', root);
    box.innerHTML = '<div class="notice">جارٍ الاختبار…</div>';
    const res = await api.post('/api/settings/test');
    if (res.ok) {
      box.innerHTML = `<div class="notice ok">الاتصال سليم — ${escapeHtml(res.providerLabel)} · ${fmtNum(res.modelCount)} موديل · ${res.latencyMs}ms${res.defaultModel ? ` · الافتراضي ${escapeHtml(res.defaultModel)}` : ''}</div>`;
      state.models = res.models || state.models;
      setStatus('ok', `متصل — ${res.providerLabel}`);
    } else {
      box.innerHTML = `<div class="notice err">${escapeHtml(res.error || 'فشل الاتصال')}</div>`;
      setStatus('err', res.error || 'فشل الاتصال');
    }
  };

  const del = $('#del-key', root);
  if (del) del.onclick = async () => {
    await api.del(`/api/settings/key?provider=${encodeURIComponent(state.settings.provider)}`);
    await loadSettings();
    await refreshModels({ silent: true });
    renderSettings();
    toast('تم حذف المفتاح');
  };

  $('#model-select', root).onchange = async (e) => {
    await api.put('/api/settings', { model: e.target.value });
    setModelChip(e.target.value);
    toast('تم تغيير الموديل');
  };

  const refreshModelsBtn = $('#refresh-models', root);
  if (refreshModelsBtn) refreshModelsBtn.onclick = async () => {
    await refreshModels();
    renderSettings();
  };

  const savePromptBtn = $('#save-prompt', root);
  if (savePromptBtn) savePromptBtn.onclick = async () => {
    await api.put('/api/settings', { system_prompt: $('#system-prompt', root).value });
    state.settings.system_prompt = $('#system-prompt', root).value;
    toast('تم حفظ تعليمات المساعد');
  };

  const savePricingBtn = $('#save-pricing', root);
  if (savePricingBtn) savePricingBtn.onclick = async () => {
    const pricing = {};
    for (const row of $$('.price-row', root)) {
      const model = $('[data-model]', row).value.trim();
      const tin = $('[data-in]', row).value.trim();
      const tout = $('[data-out]', row).value.trim();
      if (!model) continue;
      if (tin === '' && tout === '') continue;
      pricing[model] = { in: Number(tin || 0), out: Number(tout || 0) };
    }
    try {
      await api.put('/api/settings', { pricing });
      state.settings.pricing = pricing;
      toast('تم حفظ جدول الأسعار');
      loadUsage();
    } catch (err) { toast(err.message, 'err'); }
  };

  root.querySelectorAll('[data-theme-btn]').forEach((btn) => {
    btn.onclick = async () => {
      applyTheme(btn.dataset.themeBtn);
      await api.put('/api/settings', { theme: btn.dataset.themeBtn });
      state.settings.theme = btn.dataset.themeBtn;
      renderSettings();
    };
  });

  $('#export-backup', root).onclick = () => { window.location.href = '/api/backup'; };

  $('#reset-data', root).onclick = () => {
    modal({
      title: 'حذف كل البيانات', danger: true, confirmText: 'حذف نهائي',
      body: `<p>سيتم حذف كل المحادثات والملفات المرفوعة نهائيًا. لا يمكن التراجع.</p>
             <div class="field"><label>اكتب DELETE للتأكيد</label><input name="confirm" required></div>`,
      onConfirm: async (data) => {
        if (data.confirm !== 'DELETE') { toast('اكتب DELETE كما هو', 'err'); return false; }
        await api.post('/api/data/reset', { confirm: 'DELETE' });
        state.currentId = null; state.messages = []; localStorage.removeItem('lastConv');
        await loadConversations();
        renderMessages();
        toast('تم حذف البيانات');
      },
    });
  };
}

/* ---------------- views ---------------- */
function showView(view) {
  state.view = view;
  $$('.nav-item[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $('#view-chat').classList.toggle('hidden', view !== 'chat');
  $('#view-projects').classList.toggle('hidden', view !== 'projects');
  $('#view-settings').classList.toggle('hidden', view !== 'settings');
  $('#shell').classList.remove('mobile-open');
  if (view === 'projects') renderProjects();
  if (view === 'settings') renderSettings();
  if (view === 'chat') setTimeout(() => scrollToBottom(false), 0);
}

/* ---------------- wiring ---------------- */
function wireEvents() {
  $('#new-chat').onclick = () => {
    state.currentId = null;
    state.messages = [];
    state.currentProjectId = null;
    localStorage.removeItem('lastConv');
    setTitle('محادثة جديدة');
    renderMessages();
    renderConversations();
    showView('chat');
    $('#input').focus();
  };

  let searchTimer;
  $('#search').oninput = (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      state.search = e.target.value.trim();
      await loadConversations();
    }, 220);
  };

  $$('.nav-item[data-view]').forEach((b) => { b.onclick = () => showView(b.dataset.view); });

  $('#theme-toggle').onclick = async () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try { await api.put('/api/settings', { theme: next }); } catch { /* local only */ }
    if (state.view === 'settings') renderSettings();
  };

  $('#archive-toggle').onclick = async () => {
    state.archive = !state.archive;
    $('#archive-label').textContent = state.archive ? 'العودة للمحادثات' : 'الأرشيف';
    await loadConversations();
  };

  $('#collapse-btn').onclick = () => $('#shell').classList.toggle('collapsed');
  $('#menu-btn').onclick = () => $('#shell').classList.toggle('mobile-open');
  const backdrop = $('#sidebar-backdrop');
  if (backdrop) backdrop.onclick = () => $('#shell').classList.remove('mobile-open');
  $('#model-chip').onclick = () => showView('settings');
  $('#refresh-models').onclick = () => refreshModels();

  $('#conv-list').onclick = async (e) => {
    const row = e.target.closest('.conv');
    if (!row) return;
    const id = row.dataset.id;
    const btn = e.target.closest('button');
    if (btn) {
      e.stopPropagation();
      const act = btn.dataset.act;
      if (act === 'rename') {
        const conv = state.conversations.find((c) => c.id === id);
        modal({
          title: 'إعادة تسمية', confirmText: 'حفظ',
          body: `<div class="field"><label>الاسم</label><input name="title" required value="${escapeHtml(conv?.title || '')}"></div>`,
          onConfirm: async (data) => {
            await api.patch(`/api/conversations/${id}`, { title: data.title });
            await loadConversations();
            if (state.currentId === id) setTitle(data.title);
          },
        });
      } else if (act === 'archive') {
        await api.patch(`/api/conversations/${id}`, { archived: state.archive ? 0 : 1 });
        if (state.currentId === id && !state.archive) {
          state.currentId = null; state.messages = []; renderMessages(); localStorage.removeItem('lastConv');
        }
        await loadConversations();
        toast(state.archive ? 'تمت الاستعادة' : 'تمت الأرشفة');
      } else if (act === 'delete') {
        modal({
          title: 'حذف المحادثة', danger: true, confirmText: 'حذف',
          body: '<p>سيتم حذف المحادثة ورسائلها نهائيًا.</p>',
          onConfirm: async () => {
            await api.del(`/api/conversations/${id}`);
            if (state.currentId === id) {
              state.currentId = null; state.messages = []; renderMessages(); localStorage.removeItem('lastConv');
            }
            await loadConversations();
            toast('تم الحذف');
          },
        });
      }
      return;
    }
    await openConversation(id);
  };

  $('#messages').onclick = async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const msgEl = e.target.closest('.msg');
    const act = btn.dataset.act;
    if (act === 'copy') {
      const content = $('.md', msgEl)?.innerText || '';
      try { await navigator.clipboard.writeText(content); toast('تم النسخ'); }
      catch { toast('تعذر النسخ', 'err'); }
    } else if (act === 'retry') {
      regenerate();
    }
  };

  const input = $('#input');
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });

  $('#composer').onsubmit = (e) => { e.preventDefault(); send(); };
  $('#stop-btn').onclick = () => { state.abort?.abort(); };

  $('#attach-btn').onclick = () => $('#file-input').click();
  $('#file-input').onchange = (e) => uploadFiles(e.target.files);

  $('#attachments').onclick = (e) => {
    const btn = e.target.closest('[data-remove]');
    if (!btn) return;
    state.pendingAttachments = state.pendingAttachments.filter((a) => a.id !== btn.dataset.remove);
    renderAttachments();
  };

  const wrap = $('.composer-wrap');
  ['dragenter', 'dragover'].forEach((ev) => wrap.addEventListener(ev, (e) => {
    e.preventDefault(); wrap.classList.add('dragging');
  }));
  ['dragleave', 'drop'].forEach((ev) => wrap.addEventListener(ev, (e) => {
    e.preventDefault();
    if (ev === 'dragleave' && wrap.contains(e.relatedTarget)) return;
    wrap.classList.remove('dragging');
  }));
  wrap.addEventListener('drop', (e) => uploadFiles(e.dataTransfer.files));

  $('#suggestions').onclick = (e) => {
    const btn = e.target.closest('.suggestion');
    if (!btn) return;
    const input2 = $('#input');
    input2.value = btn.dataset.text;
    input2.focus();
    input2.dispatchEvent(new Event('input'));
  };

  $('#conv-title').ondblclick = () => {
    if (!state.currentId) return;
    const node = $('#conv-title');
    node.contentEditable = 'true';
    node.focus();
    document.execCommand?.('selectAll', false, null);
    const finish = async () => {
      node.contentEditable = 'false';
      const title = node.textContent.trim();
      if (title && title !== 'محادثة جديدة') {
        try { await api.patch(`/api/conversations/${state.currentId}`, { title }); await loadConversations(); }
        catch (err) { toast(err.message, 'err'); }
      }
    };
    node.onblur = finish;
    node.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); node.blur(); } };
  };

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { $('#modal-root').innerHTML = ''; }
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); $('#search').focus(); }
  });
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
}

boot().catch((err) => {
  console.error(err);
  showLogin({ passwordRequired: true });
  $('#login-error').textContent = 'تعذر تحميل التطبيق. أعد تحميل الصفحة.';
});

/** nonce جديد لكل محاولة دخول: يربط التوكن بالمحاولة ويمنع إعادة استخدامه. */
function newNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
