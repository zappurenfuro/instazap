import { ago, contextMenu, copyText, empty, fail, get, h, icon, kindBadge, loading, post, statusBadge, thumbEl, toast, tzFmt } from '../lib.js';

const safeLink = (u) => (/^https:\/\/(www\.)?instagram\.com\//.test(u || '') ? u : null); // only ever link to Instagram
const resultBadge = (p) => (p.removedOnInstagram ? h('span.badge', { 'data-tip': 'Instagram no longer returns this post. It was deleted there; the record stays here.' }, 'Deleted on Instagram') : statusBadge(p.status));
const FILTERS = [['all', 'All Reels'], ['trial', 'Trial Reels'], ['reel', 'Regular Reels'], ['scheduled', 'Scheduled'], ['published', 'Published'], ['failed', 'Failed'], ['draft', 'Drafts'], ['instagram', 'On Instagram']];

export default async function history(ctx) {
  const root = ctx.root;
  let filter = 'all', q = '', rows = [], tz = 'Asia/Jakarta', syncedAt = 0, syncing = false;
  const list = h('div'), search = h('input.input', { placeholder: 'Search captions', 'aria-label': 'Search captions', style: { width: '240px' }, oninput: (e) => { q = e.target.value; clearTimeout(search.t); search.t = setTimeout(load, 250); } });
  const syncNote = h('span.sm.muted');
  const syncBtn = h('button.btn', { onclick: sync }, icon('refresh'), 'Sync from Instagram');
  async function load() { const r = await get(`/api/posts?filter=${filter}${q ? `&q=${encodeURIComponent(q)}` : ''}`); rows = r.posts; tz = r.timezone; syncedAt = r.syncedAt; draw(); }
  async function sync() {
    syncing = true; draw();
    try { const r = await post('/api/instagram/sync'); toast(r.busy ? 'A sync is already running' : `Instagram has ${r.total} posts that were not made here${r.gone ? `; ${r.gone} made here ${r.gone === 1 ? 'was' : 'were'} deleted on Instagram` : ''}`); await load(); } catch (e) { fail(e); }
    syncing = false; draw();
  }

  async function detail(id) {
    const { post: p } = id.startsWith('ig:') ? { post: { ...rows.find((r) => r.id === id), events: [], apiLog: [] } } : await get(`/api/posts/${id}`);
    const imported = p.source === 'instagram';
    const layer = document.getElementById('layer');
    const close = () => d.remove();
    const d = h('div.scrim', { style: { placeItems: 'stretch end', padding: 0 }, onmousedown: (e) => e.target === d && close() }, h('div.drawer', {},
      h('div.ph', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 16px', borderBottom: '1px solid var(--line)', minHeight: '56px' } }, h('div.row', {}, resultBadge(p), kindBadge(p)), h('button.btn.ghost.icon', { 'aria-label': 'Close', onclick: close }, icon('x'))),
      h('div.pb.stack', { style: { padding: '16px' } },
        h('div.row', {}, thumbEl(p, '.lg'), h('div.grow', {}, h('div.t2', { style: { whiteSpace: 'pre-wrap' } }, p.caption || 'No caption'))),
        h('dl', { style: { display: 'grid', gridTemplateColumns: '140px 1fr', gap: '8px', margin: 0 } }, ...[
          imported ? ['Type', `${p.typeLabel} posted on Instagram, not made with Instazap`] : ['Requested', p.requestedTrial ? `Trial Reel · ${p.graduation === 'SS_PERFORMANCE' ? 'automatic graduation' : 'manual graduation'}` : 'Regular Reel'],
          imported ? null : ['Verified', p.requestedTrial ? 'Cannot be verified: Meta provides no field for trial status. Check the Trial reels tab in the Instagram app.' : 'n/a'],
          ['Media ID', p.mediaId || '-'], ['Container', p.containerId || '-'], ['Published', p.publishedAt ? tzFmt(p.publishedAt, tz, { dateStyle: 'medium', timeStyle: 'medium' }) : '-'], ['Scheduled', p.scheduledAt ? tzFmt(p.scheduledAt, tz, { dateStyle: 'medium', timeStyle: 'short' }) : '-'],
        ].filter(Boolean).flatMap(([k, v]) => [h('dt.muted', {}, k), h('dd.mono.sm', { style: { margin: 0, wordBreak: 'break-all' } }, v)])),
        p.error ? h('div.callout.bad', {}, icon('alert'), p.error.message) : null,
        p.removedOnInstagram ? h('div.callout', {}, icon('info'), h('div', {}, 'This Reel was deleted on Instagram. Instazap keeps its record; it is left out of Analytics and experiment numbers.')) : null,
        h('div.row.wrap', {}, safeLink(p.permalink) && !p.removedOnInstagram ? h('a.btn', { href: safeLink(p.permalink), target: '_blank', rel: 'noopener' }, icon('ext'), 'Open on Instagram') : null,
          p.status === 'failed' ? h('button.btn', { onclick: async () => { try { await post(`/api/posts/${p.id}/retry`); toast('Retrying safely: Instagram is checked before anything is re-sent'); close(); load(); } catch (e) { fail(e); } } }, icon('refresh'), 'Retry safely') : null,
          imported ? null : h('button.btn', { onclick: async () => { await post(`/api/posts/${p.id}/duplicate`); toast('Duplicated to Drafts'); } }, icon('copy'), 'Duplicate as draft')),
        imported ? null : h('div.lab', {}, 'Timeline'), imported ? null : h('ul.tl', {}, p.events.map((e) => h('li', {}, h('span.timecode', {}, tzFmt(e.ts, tz, { timeStyle: 'medium' })), h('span.t2', {}, h('b', { style: { fontWeight: 500, color: 'var(--text)' } }, `${e.status} `), e.message)))),
        imported ? null : h('div.row.sp', {}, h('div.lab', {}, 'API responses (secrets removed)'), h('button.btn.ghost.xs', { onclick: () => copyText(JSON.stringify(p.apiLog, null, 2)) }, icon('copy'), 'Copy')),
        imported ? null : p.apiLog.length ? h('pre.code', {}, p.apiLog.map((c) => `${c.method} ${c.path}${c.query?.fields ? `?fields=${c.query.fields}` : ''} → ${c.status ?? c.error}\n${c.request ? `  request: ${JSON.stringify(c.request)}\n` : ''}  response: ${c.response ?? ''}`).join('\n\n')) : h('p.sm.muted', {}, 'No API calls recorded yet.'))));
    layer.append(d);
  }

  function draw() {
    syncBtn.disabled = syncing; syncBtn.replaceChildren(syncing ? h('span.spin') : icon('refresh'), 'Sync from Instagram');
    syncNote.textContent = syncedAt ? `Instagram synced ${ago(syncedAt)}` : 'Not synced yet';
    list.replaceChildren(!rows.length ? h('div.panel', {}, empty('history', 'Nothing here yet', filter === 'all' ? 'Published Reels, failures and schedules are recorded here and survive restarts. Posts that already exist on your Instagram account appear after the first sync.' : 'No posts match this filter.'))
      : h('div.panel', { style: { overflow: 'auto' } }, h('table.t', {}, h('thead', {}, h('tr', {}, ['Reel', 'Type', 'Result', 'Media ID', 'When', ''].map((x) => h('th', {}, x)))), h('tbody', {}, rows.map((p) => {
        const tr = h('tr', { style: { cursor: 'pointer' }, tabindex: 0, onclick: () => detail(p.id), onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) detail(p.id); } },
          h('td', {}, h('div.row', {}, thumbEl(p), h('div', { style: { minWidth: 0 } }, h('div.trunc', { style: { maxWidth: '320px' } }, p.caption || 'No caption'), p.requestedTrial ? h('div.sm.muted', {}, `${p.graduation === 'SS_PERFORMANCE' ? 'Auto' : 'Manual'} graduation · requested`) : p.source === 'instagram' ? h('div.sm.muted', {}, 'Posted outside Instazap') : null))),
          h('td', {}, kindBadge(p)), h('td', {}, resultBadge(p), p.error ? h('div.sm.neg.trunc', { style: { maxWidth: '240px' }, title: p.error.message }, p.error.message) : null),
          h('td.mono.sm.muted', {}, p.mediaId || '-'), h('td.muted', {}, tzFmt(p.publishedAt || p.scheduledAt || p.createdAt, tz)),
          h('td.r', {}, safeLink(p.permalink) && !p.removedOnInstagram ? h('a.btn.ghost.xs.icon', { href: safeLink(p.permalink), target: '_blank', rel: 'noopener', 'aria-label': 'Open on Instagram', onclick: (e) => e.stopPropagation() }, icon('ext')) : null));
        contextMenu(tr, () => [{ label: 'Details', icon: 'info', run: () => detail(p.id) }, safeLink(p.permalink) ? { label: 'Open on Instagram', icon: 'ext', run: () => window.open(safeLink(p.permalink), '_blank', 'noopener') } : null, p.source === 'instagram' ? null : { label: 'Duplicate as draft', icon: 'copy', run: async () => { await post(`/api/posts/${p.id}/duplicate`); toast('Duplicated to Drafts'); } }, p.status === 'failed' ? { label: 'Retry safely', icon: 'refresh', run: async () => { await post(`/api/posts/${p.id}/retry`); load(); } } : null].filter(Boolean));
        return tr;
      })))));
  }
  root.replaceChildren(h('div.row.wrap', { style: { marginBottom: '16px' } }, FILTERS.map(([k, l]) => h('button.btn' + (k === filter ? '' : '.ghost'), { 'aria-pressed': String(k === filter), onclick: (e) => { filter = k; [...e.currentTarget.parentNode.children].forEach((b) => { b.classList.toggle('ghost', b !== e.currentTarget); b.setAttribute('aria-pressed', String(b === e.currentTarget)); }); load(); } }, l))), list);
  ctx.actions(syncNote, syncBtn, search);
  list.replaceChildren(loading());
  await load();
  ctx.poll(load, 6000);
}
