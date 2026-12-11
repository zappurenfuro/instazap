import { ago, empty, fail, get, h, icon, kindBadge, loading, modal, num, post, thumbEl, toast, tzFmt } from '../lib.js';

const fmtMs = (ms) => (ms == null ? '-' : ms >= 60000 ? `${(ms / 60000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`);
const MS = new Set(['ig_reels_avg_watch_time', 'ig_reels_video_view_total_time']);
const safeLink = (u) => (/^https:\/\/(www\.)?instagram\.com\//.test(u || '') ? u : null); // only ever link to Instagram

export default async function analytics(ctx) {
  const root = ctx.root;
  let data, wasRunning = false, open = null, tick = 0, sort = { key: 'date', dir: 'desc' };
  async function load() {
    data = await get('/api/analytics');
    if (wasRunning && !data.refresh.running) {
      const r = data.refresh;
      toast(r.error || (r.permissionDenied ? 'Instagram refused the numbers. See the steps above.' : `Updated ${r.done} Reels`), r.error || r.permissionDenied ? 'err' : 'ok');
    }
    wasRunning = data.refresh.running;
    draw();
  }
  async function refresh() {
    try { await post('/api/analytics/refresh', {}); await load(); } catch (e) { fail(e); }
  }
  const fmt = (m, v) => (MS.has(m.key) ? fmtMs(v) : num(v));

  // ----- sorting: click a column heading; Reels without a number for that column always sink to the bottom -----
  const val = (r, k) => (k === 'date' ? r.publishedAt : r.insights[k]?.value ?? null);
  const sorted = () => [...data.reels].sort((a, b) => {
    const x = val(a, sort.key), y = val(b, sort.key);
    if (x == null || y == null) return (x == null) - (y == null);
    return sort.dir === 'asc' ? x - y : y - x;
  });
  const setSort = (k) => { sort = sort.key === k ? { key: k, dir: sort.dir === 'desc' ? 'asc' : 'desc' } : { key: k, dir: 'desc' }; draw(); };
  const th = (k, label) => h('th', { 'aria-sort': sort.key === k ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none' },
    h('button.th-sort' + (sort.key === k ? '.on' : ''), { type: 'button', onclick: () => setSort(k) }, label, sort.key === k ? h('span.arrow' + (sort.dir === 'asc' ? '.asc' : ''), {}, icon('down')) : null));

  // ----- CSV of what is on screen, in the current order -----
  const csvCell = (v) => {
    let s = v == null ? '' : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // a caption such as =HYPERLINK(...) must not run as a spreadsheet formula
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  function exportCsv() {
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    const cols = [['Published (UTC)', (r) => iso(r.publishedAt)], ['Type', (r) => (r.kind === 'trial' ? 'Trial Reel' : 'Reel')], ['Caption', (r) => r.caption], ['Link', (r) => r.permalink], ['Media ID', (r) => r.mediaId],
      ...data.metrics.map((m) => [MS.has(m.key) ? `${m.label} (s)` : m.label, (r) => { const v = r.insights[m.key]?.value; return v == null ? null : MS.has(m.key) ? +(v / 1000).toFixed(2) : v; }]),
      ['Numbers fetched (UTC)', (r) => iso(r.fetchedAt)]];
    const text = [cols.map((c) => csvCell(c[0])), ...sorted().map((r) => cols.map((c) => csvCell(c[1](r))))].map((l) => l.join(',')).join('\r\n');
    const a = h('a', { href: URL.createObjectURL(new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' })), download: `instazap-analytics-${new Date().toISOString().slice(0, 10)}.csv` });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function cell(r, m, max) {
    const v = r.insights[m.key];
    if (!v) return h('td.muted', {}, '-');
    if (v.error) return h('td.muted', { 'data-tip': v.error === 'permission' ? 'Missing instagram_manage_insights permission' : v.error }, 'n/a');
    return h('td', {}, h('div.mono', {}, fmt(m, v.value)), max ? h('div.bar', { style: { width: '72px', marginTop: '4px' } }, h('i', { style: { width: `${Math.max(2, Math.round((v.value / max) * 100))}%` } })) : null);
  }

  // ----- one Reel in detail -----
  function detailBody(r) {
    const busy = open.busy;
    return h('div.stack', {},
      h('div.row', {}, thumbEl(r, '.lg'), h('div.grow', {}, h('div.row.wrap', { style: { gap: '8px' } }, kindBadge(r), h('span.sm.muted', {}, tzFmt(r.publishedAt, data.timezone, { dateStyle: 'medium', timeStyle: 'short' }))),
        h('p.t2', { style: { marginTop: '8px', whiteSpace: 'pre-wrap' } }, (r.caption || 'No caption').slice(0, 280)))),
      h('div.grid3', {}, data.metrics.map((m) => {
        const v = r.insights[m.key];
        return h('div.panel', { style: { padding: '12px' } }, h('div.sm.muted', {}, m.label),
          !v ? h('div.mono.muted', { style: { fontSize: '20px', lineHeight: '28px' } }, '-')
            : v.error ? h('div.muted', { style: { lineHeight: '28px' }, 'data-tip': v.error === 'permission' ? 'Missing instagram_manage_insights permission' : v.error }, 'n/a')
              : h('div.mono', { style: { fontSize: '20px', lineHeight: '28px' } }, fmt(m, v.value)));
      })),
      h('div.sm.muted', {}, r.fetchedAt ? `Updated ${tzFmt(r.fetchedAt, data.timezone)} (${ago(r.fetchedAt)}). A dash means not fetched yet; n/a means Instagram refused that number.` : 'Not fetched yet. Instagram can take up to 48 hours to report numbers for a new Reel.'),
      h('div.row.wrap', {}, h('button.btn', { disabled: busy, onclick: refreshOne }, busy ? h('span.spin') : icon('refresh'), 'Refresh this Reel'),
        safeLink(r.permalink) ? h('a.btn', { href: safeLink(r.permalink), target: '_blank', rel: 'noopener' }, icon('ext'), 'Open on Instagram') : null));
  }
  function showDetail(r) {
    open = { id: r.mediaId, busy: false, box: h('div') };
    const m = modal({ title: 'Reel analytics', wide: true, body: open.box, actions: [{ label: 'Close', cls: 'primary' }], onClose: () => { open = null; } });
    open.close = m.close; paintDetail();
  }
  function paintDetail() {
    if (!open) return;
    const r = data.reels.find((x) => x.mediaId === open.id);
    if (!r) { open.close(); return; }
    open.box.replaceChildren(detailBody(r));
  }
  async function refreshOne() {
    const id = open.id; open.busy = true; paintDetail();
    try {
      const res = await post('/api/analytics/refresh', { mediaId: id });
      if (res.permissionDenied) toast('Instagram refused the numbers: the token lacks instagram_manage_insights.', 'err');
      data = await get('/api/analytics');
    } catch (e) { fail(e); }
    if (open?.id === id) { open.busy = false; paintDetail(); }
    draw();
  }

  /** One line that says how fresh the numbers are, so "0" is never mistaken for "not fetched". */
  function freshness() {
    const n = data.reels.length, withData = data.reels.filter((r) => Object.values(r.insights).some((i) => i.value != null)).length;
    const refused = data.reels.filter((r) => Object.values(r.insights).length && !Object.values(r.insights).some((i) => i.value != null)).length;
    const when = data.lastRefreshAt ? `${tzFmt(data.lastRefreshAt, data.timezone, { dateStyle: 'medium', timeStyle: 'short' })} (${ago(data.lastRefreshAt)})` : 'never';
    return h('div.row.wrap.sm', { style: { gap: '16px' } }, h('span.t2', {}, h('b', { style: { fontWeight: 500, color: 'var(--text)' } }, 'Last updated '), when),
      h('span.muted', {}, `${withData} of ${n} Reels have numbers${refused ? ` · ${refused} refused by Instagram` : ''}`),
      h('span.muted', {}, data.limit ? `Refresh covers the newest ${data.limit} Reels (change in Settings)` : 'Refresh covers every Reel, including ones posted outside Instazap'));
  }
  function draw() {
    const rf = data.refresh;
    ctx.actions(h('button.btn', { disabled: !data.reels.length, onclick: exportCsv }, icon('download'), 'Export CSV'), h('button.btn', { disabled: rf.running, onclick: refresh }, rf.running ? h('span.spin') : icon('refresh'), rf.running ? `Refreshing ${rf.done} of ${rf.total}` : 'Refresh from Instagram'));
    const metrics = data.metrics;
    const kept = root.querySelector('.tpanel'), keep = kept && [kept.scrollLeft, kept.scrollTop]; // a redraw per finished Reel must not throw the table back to the top-left
    root.replaceChildren(h('div.stack', {},
      data.help ? h('div.callout.warn', {}, icon('alert'), h('div', {}, h('b', {}, `Instagram needs the ${data.help.needed} permission`), h('ol', {}, data.help.steps.map((s) => h('li', {}, s))))) : null,
      rf.error ? h('div.callout.bad', {}, icon('alert'), rf.error) : null,
      h('div.callout', {}, icon('info'), h('span.t2', {}, data.trialNote)),
      rf.running ? h('div.stack-sm', {}, h('div.sm.t2', {}, `Asking Instagram about each Reel, one at a time. This keeps going if you open another page.`), h('div.bar', {}, h('i', { style: { width: `${rf.total ? Math.round((rf.done / rf.total) * 100) : 0}%` } }))) : null,
      data.reels.length ? freshness() : null,
      !data.reels.length ? h('div.panel', {}, empty('chart', 'No published Reels to analyze', 'Once a Reel is published, refresh to pull its metrics from Instagram. Analytics never blocks publishing.'))
        : h('div.panel.tpanel', { style: { overflow: 'auto' } }, h('table.t', {}, h('thead', {}, h('tr', {}, [th('date', 'Reel'), ...metrics.map((m) => th(m.key, m.label))])),
          h('tbody', {}, sorted().map((r) => h('tr', { style: { cursor: 'pointer' }, tabindex: 0, 'aria-label': `Open analytics for ${(r.caption || 'Reel').slice(0, 40)}`, onclick: () => showDetail(r), onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) showDetail(r); } },
            h('td', {}, h('div.row', {}, thumbEl(r), h('div', { style: { minWidth: 0 } }, h('div.trunc', { style: { maxWidth: '240px' } }, r.caption || 'No caption'), h('div.row.sm', { style: { gap: '8px' } }, kindBadge(r), h('span.muted', {}, tzFmt(r.publishedAt, data.timezone, { dateStyle: 'medium' }))), h('div.sm.muted', {}, r.fetchedAt ? `Updated ${ago(r.fetchedAt)}` : 'Not fetched yet')))),
            ...metrics.map((m) => cell(r, m, Math.max(...data.reels.map((x) => x.insights[m.key]?.value || 0))))))))),
      h('p.sm.muted', {}, 'Meta can delay metrics by up to 48 hours. A dash means not fetched yet; n/a means Meta refused that metric for this Reel. Nothing is estimated or filled in. Click a Reel for its full numbers.')));
    const now = root.querySelector('.tpanel');
    if (keep && now) [now.scrollLeft, now.scrollTop] = keep;
    paintDetail();
  }
  root.replaceChildren(loading());
  await load();
  // Quick while a refresh runs (each finished Reel appears), slow otherwise. The refresh itself lives on the server.
  ctx.poll(() => { tick++; if (data.refresh.running || tick % 8 === 0) load().catch(() => {}); }, 1500);
  ctx.onCleanup(() => open?.close?.());
}
