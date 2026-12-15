import { confirmDialog, get, h, icon, menu, modal, fail, loading, post, sleep } from './lib.js';

const PAGES = [
  ['overview', 'Overview', 'overview', 'o'], ['publisher', 'Publisher', 'upload', 'p'], ['experiments', 'Experiments', 'flask', 'x'], ['planner', 'Planner', 'calendar', 'l'],
  ['drafts', 'Drafts', 'file', 'd'], ['history', 'Publishing History', 'history', 'h'], ['analytics', 'Analytics', 'chart', 'a'],
  ['auto-reply', 'Auto-Reply', 'reply', 'r'], ['auto-dm', 'Auto-DM', 'send', 'm'], ['settings', 'Settings', 'settings', 's'], ['help', 'Help', 'help', 'e'],
];
const loaders = Object.fromEntries(PAGES.map(([id]) => [id, () => import(`./pages/${id}.js`)]));

const $ = (id) => document.getElementById(id);
const state = { cleanup: [], nav: 0, summary: null };

function parseHash() {
  const [path, qs] = (location.hash.slice(2) || 'overview').split('?');
  return { id: PAGES.some((p) => p[0] === path) ? path : 'overview', params: new URLSearchParams(qs || '') };
}

async function route() {
  const { id, params } = parseHash();
  const nav = ++state.nav;
  state.cleanup.splice(0).forEach((f) => f());
  document.querySelectorAll('#layer .scrim, #layer .menu').forEach((n) => n.remove());
  const title = PAGES.find((p) => p[0] === id)[1];
  document.title = `${title} · Instazap`;
  $('title').textContent = title;
  $('title').tabIndex = -1; if (state.nav > 1) $('title').focus({ preventScroll: true }); // keyboard users land on the page, not on <body>
  $('head-actions').replaceChildren();
  const page = $('page');
  page.replaceChildren(loading());
  drawNav();
  try {
    const mod = await loaders[id]();
    if (nav !== state.nav) return;
    const root = h('div');
    page.replaceChildren(root);
    page.classList.remove('enter'); void page.offsetWidth; page.classList.add('enter');
    const ctx = {
      root, params, refreshSummary,
      actions: (...els) => $('head-actions').replaceChildren(...els),
      poll(fn, ms) { const t = setInterval(() => { if (!document.hidden) fn(); }, ms); state.cleanup.push(() => clearInterval(t)); },
      onCleanup: (f) => state.cleanup.push(f),
      go: (hash) => { location.hash = hash; },
    };
    const out = await mod.default(ctx);
    if (typeof out === 'function') state.cleanup.push(out);
  } catch (e) {
    if (nav === state.nav) page.replaceChildren(h('div.callout.bad', {}, icon('alert'), h('div', {}, h('b', {}, 'This page failed to load'), h('p.t2', {}, e.message))));
  }
}

function drawNav() {
  const { id } = parseHash();
  const s = state.summary;
  const counts = { drafts: s?.counts?.draft, publisher: null, planner: s?.counts?.scheduled };
  const stale = !!s?.webhookStale; // Meta still has an old callback URL
  const conn = s?.connection;
  $('side').replaceChildren(
    h('div.brand', {}, icon('brand'), h('span', {}, 'Instazap')),
    h('button.acct', { type: 'button', 'aria-label': 'Switch account', 'aria-haspopup': 'menu', onclick: openAccounts },
      conn?.picture ? h('img', { src: conn.picture, alt: '', referrerpolicy: 'no-referrer', onerror: (e) => e.target.replaceWith(h('div.av')) }) : h('div.av'),
      h('div.trunc.grow', {}, h('b.trunc', {}, conn?.connected ? `@${conn.username}` : 'Not connected'), h('span.sm.muted', {}, conn?.connected ? `Graph ${conn.version}` : 'Open Settings to connect')), icon('down')),
    h('nav.nav', { 'aria-label': 'Main' }, PAGES.map(([pid, label, ic]) => [
      pid === 'settings' ? h('div.gap') : null,
      h('a', { href: `#/${pid}`, 'aria-current': pid === id ? 'page' : null }, icon(ic), h('span.lbl', {}, label), counts[pid] ? h('span.count', {}, counts[pid]) : null, pid === 'auto-reply' && stale ? h('span.dot.warn.nav-dot', { role: 'img', 'aria-label': 'Meta callback URL is out of date', 'data-tip': 'Meta callback URL is out of date' }) : null),
    ])),
    h('div.side-foot', {},
      h('div.row', {}, h('span.dot' + (s && Date.now() - s.schedulerLastTick < 60000 ? '.on' : '')), h('span.sm.t2', {}, 'Scheduler')),
      h('span.sm.muted', {}, 'Scheduled posts publish only while this app is running.'),
      h('span.sm.muted.keys', {}, h('kbd', {}, '?'), ' shortcuts')),
  );
}

// ---------- accounts ----------
async function openAccounts(e) {
  const r = e.currentTarget.getBoundingClientRect();
  let list;
  try { list = await get('/api/profiles'); } catch (err) { fail(err); return; }
  menu(r.left, r.bottom + 4, [
    ...list.profiles.map((p) => ({ label: p.name, icon: p.id === list.current ? 'check' : 'blank', run: () => p.id !== list.current && switchAccount(p.id) })),
    '-',
    { label: 'Add another account', icon: 'plus', run: addAccount },
  ]);
}
async function addAccount() {
  const ok = await confirmDialog({ title: 'Add another account?', message: 'This starts a completely fresh setup with its own token, drafts, history and auto-reply. Your current account stays as it is and you can switch back from this menu. Scheduled posts only publish for the account that is active, so keep the one with a schedule open.', confirm: 'Add account' });
  if (!ok) return;
  try { const { id } = await post('/api/profiles', {}); await waitForSwitch(id, '#/settings'); } catch (err) { fail(err); }
}
async function switchAccount(id) {
  try { await post('/api/profiles/switch', { id }); await waitForSwitch(id, '#/overview'); } catch (err) { fail(err); }
}
/** The server restarts on the other account's folder; wait for it, then reload so every page starts clean. */
async function waitForSwitch(id, landing) {
  const veil = h('div.scrim', {}, h('div.row', { style: { gap: '12px' } }, h('span.spin'), h('span', {}, 'Switching account')));
  document.getElementById('layer').append(veil);
  await sleep(600);
  for (let i = 0; i < 60; i++) {
    try { if ((await get('/api/profiles')).current === id) { location.hash = landing; location.reload(); return; } } catch { /* the server is restarting */ }
    await sleep(500);
  }
  veil.remove();
  fail(new Error('Switching took too long. Reload the page.'));
}

export async function refreshSummary() {
  try { state.summary = await get('/api/overview'); document.documentElement.dataset.theme = state.summary.theme || document.documentElement.dataset.theme; drawNav(); } catch { /* shown by pages */ }
  return state.summary;
}

// ---------- keyboard ----------
let chord = 0;
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input,textarea,select,[contenteditable]') || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('.scrim')) return; // not while a dialog is open
  if (e.key === '?') { showHelp(); return; }
  if (e.key === 'g') { chord = Date.now(); return; }
  if (chord && Date.now() - chord < 1200) {
    const p = PAGES.find((x) => x[3] === e.key);
    if (p) { location.hash = `#/${p[0]}`; chord = 0; e.preventDefault(); }
  }
});
function showHelp() {
  const rows = [['g then o / p / x / l / d / h / a / r / m / s / e', 'Go to Overview, Publisher, Experiments, Planner, Drafts, History, Analytics, Auto-Reply, Auto-DM, Settings, Help'], ['n', 'New video (Publisher)'], ['Ctrl+S', 'Save draft (Publisher)'], ['Ctrl+Enter', 'Publish now (Publisher)'], ['Right-click', 'Context menu on posts'], ['Esc', 'Close dialog'], ['?', 'This help']];
  modal({ title: 'Keyboard shortcuts', body: h('div.stack-sm', {}, rows.map(([k, d]) => h('div.row.sp', {}, h('span.t2', {}, d), h('kbd', {}, k)))), actions: [{ label: 'Close', cls: 'primary' }] });
}

if (location.search) history.replaceState(null, '', location.pathname + location.hash); // drop the one-time launch key from the address bar
addEventListener('hashchange', route);
addEventListener('unhandledrejection', (e) => { if (e.reason?.name === 'ApiError') { fail(e.reason); e.preventDefault(); } });
await refreshSummary();
setInterval(() => { if (!document.hidden) refreshSummary(); }, 60000); // keeps the sidebar counts and the callback-URL warning current
route();
