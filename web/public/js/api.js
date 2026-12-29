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
  get: (path) => fetch(path, { credentials: 'same-origin' }).then(handle),
  post: (path, body) => fetch(path, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  }).then(handle),
  put: (path, body) => fetch(path, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  }).then(handle),
  patch: (path, body) => fetch(path, {
    method: 'PATCH', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  }).then(handle),
  del: (path) => fetch(path, { method: 'DELETE', credentials: 'same-origin' }).then(handle),
  upload: (file) => fetch(`/api/uploads?name=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(file.type || 'application/octet-stream')}`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  }).then(handle),
};

export async function streamChat(conversationId, payload, handlers, signal) {
  const res = await fetch(`/api/conversations/${conversationId}/messages`, {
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
