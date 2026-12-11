import { ago, empty, fail, get, h, icon, kindBadge, loading, num, post, thumbEl, toast, tzFmt } from '../lib.js';

const fmtMs = (ms) => (ms == null ? '-' : ms >= 60000 ? `${(ms / 60000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`);
const MS = new Set(['ig_reels_avg_watch_time', 'ig_reels_video_view_total_time']);

export default async function analytics(ctx) {
  const root = ctx.root;
  let data, busy = false, help = null;
  async function load() { data = await get('/api/analytics'); draw(); }
  async function refresh() {
    busy = true; draw();
    try { const r = await post('/api/analytics/refresh', {}); help = r.permissionDenied ? r.help : null; toast(r.refreshed ? `Asked Instagram about ${r.refreshed} Reels` : 'No published Reels yet'); await load(); } catch (e) { fail(e); }
    busy = false; draw();
  }
  function cell(r, m, max) {
    const v = r.insights[m.key];
    if (!v) return h('td.muted', {}, '-');
    if (v.error) return h('td.muted', { 'data-tip': v.error === 'permission' ? 'Missing instagram_manage_insights permission' : v.error }, 'n/a');
    return h('td', {}, h('div.mono', {}, MS.has(m.key) ? fmtMs(v.value) : num(v.value)), max ? h('div.bar', { style: { width: '72px', marginTop: '4px' } }, h('i', { style: { width: `${Math.max(2, Math.round((v.value / max) * 100))}%` } })) : null);
  }
  /** One line that says how fresh the numbers are, so "0" is never mistaken for "not fetched". */
  function freshness() {
    const n = data.reels.length, withData = data.reels.filter((r) => Object.values(r.insights).some((i) => i.value != null)).length;
    const refused = data.reels.filter((r) => Object.values(r.insights).length && !Object.values(r.insights).some((i) => i.value != null)).length;
    const when = data.lastRefreshAt ? `${tzFmt(data.lastRefreshAt, data.timezone, { dateStyle: 'medium', timeStyle: 'short' })} (${ago(data.lastRefreshAt)})` : 'never';
    return h('div.row.wrap.sm', { style: { gap: '16px' } }, h('span.t2', {}, h('b', { style: { fontWeight: 500, color: 'var(--text)' } }, 'Last updated '), when),
      h('span.muted', {}, `${withData} of ${n} Reels have numbers${refused ? ` · ${refused} refused by Instagram` : ''}`), h('span.muted', {}, 'Refresh asks for the 25 newest Reels, including ones posted outside Instazap'));
  }
  function draw() {
    ctx.actions(h('button.btn', { disabled: busy, onclick: refresh }, busy ? h('span.spin') : icon('refresh'), 'Refresh from Instagram'));
    const metrics = data.metrics;
    root.replaceChildren(h('div.stack', {},
      help ? h('div.callout.warn', {}, icon('alert'), h('div', {}, h('b', {}, `Instagram needs the ${help.needed} permission`), h('ol', {}, help.steps.map((s) => h('li', {}, s))))) : null,
      h('div.callout', {}, icon('info'), h('span.t2', {}, data.trialNote)),
      data.reels.length ? freshness() : null,
      !data.reels.length ? h('div.panel', {}, empty('chart', 'No published Reels to analyze', 'Once a Reel is published, refresh to pull its metrics from Instagram. Analytics never blocks publishing.'))
        : h('div.panel', { style: { overflow: 'auto' } }, h('table.t', {}, h('thead', {}, h('tr', {}, [h('th', {}, 'Reel'), ...metrics.map((m) => h('th', {}, m.label))])),
          h('tbody', {}, data.reels.map((r) => h('tr', {}, h('td', {}, h('div.row', {}, thumbEl(r), h('div', { style: { minWidth: 0 } }, h('div.trunc', { style: { maxWidth: '240px' } }, r.caption || 'No caption'), h('div.row.sm', { style: { gap: '8px' } }, kindBadge(r), h('span.muted', {}, tzFmt(r.publishedAt, data.timezone, { dateStyle: 'medium' }))), h('div.sm.muted', {}, r.fetchedAt ? `Updated ${ago(r.fetchedAt)}` : 'Not fetched yet')))), ...metrics.map((m) => cell(r, m, Math.max(...data.reels.map((x) => x.insights[m.key]?.value || 0))))))))),
      h('p.sm.muted', {}, 'Meta can delay metrics by up to 48 hours. A dash means not fetched yet; n/a means Meta refused that metric for this Reel. Nothing is estimated or filled in.')));
  }
  root.replaceChildren(loading());
  await load();
}
