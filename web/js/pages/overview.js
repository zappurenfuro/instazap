import { empty, get, h, icon, kindBadge, preflightList, statusBadge, thumbEl, tzFmt } from '../lib.js';

export default async function overview(ctx) {
  const root = ctx.root;
  async function draw() {
    const [o, pre] = await Promise.all([get('/api/overview'), get('/api/preflight').catch(() => null)]);
    const c = o.counts;
    const tz = o.timezone;
    const q = o.quota?.general;
    const checks = [
      ['Instagram account', o.connection.connected ? `@${o.connection.username}` : 'Not connected', o.connection.connected, '#/settings'],
      ['Public tunnel', o.tunnel.status === 'running' ? o.tunnel.provider : o.tunnel.status === 'error' ? `Error: ${o.tunnel.error}` : 'Starts automatically when publishing', o.tunnel.status === 'running' ? true : o.tunnel.status === 'error' ? false : null, '#/settings'],
      ['FFmpeg', o.tools.ffmpeg && o.tools.ffprobe ? 'Installed' : 'Missing, needed for upload checks', o.tools.ffmpeg && o.tools.ffprobe, '#/settings'],
      ['First live publish', o.liveConfirmed ? 'Confirmed' : 'Not confirmed yet. You will be asked once.', o.liveConfirmed ? true : null, null],
      ['Trial Reel check', o.trialVerify?.ok ? `Meta accepted a trial request ${tzFmt(o.trialVerify.at, tz)}` : 'Not run. Use "Verify with Meta" on a draft; nothing is published.', o.trialVerify?.ok ? true : null, '#/publisher'],
      ['Auto-reply module', o.autoreplyEnabled ? 'On' : 'Off (your webhook is untouched)', null, '#/auto-reply'],
    ];
    root.replaceChildren(
      !o.connection.connected ? h('div.callout.warn', { style: { marginBottom: '16px' } }, icon('info'), h('div.grow', {}, h('b', {}, 'Connect Instagram to start'), h('p.t2', {}, 'Paste your access token in Settings. Everything is configured from the GUI; no .env editing.')), h('a.btn.primary', { href: '#/settings' }, 'Open Settings')) : null,
      h('div.stats', {}, [['Scheduled', c.scheduled], ['Drafts', c.draft], ['Published', c.published], ['Failed', c.failed]].map(([l, v]) => h('a.panel.stat', { href: l === 'Scheduled' ? '#/planner' : l === 'Drafts' ? '#/drafts' : '#/history', style: { textDecoration: 'none' } }, h('div.l', {}, l), h('div.v', {}, v || 0)))),
      h('div.grid.cols-3', {},
        h('div.stack', {},
          o.active.length ? h('div.panel', {}, h('div.ph', {}, h('h2', {}, 'In progress')), h('div', {}, o.active.map((p) => row(p, tz, true)))) : null,
          h('div.panel', {}, h('div.ph', {}, h('h2', {}, 'Next up'), h('a.btn.ghost.xs', { href: '#/planner' }, 'Planner')),
            o.next.length ? h('div', {}, o.next.map((p) => row(p, tz))) : empty('calendar', 'Nothing scheduled', 'Upload a video in the Publisher and schedule it.', h('a.btn', { href: '#/publisher' }, 'Open Publisher'))),
          o.recent.length ? h('div.panel', {}, h('div.ph', {}, h('h2', {}, 'Recent results'), h('a.btn.ghost.xs', { href: '#/history' }, 'History')), h('div', {}, o.recent.map((p) => row(p, tz)))) : null),
        h('div.stack', {},
          h('div.panel', {}, h('div.ph', {}, h('h2', {}, 'Publishing quota'), h('button.btn.ghost.xs.icon', { 'aria-label': 'Refresh quota', onclick: async () => { await get('/api/quota?refresh=1'); draw(); } }, icon('refresh'))),
            h('div.pb.stack-sm', {},
              q ? [
                h('div.row.sp', {}, h('span.t2', {}, 'API-published posts'), h('span.mono', {}, `${q.used} / ${q.total ?? '?'}`)),
                h('div.meter', { 'aria-hidden': 'true' }, Array.from({ length: 50 }, (_, i) => h('i' + (q.total && i < Math.round((q.used / q.total) * 50) ? '.on' : '')))),
                h('div.sm.muted', {}, `${q.total != null ? q.total - q.used : '?'} remaining in a rolling ${Math.round((q.windowSec || 86400) / 3600)} h window · ${o.quota.upcoming} scheduled`),
              ] : h('p.t2', {}, o.quota?.error || 'Unavailable'),
              h('hr'), h('div.row.sp', {}, h('span.t2', {}, 'Trial Reel quota'), h('span.mono', {}, `${o.quota.trial.count24h} in 24 h`)),
              h('div.sm.muted', {}, o.quota.trial.note, o.quota.trial.capObserved ? ` Meta refused a Trial Reel at ${o.quota.trial.capObserved} in 24 h; Instazap waits for a slot instead of failing.` : '', o.quota.trial.freesAt ? ` The oldest leaves the 24 h window at ${tzFmt(o.quota.trial.freesAt, tz, { dateStyle: 'medium', timeStyle: 'short' })}.` : ''))),
          pre ? h('div.panel', {}, h('div.ph', {}, h('h2', {}, 'Before the next publish'), h('span.sm.muted', {}, pre.ok ? (pre.warnings.length ? `${pre.warnings.length} to look at` : 'All clear') : 'Blocked')),
            h('div.pb.stack-sm', {}, preflightList(pre), pre.retryAt ? h('div.sm.muted', {}, `Instazap tries again by itself at ${tzFmt(pre.retryAt, tz, { dateStyle: 'medium', timeStyle: 'short' })}.`) : null)) : null,
          h('div.panel', {}, h('div.ph', {}, h('h2', {}, 'System')), h('div.pb.stack-sm', {}, checks.map(([l, d, ok, href]) => h('div.row', {}, h('span.dot' + (ok === true ? '.on' : ok === false ? '.bad' : '')), h('div.grow', {}, href ? h('a', { href, style: { textDecoration: 'none' } }, l) : l, h('div.sm.muted.trunc', { title: d }, d)))))))));
  }
  function row(p, tz, live) {
    const when = p.status === 'published' ? p.publishedAt : p.scheduledAt;
    return h('a.row', { href: `#/${p.status === 'draft' ? 'publisher' : 'history'}`, style: { padding: '8px 16px', borderBottom: '1px solid var(--line)', textDecoration: 'none' } }, thumbEl(p),
      h('div.grow', {}, h('div.trunc', {}, p.caption || p.asset?.name || 'Untitled'), h('div.row.wrap.sm', { style: { gap: '8px' } }, statusBadge(p.status), kindBadge(p), p.step ? h('span.muted', {}, p.step) : null, when ? h('span.timecode', {}, tzFmt(when, tz)) : null),
        live && p.progress != null ? h('div.bar', { style: { marginTop: '8px' } }, h('i', { style: { width: `${Math.round(p.progress * 100)}%` } })) : null),
      p.error ? h('span.sm.neg.trunc', { style: { maxWidth: '220px' }, title: p.error.message }, p.error.message) : null);
  }
  await draw();
  ctx.poll(draw, 4000);
}
