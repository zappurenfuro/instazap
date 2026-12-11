import { empty, get, h, icon, loading, tzFmt } from '../lib.js';

export default async function autoDm(ctx) {
  const root = ctx.root;
  async function draw() {
    const [{ log }, cfg, tzs] = await Promise.all([get('/api/autoreply/log'), get('/api/autoreply'), get('/api/settings')]);
    const tz = tzs.settings.timezone;
    const badge = (s) => (s ? h('span.badge' + (s === 'sent' ? '.pos' : s === 'failed' ? '.neg' : ''), {}, s) : h('span.muted', {}, '-'));
    root.replaceChildren(h('div.stack', {},
      h('div.callout', {}, icon('info'), h('div.t2', {}, 'Auto-DMs are Instagram private replies: one message per comment, sent within 7 days of the comment. Instagram only allows a follow-up if the person answers. DM text is edited per campaign in ', h('a', { href: '#/auto-reply', style: { color: 'var(--accent)' } }, 'Auto-Reply'), '.')),
      !cfg.enabled ? h('div.callout.warn', {}, icon('alert'), 'The auto-reply module is off, so nothing is being sent. Turn it on in Auto-Reply.') : null,
      !log.length ? h('div.panel', {}, empty('send', 'No activity yet', 'Comments that match a campaign keyword are listed here with the result of the public reply and the DM.'))
        : h('div.panel', {}, h('table.t', {}, h('thead', {}, h('tr', {}, ['When', 'Commenter', 'Comment', 'Public reply', 'DM', 'Detail'].map((x) => h('th', {}, x)))), h('tbody', {}, log.map((r) => h('tr', {}, h('td.muted.mono.sm', {}, tzFmt(r.ts, tz)), h('td', {}, r.commenter ? `@${r.commenter}` : '-'), h('td.trunc', { style: { maxWidth: '260px' }, title: r.comment_text }, r.comment_text), h('td', {}, badge(r.reply_status)), h('td', {}, badge(r.dm_status)), h('td.sm.neg.trunc', { style: { maxWidth: '280px' }, title: r.error || '' }, r.error || ''))))))));
  }
  root.replaceChildren(loading());
  await draw();
  ctx.poll(draw, 8000);
}
