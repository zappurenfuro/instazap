import { ago, empty, fail, get, h, icon, kindBadge, loading, modal, num, post, thumbEl, toast, tzFmt } from '../lib.js';

const fmtMs = (ms) => (ms == null ? '-' : ms >= 3600000 ? `${new Intl.NumberFormat('en-US', { minimumFractionDigits: ms >= 36e7 ? 0 : 1, maximumFractionDigits: ms >= 36e7 ? 0 : 1 }).format(ms / 3600000)} h` : ms >= 60000 ? `${(ms / 60000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`);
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
  // shortcut: Meta does not say whether the skip rate arrives as 0-1 or 0-100; a value of 1 or less is read as a fraction. Check against a Reel's own numbers in the Instagram app.
  const skipPct = (v) => (v <= 1 ? v * 100 : v);
  const fmt = (m, v) => (MS.has(m.key) ? fmtMs(v) : m.key === 'reels_skip_rate' ? `${skipPct(v).toFixed(1)}%` : num(v));
  /** Up, down or unchanged against the reading before the last refresh. Green is better, red is worse; for the skip rate lower is better. */
  function trend(m, v) {
    if (!v || v.error || v.value == null || !v.prev) return null;
    const lowerIsBetter = m.key === 'reels_skip_rate', d = v.value - v.prev.value;
    // a change too small to show at this precision (under 0.05 s or 0.05 pt) is no change, not an arrow saying "0.0"
    const tiny = MS.has(m.key) ? 50 : m.key === 'reels_skip_rate' ? (v.value <= 1 ? 0.0005 : 0.05) : 1e-9;
    const dir = Math.abs(d) < tiny ? 'same' : d > 0 ? 'up' : 'down';
    const good = dir === 'same' ? 'same' : (dir === 'up') !== lowerIsBetter ? 'good' : 'bad';
    const amount = MS.has(m.key) ? fmtMs(Math.abs(d)) : m.key === 'reels_skip_rate' ? `${Math.abs(skipPct(v.value) - skipPct(v.prev.value)).toFixed(1)} pt` : num(Math.abs(d));
    const word = dir === 'same' ? 'Unchanged' : `${dir === 'up' ? 'Up' : 'Down'} ${amount}`;
    return h(`span.trend.${good}`, { 'data-tip': `${word} since ${tzFmt(v.prev.at, data.timezone, { dateStyle: 'medium', timeStyle: 'short' })} (was ${fmt(m, v.prev.value)})`, 'aria-label': `${m.label}: ${word}` },
      icon(dir === 'up' ? 'arrowUp' : dir === 'down' ? 'arrowDown' : 'equal'), dir === 'same' ? null : h('span.mono', {}, amount));
  }
  const signed = (n) => (n == null ? 'not yet known' : `${n > 0 ? '+' : ''}${num(n)}`);

  // ----- sorting: click a column heading; Reels without a number for that column always sink to the bottom -----
  const val = (r, k) => (k === 'date' ? r.publishedAt : r.insights[k]?.value ?? null);
  const sorted = () => [...data.reels].sort((a, b) => {
    const x = val(a, sort.key), y = val(b, sort.key);
    if (x == null || y == null) return (x == null) - (y == null);
    return sort.dir === 'asc' ? x - y : y - x;
  });
  const setSort = (k) => { sort = sort.key === k ? { key: k, dir: sort.dir === 'desc' ? 'asc' : 'desc' } : { key: k, dir: 'desc' }; draw(); };
  const th = (k, label) => h(k === 'date' ? 'th' : 'th.r', { 'aria-sort': sort.key === k ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none' },
    h('button.th-sort' + (sort.key === k ? '.on' : ''), { type: 'button', onclick: () => setSort(k) }, label, sort.key === k ? h('span.arrow' + (sort.dir === 'asc' ? '.asc' : ''), {}, icon('down')) : null));

  // ----- CSV of what is on screen, in the current order -----
  const csvCell = (v) => {
    let s = v == null ? '' : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // a caption such as =HYPERLINK(...) must not run as a spreadsheet formula
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  /** Calendar parts of a moment in the app time zone, so "Tuesday, 18:00" means the user's Tuesday. */
  const local = (ms) => {
    if (!ms) return {};
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: data.timezone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(ms).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, day: p.weekday, hour: +p.hour };
  };
  const pct = (a, b) => (a == null || !b ? null : +((a / b) * 100).toFixed(2));
  function exportCsv() {
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    const v = (r, k) => r.insights[k]?.value ?? null;
    const rank = new Map(); // 1 = most views; Reels without a views number are left unranked
    [...data.reels].filter((r) => v(r, 'views') != null).sort((a, b) => v(b, 'views') - v(a, 'views')).forEach((r, i, all) => rank.set(r.mediaId, i && v(r, 'views') === v(all[i - 1], 'views') ? rank.get(all[i - 1].mediaId) : i + 1));
    const len = (r) => r.asset?.probe?.duration || null; // known only for Reels made in Instazap
    const hashtags = (r) => [...new Set((r.caption || '').match(/#[\p{L}\p{N}_]+/gu) || [])].join(' ');
    const cols = [
      ['Published (UTC)', (r) => iso(r.publishedAt)], ['Published date (local)', (r) => local(r.publishedAt).date], ['Weekday (local)', (r) => local(r.publishedAt).day], ['Hour (local 0-23)', (r) => local(r.publishedAt).hour],
      ['Type', (r) => (r.kind === 'trial' ? 'Trial Reel' : 'Reel')], ['Posted from', (r) => (r.source === 'instagram' ? 'Outside Instazap' : 'Instazap')], ['Trial graduation', (r) => (r.kind === 'trial' ? r.graduation : null)],
      ['Scheduled for (UTC)', (r) => iso(r.scheduledAt)], ['Caption', (r) => r.caption], ['Hashtags', hashtags], ['Link', (r) => r.permalink], ['Media ID', (r) => r.mediaId],
      ['Video length (s)', (r) => (len(r) ? +len(r).toFixed(1) : null)], ['Resolution', (r) => (r.asset?.probe?.video ? `${r.asset.probe.video.width}x${r.asset.probe.video.height}` : null)], ['File size (MB)', (r) => (r.asset?.size ? +(r.asset.size / 1e6).toFixed(1) : null)],
      ...data.metrics.map((m) => [MS.has(m.key) ? `${m.label} (s)` : m.key === 'reels_skip_rate' ? 'Skip rate %' : m.label, (r) => { const x = v(r, m.key); return x == null ? null : MS.has(m.key) ? +(x / 1000).toFixed(2) : m.key === 'reels_skip_rate' ? +skipPct(x).toFixed(1) : x; }]),
      ['Views rank', (r) => rank.get(r.mediaId)], ['Engagement rate % (interactions / reach)', (r) => pct(v(r, 'total_interactions'), v(r, 'reach'))], ['Likes per 100 views', (r) => pct(v(r, 'likes'), v(r, 'views'))],
      ['Shares per 100 reach', (r) => pct(v(r, 'shares'), v(r, 'reach'))], ['Saves per 100 reach', (r) => pct(v(r, 'saved'), v(r, 'reach'))],
      ['Avg watch % of length', (r) => pct(v(r, 'ig_reels_avg_watch_time'), len(r) && len(r) * 1000)],
      ['Followers when posted', (r) => r.followers?.before], ['Followers gained in 24 h (whole account)', (r) => r.followers?.gain24h], ['Followers gained in 7 d (whole account)', (r) => r.followers?.gain7d],
      ['Auto-reply keywords', (r) => r.campaign?.keywords.join(' ')], ['Comments matched', (r) => r.campaign?.comments], ['Public replies sent', (r) => r.campaign?.replies], ['DMs sent', (r) => r.campaign?.dms], ['Auto-reply failures', (r) => r.campaign?.failed],
      ['Numbers fetched (UTC)', (r) => iso(r.fetchedAt)]];
    const text = [cols.map((c) => csvCell(c[0])), ...sorted().map((r) => cols.map((c) => csvCell(c[1](r))))].map((l) => l.join(',')).join('\r\n');
    const a = h('a', { href: URL.createObjectURL(new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' })), download: `instazap-analytics-${new Date().toISOString().slice(0, 10)}.csv` });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  /** A table cell: the number, and under it the change (only when there is one). The bar is drawn for one column at a time, to compare Reels. */
  function cell(r, m, max) {
    const v = r.insights[m.key];
    if (!v) return h('td.r.muted', {}, '-');
    if (v.error) return h('td.r.muted', { 'data-tip': v.error === 'permission' ? 'Missing instagram_manage_insights permission' : v.error }, 'n/a');
    const t = trend(m, v);
    // the change line is kept even when empty, so numbers line up across the row
    return h('td.r', {}, h('div.mono', {}, fmt(m, v.value)), h('div.delta', {}, t && !t.classList.contains('same') ? t : null),
      max ? h('div.bar', {}, h('i', { style: { width: `${Math.max(2, Math.round((v.value / max) * 100))}%` } })) : null);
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
              : h('div.row', { style: { gap: '8px', alignItems: 'baseline' } }, h('div.mono', { style: { fontSize: '20px', lineHeight: '28px' } }, fmt(m, v.value)), trend(m, v)));
      })),
      r.followers ? h('div.panel', { style: { padding: '12px' } }, h('div.sm.muted', {}, 'Account followers around this Reel'),
        h('div.row.wrap', { style: { gap: '24px', marginTop: '4px' } }, [['When posted', num(r.followers.before)], ['After 24 hours', signed(r.followers.gain24h)], ['After 7 days', signed(r.followers.gain7d)]].map(([k, x]) => h('div', {}, h('div.sm.muted', {}, k), h('div.mono', { style: { fontSize: '16px', lineHeight: '24px' } }, x)))),
        h('div.sm.muted', { style: { marginTop: '4px' } }, 'The change for the whole account, not only from this Reel. Other posts and the Instagram feed move it too.')) : null,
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
      data.followerNow ? h('span.muted', { 'data-tip': `Counted ${data.followerNow.readings} times since ${tzFmt(data.followerNow.since, data.timezone, { dateStyle: 'medium' })}` }, `${num(data.followerNow.count)} followers (${ago(data.followerNow.at)})`) : null,
      h('span.muted', {}, data.limit ? `Refresh covers the newest ${data.limit} Reels (change in Settings)` : 'Refresh covers every Reel, including ones posted outside Instazap'));
  }
  function draw() {
    const rf = data.refresh;
    ctx.actions(h('button.btn', { disabled: !data.reels.length, onclick: exportCsv }, icon('download'), 'Export CSV'), h('button.btn', { disabled: rf.running, onclick: refresh }, rf.running ? h('span.spin') : icon('refresh'), rf.running ? `Refreshing ${rf.done} of ${rf.total}` : 'Refresh from Instagram'));
    const metrics = data.metrics;
    const compared = sort.key === 'date' ? 'views' : sort.key; // the column that gets the bars
    const short = { total_interactions: 'Interact.', ig_reels_avg_watch_time: 'Avg watch', ig_reels_video_view_total_time: 'Total watch' };
    const kept = root.querySelector('.tpanel'), keep = kept && [kept.scrollLeft, kept.scrollTop]; // a redraw per finished Reel must not throw the table back to the top-left
    root.replaceChildren(h('div.stack', {},
      data.help ? h('div.callout.warn', {}, icon('alert'), h('div', {}, h('b', {}, `Instagram needs the ${data.help.needed} permission`), h('ol', {}, data.help.steps.map((s) => h('li', {}, s))))) : null,
      rf.error ? h('div.callout.bad', {}, icon('alert'), rf.error) : null,
      rf.running ? h('div.stack-sm', {}, h('div.sm.t2', {}, `Asking Instagram about each Reel, one at a time. This keeps going if you open another page.`), h('div.bar', {}, h('i', { style: { width: `${rf.total ? Math.round((rf.done / rf.total) * 100) : 0}%` } }))) : null,
      data.reels.length ? freshness() : null,
      !data.reels.length ? h('div.panel', {}, empty('chart', 'No published Reels to analyze', 'Once a Reel is published, refresh to pull its metrics from Instagram. Analytics never blocks publishing.'))
        : h('div.panel.tpanel', { style: { overflow: 'auto' } }, h('table.t.reels', {}, h('thead', {}, h('tr', {}, [th('date', 'Reel'), ...metrics.map((m) => th(m.key, short[m.key] || m.label))])),
          h('tbody', {}, sorted().map((r) => h('tr', { style: { cursor: 'pointer' }, tabindex: 0, 'aria-label': `Open analytics for ${(r.caption || 'Reel').slice(0, 40)}`, onclick: () => showDetail(r), onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) showDetail(r); } },
            h('td', {}, h('div.row', {}, thumbEl(r), h('div', { style: { minWidth: 0 } }, h('div.trunc', { style: { maxWidth: '240px' } }, r.caption || 'No caption'), h('div.row.sm', { style: { gap: '8px' } }, kindBadge(r), h('span.muted', {}, tzFmt(r.publishedAt, data.timezone, { dateStyle: 'medium' }))), // said only when this Reel is older than the last refresh; the line above the table gives that time
              !r.fetchedAt ? h('div.sm.muted', {}, 'Not fetched yet') : data.lastRefreshAt - r.fetchedAt > 600e3 ? h('div.sm.muted', {}, `Updated ${ago(r.fetchedAt)}`) : null))),
            ...metrics.map((m) => cell(r, m, m.key === compared ? Math.max(...data.reels.map((x) => x.insights[m.key]?.value || 0)) : 0))))))),
      h('p.sm.muted', {}, 'Meta can delay metrics by up to 48 hours. A dash means not fetched yet; n/a means Meta refused that metric for this Reel. Nothing is estimated or filled in. An arrow under a number compares it with the reading before the last refresh: green is better, red is worse (for skip rate, lower is better); no arrow means unchanged, or nothing earlier to compare with. Bars compare Reels in the column you sort by, views at first. Skip rate is the share of views that left in the first 3 seconds (Meta calls it estimated). Click a Reel for its full numbers.'), h('p.sm.muted', {}, data.trialNote)));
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
