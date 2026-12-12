import { api, confirmDialog, contextMenu, empty, fail, field, get, h, icon, kindBadge, loading, menu, modal, post, segmented, statusBadge, thumbEl, toast, toLocalInput, tzFmt, withLiveConfirm } from '../lib.js';

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const pad = (n) => String(n).padStart(2, '0');
const key = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`;

export default async function planner(ctx) {
  const root = ctx.root;
  let posts = [], tz = 'Asia/Jakarta', view = 'calendar';
  let ym = { y: 0, m: 0 };
  async function load() {
    const r = await get('/api/posts?filter=all'); posts = r.posts; tz = r.timezone;
    if (!ym.y) { const t = toLocalInput(Date.now(), tz); ym = { y: +t.slice(0, 4), m: +t.slice(5, 7) - 1 }; }
    draw();
  }
  const when = (p) => p.scheduledAt || p.publishedAt;
  const safeLink = (u) => (/^https:\/\/(www\.)?instagram\.com\//.test(u || '') ? u : null);
  const dayOf = (p) => toLocalInput(when(p), tz).slice(0, 10);

  async function reschedule(p, local) {
    try { await api('PATCH', `/api/posts/${p.id}`, { scheduledLocal: local, confirm: undefined }); toast(`Moved to ${local.replace('T', ' ')} (${tz})`); await load(); ctx.refreshSummary(); } catch (e) { fail(e); }
  }
  async function del(p) {
    if (!(await confirmDialog({ title: 'Delete this canceled post?', message: 'The post is removed for good. The video file stays in your library folder.', confirm: 'Delete', cancel: 'Keep', danger: true }))) return false;
    try { await api('DELETE', `/api/posts/${p.id}`); toast('Deleted'); await load(); ctx.refreshSummary(); return true; } catch (e) { fail(e); return false; }
  }
  const act = async (p, name, body = {}) => { try { await withLiveConfirm((confirm) => post(`/api/posts/${p.id}/${name}`, { ...body, confirm }), 'Instazap will publish this Reel.'); await load(); ctx.refreshSummary(); } catch (e) { fail(e); } };
  const menuFor = (p) => (p.source === 'instagram' ? [safeLink(p.permalink) ? { label: 'Open on Instagram', icon: 'ext', run: () => window.open(safeLink(p.permalink), '_blank', 'noopener') } : null].filter(Boolean) : [
    { label: 'Open in Publisher', icon: 'upload', run: () => ctx.go(`#/publisher?post=${p.id}`) },
    p.status === 'scheduled' ? { label: 'Publish now', icon: 'send', run: () => act(p, 'publish') } : null,
    { label: 'Duplicate as draft', icon: 'copy', run: async () => { try { await post(`/api/posts/${p.id}/duplicate`); toast('Duplicated to Drafts'); } catch (e) { fail(e); } } },
    p.status === 'scheduled' ? '-' : null,
    p.status === 'scheduled' ? { label: 'Cancel schedule', icon: 'x', danger: true, run: async () => { if (await confirmDialog({ title: 'Cancel this scheduled post?', message: 'It will not be published. You can reopen it as a draft later.', confirm: 'Cancel schedule', cancel: 'Keep scheduled', danger: true })) { await post(`/api/posts/${p.id}/cancel`); load(); ctx.refreshSummary(); } } } : null,
    p.status === 'canceled' ? { label: 'Delete', icon: 'trash', danger: true, run: () => del(p) } : null,
    p.status === 'canceled' || p.status === 'failed' ? { label: 'Move to drafts', icon: 'file', run: async () => { try { await post(`/api/posts/${p.id}/draft`); load(); } catch (e) { fail(e); } } } : null,
  ].filter(Boolean));

  function openPost(p) {
    const t = h('input.input.mono', { type: 'datetime-local', value: p.scheduledLocal || toLocalInput(when(p), tz), disabled: p.status !== 'scheduled' });
    modal({ title: p.asset?.name || 'Post', wide: false, body: [h('div.row', {}, thumbEl(p, '.lg'), h('div.grow', {}, h('div.row.wrap', {}, statusBadge(p.status), kindBadge(p)), h('p.t2', { style: { marginTop: '8px', whiteSpace: 'pre-wrap' } }, (p.caption || 'No caption').slice(0, 240)))),
      p.status === 'scheduled' ? field(`Time (${tz})`, t) : h('div.t2', {}, tzFmt(when(p), tz)), p.error ? h('div.callout.bad', {}, icon('alert'), p.error.message) : null,
      safeLink(p.permalink) && !p.removedOnInstagram ? h('a.row', { href: safeLink(p.permalink), target: '_blank', rel: 'noopener' }, icon('ext'), 'Open on Instagram') : null],
    actions: [...(p.source === 'instagram' ? [] : [{ label: 'Open in Publisher', onClick: () => ctx.go(`#/publisher?post=${p.id}`) }]), ...(p.status === 'scheduled' ? [{ label: 'Save time', cls: 'primary', onClick: () => reschedule(p, t.value) }] : [...(p.status === 'canceled' ? [{ label: 'Delete', cls: 'danger', onClick: async (close) => { if (await del(p)) close(); return false; } }] : []), { label: 'Close', cls: 'primary' }])] });
  }

  function scheduleDraft(dayKey) {
    const drafts = posts.filter((p) => p.status === 'draft' && p.asset);
    if (!drafts.length) { toast('No drafts to schedule. Add a video in the Publisher first.', 'err'); return; }
    const sel = h('select.input', {}, drafts.map((p) => h('option', { value: p.id }, `${p.asset.name} · ${(p.caption || '').slice(0, 30)}`)));
    const t = h('input.input.mono', { type: 'datetime-local', value: `${dayKey}T18:00` });
    modal({ title: 'Schedule a draft', body: [field('Draft', sel), field(`Time (${tz})`, t)], actions: [{ label: 'Cancel' }, { label: 'Schedule', cls: 'primary', keep: true, onClick: async (close) => { try { const r = await withLiveConfirm((confirm) => post(`/api/posts/${sel.value}/schedule`, { local: t.value, confirm }), 'Instazap will publish this Reel at the scheduled time.'); if (!r) return false; close(); load(); ctx.refreshSummary(); } catch (e) { fail(e); return false; } } }] });
  }

  function calendar() {
    const first = new Date(Date.UTC(ym.y, ym.m, 1)), lead = (first.getUTCDay() + 6) % 7, dim = new Date(Date.UTC(ym.y, ym.m + 1, 0)).getUTCDate();
    const cells = [];
    const byDay = new Map();
    for (const p of posts.filter((x) => when(x) && ['scheduled', 'published', 'failed', 'canceled'].includes(x.status))) { const k = dayOf(p); (byDay.get(k) || byDay.set(k, []).get(k)).push(p); }
    const todayKey = toLocalInput(Date.now(), tz).slice(0, 10);
    for (let i = 0; i < Math.ceil((lead + dim) / 7) * 7; i++) {
      const d = new Date(Date.UTC(ym.y, ym.m, 1 - lead + i)); const k = key(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); const out = d.getUTCMonth() !== ym.m;
      const cell = h('div.day' + (out ? '.out' : '') + (k === todayKey ? '.today' : ''), { 'data-day': k,
        ondragover: (e) => { e.preventDefault(); cell.classList.add('over'); }, ondragleave: () => cell.classList.remove('over'),
        ondrop: (e) => { e.preventDefault(); cell.classList.remove('over'); const p = posts.find((x) => x.id === e.dataTransfer.getData('text/plain')); if (p && p.status === 'scheduled' && k !== p.scheduledLocal.slice(0, 10)) reschedule(p, `${k}T${p.scheduledLocal.slice(11)}`); },
        ondblclick: (e) => { if (e.target === cell || e.target.classList.contains('dn')) scheduleDraft(k); } },
      h('div.dn', {}, d.getUTCDate()),
      (byDay.get(k) || []).sort((a, b) => when(a) - when(b)).map((p) => {
        const c = h('div.chip' + (p.kind === 'trial' ? '.trial' : '') + (p.status === 'published' ? '.published' : p.status === 'failed' ? '.failed' : p.status === 'canceled' ? '.canceled' : ''), { draggable: p.status === 'scheduled', tabindex: 0, role: 'button', 'data-tip': `${statusLabel(p)} · ${p.caption.slice(0, 80) || p.asset?.name || ''}`,
          ondragstart: (e) => e.dataTransfer.setData('text/plain', p.id), onclick: () => openPost(p), onkeydown: (e) => e.key === 'Enter' && openPost(p) },
        h('span.timecode', {}, toLocalInput(when(p), tz).slice(11)), h('span.trunc', {}, p.caption || p.asset?.name || 'Untitled'));
        contextMenu(c, () => menuFor(p)); return c;
      }));
      cells.push(cell);
    }
    return h('div', {}, h('div.cal', {}, DOW.map((d) => h('div.dow', {}, d)), cells), h('p.sm.muted', { style: { marginTop: '8px' } }, 'Drag a scheduled Reel to another day to move it (the time stays). Double-click a day to schedule a draft. Right-click a Reel for more.'));
  }
  const statusLabel = (p) => p.status[0].toUpperCase() + p.status.slice(1);

  function queue() {
    const rows = posts.filter((p) => p.status === 'scheduled').sort((a, b) => a.scheduledAt - b.scheduledAt);
    if (!rows.length) return h('div.panel', {}, empty('calendar', 'Nothing in the queue', 'Scheduled Reels appear here in the order they will publish.', h('a.btn', { href: '#/publisher' }, 'Open Publisher')));
    return h('div.panel', {}, h('table.t', {}, h('thead', {}, h('tr', {}, ['Reel', 'Type', `Publishes (${tz})`, 'In', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, rows.map((p) => { const tr = h('tr', { onclick: () => openPost(p) }, h('td', {}, h('div.row', {}, thumbEl(p), h('div.trunc', { style: { maxWidth: '360px' } }, p.caption || p.asset?.name || 'Untitled'))), h('td', {}, kindBadge(p)), h('td.mono', {}, p.scheduledLocal.replace('T', ' ')), h('td.muted', {}, eta(p.scheduledAt)), h('td.r', {}, h('button.btn.ghost.xs.icon', { 'aria-label': 'Actions', onclick: (e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); menu(r.left - 160, r.bottom, menuFor(p)); } }, icon('more')))); contextMenu(tr, () => menuFor(p)); return tr; }))));
  }
  const eta = (ms) => { const m = Math.round((ms - Date.now()) / 60000); return m < 0 ? 'due' : m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`; };

  function draw() {
    const label = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(ym.y, ym.m, 1));
    ctx.actions(segmented([['calendar', 'Calendar'], ['queue', 'Queue']], view, (v) => { view = v; draw(); }),
      view === 'calendar' ? h('div.row', {}, h('button.btn.icon', { 'aria-label': 'Previous month', onclick: () => { ym = ym.m ? { y: ym.y, m: ym.m - 1 } : { y: ym.y - 1, m: 11 }; draw(); } }, icon('left')), h('span.mono', { style: { minWidth: '120px', textAlign: 'center' } }, label), h('button.btn.icon', { 'aria-label': 'Next month', onclick: () => { ym = ym.m < 11 ? { y: ym.y, m: ym.m + 1 } : { y: ym.y + 1, m: 0 }; draw(); } }, icon('right')), h('button.btn', { onclick: () => { ym = { y: +toLocalInput(Date.now(), tz).slice(0, 4), m: +toLocalInput(Date.now(), tz).slice(5, 7) - 1 }; draw(); } }, 'Today')) : null);
    root.replaceChildren(h('div.callout', { style: { marginBottom: '16px' } }, icon('info'), h('span.t2', {}, 'Scheduled Reels publish only while Instazap is running on this PC. If it was closed at the time, the missed-post policy in Settings applies.')), view === 'calendar' ? calendar() : queue());
  }
  root.replaceChildren(loading());
  await load();
  ctx.poll(load, 15000);
}
