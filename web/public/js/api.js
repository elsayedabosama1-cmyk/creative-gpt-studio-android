// مفتاح التطبيق: بيتحفظ أول تشغيل من رابط الـAPK (?k=…) وبيتبعت مع كل طلب.
const appKey = (() => { try { return localStorage.getItem('cgs_key') || ''; } catch { return ''; } })();
const f = (path, init = {}) => {
  const headers = new Headers(init.headers || {});
  if (appKey) headers.set('x-cgs-key', appKey);
  return fetch(path, { ...init, headers });
};

async function handle(res) {
  let data = null;
  try { data = await res.json(); } catch { /* no json */ }
  if (!res.ok) {
    const err = new Error(data?.message || data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.error || '';
    throw err;
  }
  return data;
}

export const api = {
  get: (path) => f(path, { credentials: 'same-origin' }).then(handle),
  post: (path, body) => f(path, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  }).then(handle),
  put: (path, body) => f(path, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  }).then(handle),
  patch: (path, body) => f(path, {
    method: 'PATCH', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  }).then(handle),
  del: (path) => f(path, { method: 'DELETE', credentials: 'same-origin' }).then(handle),
  upload: (file) => f(`/api/uploads?name=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(file.type || 'application/octet-stream')}`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  }).then(handle),
};

export async function streamChat(conversationId, payload, handlers, signal) {
  const res = await f(`/api/conversations/${conversationId}/messages`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload), signal,
  });
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    const err = new Error(data?.message || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const line = frame.split('\n').find((l) => l.startsWith('data: '));
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line.slice(6)); } catch { continue; }
      if (ev.type === 'meta' && handlers.onMeta) handlers.onMeta(ev);
      else if (ev.type === 'delta' && handlers.onDelta) handlers.onDelta(ev);
      else if (ev.type === 'done' && handlers.onDone) handlers.onDone(ev);
      else if (ev.type === 'error' && handlers.onError) handlers.onError(ev);
    }
  }
}
