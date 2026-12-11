import { contextMenu, copyText, empty, fail, get, h, icon, kindBadge, loading, post, statusBadge, thumbEl, toast, tzFmt } from '../lib.js';

const safeLink = (u) => (/^https:\/\/(www\.)?instagram\.com\//.test(u || '') ? u : null); // only ever link to Instagram
const FILTERS = [['all', 'All Reels'], ['trial', 'Trial Reels'], ['reel', 'Regular Reels'], ['scheduled', 'Scheduled'], ['published', 'Published'], ['failed', 'Failed'], ['draft', 'Drafts']];

export default async function history(ctx) {
  const root = ctx.root;
  let filter = 'all', q = '', rows = [], tz = 'Asia/Jakarta';
  const list = h('div'), search = h('input.input', { placeholder: 'Search captions', 'aria-label': 'Search captions', style: { width: '240px' }, oninput: (e) => { q = e.target.value; clearTimeout(search.t); search.t = setTimeout(load, 250); } });
  async function load() { const r = await get(`/api/posts?filter=${filter}${q ? `&q=${encodeURIComponent(q)}` : ''}`); rows = r.posts; tz = r.timezone; draw(); }

  async function detail(id) {
    const { post: p } = await get(`/api/posts/${id}`);
    const layer = document.getElementById('layer');
    const close = () => d.remove();
    const d = h('div.scrim', { style: { placeItems: 'stretch end', padding: 0 }, onmousedown: (e) => e.target === d && close() }, h('div.drawer', {},
      h('div.ph', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 16px', borderBottom: '1px solid var(--line)', minHeight: '56px' } }, h('div.row', {}, statusBadge(p.status), kindBadge(p)), h('button.btn.ghost.icon', { 'aria-label': 'Close', onclick: close }, icon('x'))),
      h('div.pb.stack', { style: { padding: '16px' } },
        h('div.row', {}, thumbEl(p, '.lg'), h('div.grow', {}, h('div.t2', { style: { whiteSpace: 'pre-wrap' } }, p.caption || 'No caption'))),
        h('dl', { style: { display: 'grid', gridTemplateColumns: '140px 1fr', gap: '8px', margin: 0 } }, ...[
          ['Requested', p.requestedTrial ? `Trial Reel · ${p.graduation === 'SS_PERFORMANCE' ? 'automatic graduation' : 'manual graduation'}` : 'Regular Reel'],
          ['Verified', p.requestedTrial ? 'Cannot be verified: Meta provides no field for trial status. Check the Trial reels tab in the Instagram app.' : 'n/a'],
          ['Media ID', p.mediaId || '-'], ['Container', p.containerId || '-'], ['Published', p.publishedAt ? tzFmt(p.publishedAt, tz, { dateStyle: 'medium', timeStyle: 'medium' }) : '-'], ['Scheduled', p.scheduledAt ? tzFmt(p.scheduledAt, tz, { dateStyle: 'medium', timeStyle: 'short' }) : '-'],
        ].flatMap(([k, v]) => [h('dt.muted', {}, k), h('dd.mono.sm', { style: { margin: 0, wordBreak: 'break-all' } }, v)])),
        p.error ? h('div.callout.bad', {}, icon('alert'), p.error.message) : null,
        h('div.row.wrap', {}, safeLink(p.permalink) ? h('a.btn', { href: safeLink(p.permalink), target: '_blank', rel: 'noopener' }, icon('ext'), 'Open on Instagram') : null,
          p.status === 'failed' ? h('button.btn', { onclick: async () => { try { await post(`/api/posts/${p.id}/retry`); toast('Retrying safely: Instagram is checked before anything is re-sent'); close(); load(); } catch (e) { fail(e); } } }, icon('refresh'), 'Retry safely') : null,
          h('button.btn', { onclick: async () => { await post(`/api/posts/${p.id}/duplicate`); toast('Duplicated to Drafts'); } }, icon('copy'), 'Duplicate as draft')),
        h('div.lab', {}, 'Timeline'), h('ul.tl', {}, p.events.map((e) => h('li', {}, h('span.timecode', {}, tzFmt(e.ts, tz, { timeStyle: 'medium' })), h('span.t2', {}, h('b', { style: { fontWeight: 500, color: 'var(--text)' } }, `${e.status} `), e.message)))),
        h('div.row.sp', {}, h('div.lab', {}, 'API responses (secrets removed)'), h('button.btn.ghost.xs', { onclick: () => copyText(JSON.stringify(p.apiLog, null, 2)) }, icon('copy'), 'Copy')),
        p.apiLog.length ? h('pre.code', {}, p.apiLog.map((c) => `${c.method} ${c.path}${c.query?.fields ? `?fields=${c.query.fields}` : ''} → ${c.status ?? c.error}\n${c.request ? `  request: ${JSON.stringify(c.request)}\n` : ''}  response: ${c.response ?? ''}`).join('\n\n')) : h('p.sm.muted', {}, 'No API calls recorded yet.'))));
    layer.append(d);
  }

  function draw() {
    list.replaceChildren(!rows.length ? h('div.panel', {}, empty('history', 'Nothing here yet', filter === 'all' ? 'Published Reels, failures and schedules are recorded here and survive restarts.' : 'No posts match this filter.'))
      : h('div.panel', { style: { overflow: 'auto' } }, h('table.t', {}, h('thead', {}, h('tr', {}, ['Reel', 'Type', 'Result', 'Media ID', 'When', ''].map((x) => h('th', {}, x)))), h('tbody', {}, rows.map((p) => {
        const tr = h('tr', { style: { cursor: 'pointer' }, tabindex: 0, onclick: () => detail(p.id), onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) detail(p.id); } },
          h('td', {}, h('div.row', {}, thumbEl(p), h('div', { style: { minWidth: 0 } }, h('div.trunc', { style: { maxWidth: '320px' } }, p.caption || 'No caption'), p.requestedTrial ? h('div.sm.muted', {}, `${p.graduation === 'SS_PERFORMANCE' ? 'Auto' : 'Manual'} graduation · requested`) : null))),
          h('td', {}, kindBadge(p)), h('td', {}, statusBadge(p.status), p.error ? h('div.sm.neg.trunc', { style: { maxWidth: '240px' }, title: p.error.message }, p.error.message) : null),
          h('td.mono.sm.muted', {}, p.mediaId || '-'), h('td.muted', {}, tzFmt(p.publishedAt || p.scheduledAt || p.createdAt, tz)),
          h('td.r', {}, safeLink(p.permalink) ? h('a.btn.ghost.xs.icon', { href: safeLink(p.permalink), target: '_blank', rel: 'noopener', 'aria-label': 'Open on Instagram', onclick: (e) => e.stopPropagation() }, icon('ext')) : null));
        contextMenu(tr, () => [{ label: 'Details', icon: 'info', run: () => detail(p.id) }, safeLink(p.permalink) ? { label: 'Open on Instagram', icon: 'ext', run: () => window.open(safeLink(p.permalink), '_blank', 'noopener') } : null, { label: 'Duplicate as draft', icon: 'copy', run: async () => { await post(`/api/posts/${p.id}/duplicate`); toast('Duplicated to Drafts'); } }, p.status === 'failed' ? { label: 'Retry safely', icon: 'refresh', run: async () => { await post(`/api/posts/${p.id}/retry`); load(); } } : null].filter(Boolean));
        return tr;
      })))));
  }
  root.replaceChildren(h('div.row.wrap', { style: { marginBottom: '16px' } }, FILTERS.map(([k, l]) => h('button.btn' + (k === filter ? '' : '.ghost'), { 'aria-pressed': String(k === filter), onclick: (e) => { filter = k; [...e.currentTarget.parentNode.children].forEach((b) => { b.classList.toggle('ghost', b !== e.currentTarget); b.setAttribute('aria-pressed', String(b === e.currentTarget)); }); load(); } }, l))), list);
  ctx.actions(search);
  list.replaceChildren(loading());
  await load();
  ctx.poll(load, 6000);
}
