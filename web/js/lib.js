// Shared UI helpers: element builder, icons, API client, toasts, dialogs, menus, formatting.
const NS = 'http://www.w3.org/2000/svg';

// Pages build optional children as `cond ? el : null`; keep null/false from becoming the text "null".
const nativeReplace = Element.prototype.replaceChildren;
Element.prototype.replaceChildren = function replaceChildren(...kids) { return nativeReplace.apply(this, kids.flat().filter((k) => k != null && k !== false)); };

export function h(tag, props, ...kids) {
  const [name, ...cls] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className += ` ${v}`;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected' || k === 'indeterminate') el[k] = v;
    else if (k === 'html') el.innerHTML = v;
    else if (v == null || v === false) continue;
    else el.setAttribute(k, v === true ? (k === 'draggable' ? 'true' : '') : v);
  }
  const add = (c) => {
    if (c == null || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  kids.forEach(add);
  return el;
}

const PATHS = {
  overview: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
  calendar: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  chart: '<path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
  reply: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  settings: '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', check: '<path d="M20 6 9 17l-5-5"/>', plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
  eyeoff: '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  left: '<path d="m15 18-6-6 6-6"/>', right: '<path d="m9 18 6-6-6-6"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  ext: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  film: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18"/><path d="M3 7.5h4"/><path d="M3 12h18"/><path d="M3 16.5h4"/><path d="M17 3v18"/><path d="M17 7.5h4"/><path d="M17 16.5h4"/>',
  image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>', more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>', link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  brand: '<path d="M6 5h12L9 19h9"/>',
  bolt: '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>', play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>', down: '<path d="m6 9 6 6 6-6"/>',
  flask: '<path d="M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2"/><path d="M8.5 2h7"/><path d="M7 16h10"/>',
  arrowUp: '<path d="M12 19V5"/><path d="m5 12 7-7 7 7"/>', arrowDown: '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>', equal: '<path d="M5 9h14"/><path d="M5 15h14"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
};
export function icon(name) {
  const s = document.createElementNS(NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.5'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true'); s.setAttribute('width', '16'); s.setAttribute('height', '16');
  s.innerHTML = PATHS[name] || '';
  return s;
}

// ---------- API ----------
export class ApiError extends Error {
  constructor(status, body) { super(body?.error?.message || `Request failed (${status})`); this.name = 'ApiError'; this.status = status; this.code = body?.error?.code; }
}
export async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, { method, headers: { 'x-instazap': '1', ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch { throw new ApiError(0, { error: { message: 'Cannot reach the Instazap server. Is it still running?' } }); }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}
export const get = (p) => api('GET', p);
export const post = (p, b = {}) => api('POST', p, b);

/** XHR so uploads report progress. */
export function upload(file, kind, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', `/api/assets?kind=${kind}`);
    x.setRequestHeader('x-instazap', '1'); x.setRequestHeader('x-filename', encodeURIComponent(file.name));
    x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch { /* ignore */ } x.status < 300 ? resolve(j) : reject(new ApiError(x.status, j)); };
    x.onerror = () => reject(new ApiError(0, { error: { message: 'Upload failed: connection lost' } }));
    x.send(file);
  });
}

// ---------- overlays ----------
const layer = () => document.getElementById('layer');
let toastBox;
export function toast(message, kind = 'ok', ms = 4500) {
  if (!toastBox || !toastBox.isConnected) { toastBox = h('div.toasts', { role: 'status', 'aria-live': 'polite' }); layer().append(toastBox); }
  if ([...toastBox.children].some((n) => n.textContent === String(message))) return; // polling must not stack identical errors
  const t = h('div.toast' + (kind === 'err' ? '.err' : '.ok'), {}, icon(kind === 'err' ? 'alert' : 'check'), h('div', {}, message));
  toastBox.append(t);
  setTimeout(() => t.remove(), kind === 'err' ? Math.max(ms, 8000) : ms);
}
export const fail = (e) => toast(e.message || String(e), 'err');

export function modal({ title, body, actions = [], wide = false, onClose }) {
  const opener = document.activeElement;
  const close = () => { scrim.remove(); document.removeEventListener('keydown', esc); opener?.isConnected && opener.focus?.(); onClose?.(); };
  const esc = (e) => {
    if (e.key === 'Escape') close();
    if (e.key === 'Tab') { // keep focus inside the dialog
      const f = [...scrim.querySelectorAll('input,textarea,select,button:not([disabled]),a[href]')];
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f.at(-1).focus(); } else if (!e.shiftKey && document.activeElement === f.at(-1)) { e.preventDefault(); f[0].focus(); }
    }
  };
  const scrim = h('div.scrim', { onmousedown: (e) => e.target === scrim && close() },
    h('div.modal' + (wide ? '.wide' : ''), { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div.mh', {}, title), h('div.mb', {}, body),
      actions.length ? h('div.mf', {}, actions.map((a) => h('button.btn' + (a.cls ? `.${a.cls}` : ''), { onclick: async () => { if ((await a.onClick?.(close)) !== false && !a.keep) close(); } }, a.label))) : null));
  document.addEventListener('keydown', esc);
  layer().append(scrim);
  (scrim.querySelector('input,textarea') || scrim.querySelector('.mf button:not(.danger):not(.accent):not(.primary)') || scrim.querySelector('.mf button'))?.focus(); // destructive dialogs start on Cancel
  return { close, el: scrim };
}
export const confirmDialog = ({ title, message, confirm = 'Confirm', cancel = 'Cancel', danger = false }) => new Promise((resolve) => {
  let done = false;
  const finish = (v) => { if (!done) { done = true; resolve(v); } };
  modal({ title, body: h('p', {}, message), onClose: () => finish(false), actions: [{ label: cancel, onClick: () => finish(false) }, { label: confirm, cls: danger ? 'danger' : 'primary', onClick: () => finish(true) }] });
});

/** Run an action that may need the one-time live-publish confirmation (typed word). */
export async function withLiveConfirm(run, describe) {
  try { return await run(undefined); } catch (e) {
    if (e.code !== 'CONFIRMATION_REQUIRED') throw e;
    return new Promise((resolve, reject) => {
      const input = h('input.input', { placeholder: 'PUBLISH', autocomplete: 'off', 'aria-label': 'Type PUBLISH to confirm' });
      let settled = false;
      modal({
        title: 'Confirm your first live publish',
        body: [h('p', {}, `${describe} This will use your real Instagram account through the official API. You only have to confirm once.`), h('div.field', {}, h('label', {}, 'Type PUBLISH to continue'), input)],
        onClose: () => { if (!settled) { settled = true; resolve(null); } },
        actions: [{ label: 'Cancel' }, { label: 'Publish for real', cls: 'accent', keep: true, onClick: async (close) => {
          if (input.value !== 'PUBLISH') { toast('Type PUBLISH exactly to confirm.', 'err'); return false; }
          settled = true; close();
          try { resolve(await run('PUBLISH')); } catch (er) { reject(er); }
          return false;
        } }],
      });
    });
  }
}

let openMenu;
export function menu(x, y, items) {
  openMenu?.remove();
  const m = h('div.menu', { role: 'menu' }, items.map((i) => (i === '-' ? h('hr') : h('button' + (i.danger ? '.danger' : ''), { role: 'menuitem', disabled: i.disabled, onclick: () => { m.remove(); i.run(); } }, i.icon ? icon(i.icon) : null, i.label))));
  layer().append(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`; m.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
  openMenu = m;
  const opener = document.activeElement;
  const items_ = [...m.querySelectorAll('button:not([disabled])')];
  items_[0]?.focus();
  m.addEventListener('keydown', (e) => {
    const i = items_.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items_[(i + 1) % items_.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items_[(i - 1 + items_.length) % items_.length].focus(); }
    else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); m.remove(); opener?.isConnected && opener.focus?.(); }
  });
  const off = (e) => { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('mousedown', off, true); } };
  setTimeout(() => document.addEventListener('mousedown', off, true));
  return m;
}
export const contextMenu = (el, build) => el.addEventListener('contextmenu', (e) => { e.preventDefault(); menu(e.clientX, e.clientY, build()); });

// ---------- formatting ----------
export function tzFmt(ms, tz, opts = { dateStyle: 'medium', timeStyle: 'short' }) { return ms ? new Intl.DateTimeFormat('en-GB', { timeZone: tz, ...opts }).format(ms) : '-'; }
export const dur = (s) => { s = Math.round(s || 0); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
export const bytes = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round((n || 0) / 1e3)} KB`);
export const num = (n) => (n == null ? '-' : new Intl.NumberFormat('en-US').format(n));
export const STATUS_LABEL = { draft: 'Draft', validating: 'Validating', converting: 'Converting', preparing_upload: 'Preparing upload', uploading: 'Uploading', processing: 'Processing', ready_to_publish: 'Ready to publish', publishing: 'Publishing', published: 'Published', failed: 'Failed', scheduled: 'Scheduled', canceled: 'Canceled' };
export const isActive = (s) => ['validating', 'converting', 'preparing_upload', 'uploading', 'processing', 'ready_to_publish', 'publishing'].includes(s);
export const statusBadge = (s) => h('span.badge' + (s === 'published' ? '.pos' : s === 'failed' || s === 'canceled' ? '.neg' : ''), {}, isActive(s) ? h('span.dot.warn') : null, STATUS_LABEL[s] || s);
export const kindBadge = (p) => (p.source === 'instagram' ? h('span.badge', { 'data-tip': 'Posted on Instagram outside Instazap. Shown read-only.' }, p.typeLabel) : p.kind === 'trial' ? h('span.badge.trial', { 'data-tip': 'Requested as a Trial Reel. Meta exposes no field to confirm trial status; check the Trial reels tab in the Instagram app.' }, 'Trial') : h('span.badge', {}, 'Regular'));
// A custom cover wins over the video frame; posts that already existed on Instagram bring their own picture.
export const thumbSrc = (p) => (p.thumbUrl || (p.thumbAssetId ? `/api/assets/${p.thumbAssetId}/thumb` : p.asset?.hasThumb ? `/api/assets/${p.asset.id}/thumb` : null));
export const thumbEl = (p, cls = '') => { const src = thumbSrc(p); return h('div.thumb' + cls, { style: src ? { backgroundImage: `url("${src}")` } : {} }); };
export function ago(ms, now = Date.now()) {
  if (!ms) return 'never';
  const m = Math.round((now - ms) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}
export const empty = (ic, title, text, action) => h('div.empty', {}, icon(ic), h('b', { style: { fontWeight: 500, color: 'var(--text)' } }, title), text ? h('p', {}, text) : null, action);
export const loading = () => h('div.row', { style: { padding: '48px', justifyContent: 'center' } }, h('span.spin'), h('span.muted', {}, 'Loading'));
/** One line per preflight check: a dot for the result, the check, and what it found. */
export const preflightList = (report) => h('div.stack-sm', {}, report.items.map((i) => h('div.row', { style: { alignItems: 'flex-start' } },
  h('span.dot' + ({ pass: '.on', warn: '.warn', fail: '.bad' }[i.status] || ''), { style: { marginTop: '6px' } }),
  h('div.grow', {}, h('div', {}, i.label), h('div.sm.muted', {}, i.detail)))));
export const copyText = async (t) => { try { await navigator.clipboard.writeText(t); toast('Copied'); } catch { toast('Copy failed', 'err'); } };

// ---------- form helpers ----------
let fieldSeq = 0;
export function field(label, control, hint) {
  const lab = h('label', {}, label);
  const input = control.matches?.('input,select,textarea') ? control : control.querySelector?.('input,select,textarea');
  if (input) { input.id ||= `f${++fieldSeq}`; lab.setAttribute('for', input.id); }
  return h('div.field', {}, lab, control, hint ? h('div.hint', {}, hint) : null);
}
export function toggle(label, sub, checked, onchange, disabled = false) {
  const input = h('input', { type: 'checkbox', checked: !!checked, disabled, 'aria-label': label || 'Enabled', onchange: () => onchange(input.checked) });
  return h('label.switch', {}, input, h('span.tr'), h('span.sl', {}, h('span', {}, label), sub ? h('small', {}, sub) : null));
}
export function segmented(options, value, onchange, disabled = false) {
  const wrap = h('div.seg', { role: 'group' });
  const draw = (v) => wrap.replaceChildren(...options.map(([val, label, tip]) => h('button', { type: 'button', 'aria-pressed': String(v === val), disabled, 'data-tip': tip, onclick: () => { if (v !== val) { draw(val); onchange(val); } } }, label)));
  draw(value);
  return wrap;
}
export const sec = (title, desc, ...body) => h('section.sec', {}, h('div', {}, h('h2', {}, title), desc ? h('p.d', {}, desc) : null), h('div.stack', {}, body));
export const select = (options, value, onchange) => h('select.input', { onchange: (e) => onchange(e.target.value) }, options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `YYYY-MM-DDTHH:mm` wall-clock string in `tz` (matches <input type="datetime-local">). */
export function toLocalInput(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
