import { api, confirmDialog, contextMenu, dur, empty, fail, get, h, icon, kindBadge, loading, post, thumbEl, toast, tzFmt } from '../lib.js';

export default async function drafts(ctx) {
  const root = ctx.root;
  let rows = [], tz = 'Asia/Jakarta';
  async function load() { const r = await get('/api/posts?filter=draft'); rows = r.posts; tz = r.timezone; draw(); }
  const menuFor = (p) => [{ label: 'Open in Publisher', icon: 'upload', run: () => ctx.go(`#/publisher?post=${p.id}`) }, { label: 'Duplicate', icon: 'copy', run: async () => { await post(`/api/posts/${p.id}/duplicate`); toast('Duplicated'); load(); } }, '-', { label: 'Delete', icon: 'trash', danger: true, run: () => del(p) }];
  async function del(p) { if (await confirmDialog({ title: 'Delete this draft?', message: 'The draft is removed. The video stays in your library folder.', confirm: 'Delete', danger: true })) { try { await api('DELETE', `/api/posts/${p.id}`); toast('Deleted'); load(); ctx.refreshSummary(); } catch (e) { fail(e); } } }
  function draw() {
    ctx.actions(h('a.btn.primary', { href: '#/publisher' }, icon('plus'), 'New from video'));
    root.replaceChildren(!rows.length ? h('div.panel', {}, empty('file', 'No drafts', 'Drafts you save in the Publisher land here, ready to duplicate, edit or schedule.', h('a.btn', { href: '#/publisher' }, 'Open Publisher')))
      : h('div.panel', {}, h('table.t', {}, h('thead', {}, h('tr', {}, ['Reel', 'Type', 'Length', 'Created', ''].map((x) => h('th', {}, x)))), h('tbody', {}, rows.map((p) => {
        const tr = h('tr', { style: { cursor: 'pointer' }, onclick: () => ctx.go(`#/publisher?post=${p.id}`) }, h('td', {}, h('div.row', {}, thumbEl(p), h('div', { style: { minWidth: 0 } }, h('div.trunc', { style: { maxWidth: '420px' } }, p.caption || 'No caption yet'), h('div.sm.muted.trunc', {}, p.asset?.name || '')))), h('td', {}, kindBadge(p)), h('td.mono.muted', {}, p.asset ? dur(p.asset.probe?.duration) : '-'), h('td.muted', {}, tzFmt(p.createdAt, tz)),
          h('td.r', {}, h('button.btn.ghost.xs.icon', { 'aria-label': 'Delete draft', onclick: (e) => { e.stopPropagation(); del(p); } }, icon('trash'))));
        contextMenu(tr, () => menuFor(p)); return tr;
      })))));
  }
  root.replaceChildren(loading());
  await load();
}
