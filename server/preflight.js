// Preflight: would this post be accepted, and can something temporary be fixed first?
// Run when a post is scheduled (early warning) and again right before it is published (the one that counts).
// A check ends in pass / warn / fail / skip. A failure marked `temporary` carries `retryAt`, so a scheduled post can wait instead of dying.
import fs from 'node:fs';
import { explain, MetaError, withRetry } from './meta.js';
import * as defaultMedia from './media.js';
import { validateCaption } from './publisher.js';
import { redact } from './redact.js';

const MIN = 60e3, HOUR = 3600e3, DAY = 24 * HOUR;
const norm = (s) => (s || '').replace(/\r\n/g, '\n').trim();
const day = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export function createPreflight({ db, settings, getMeta = () => null, tunnel = null, assets, dirs, media = defaultMedia, now = Date.now, statfs = fs.statfsSync }) {
  const item = (id, label, status, detail, extra = {}) => ({ id, label, status, detail, ...extra });
  const memo = new Map(); // short-lived cache so scheduling twenty posts at once asks Meta once
  const cached = async (key, ttl, fn) => {
    const hit = memo.get(key);
    if (ttl && hit && now() - hit.at < ttl) return hit.value;
    const value = await fn();
    memo.set(key, { at: now(), value });
    return value;
  };
  /** A Meta call that failed: a bad token is final, anything else is worth another try in a couple of minutes. */
  const metaProblem = (id, label, e) => (e instanceof MetaError && ['auth', 'permission'].includes(e.kind)
    ? item(id, label, 'fail', explain(e), { kind: e.kind })
    : item(id, label, 'fail', `Instagram could not be reached: ${explain(e)}`, { temporary: true, retryAt: now() + 2 * MIN }));

  // ---------- Trial Reel bookkeeping (Meta publishes no number, so the account's own history is the evidence) ----------
  const trialTimes = (until) => db.prepare("SELECT published_at t FROM posts WHERE kind='trial' AND published_at > ? AND published_at <= ? ORDER BY published_at").all(until - DAY, until).map((r) => r.t);
  /** Meta just refused a Trial Reel: the count in the last 24 h is the cap this account is held to. */
  function noteTrialRefusal() {
    const n = trialTimes(now()).length;
    if (n > 0) { settings.set('trial_cap_observed', n); settings.set('trial_cap_at', now()); }
    return n;
  }
  /** The cap Meta last enforced, trusted for 24 h after that refusal only. It is not a constant: one account was refused at 18 and, a day later, at 10. Past that, Meta decides again. */
  const learnedCap = (ref = now()) => (ref - settings.get('trial_cap_at') < DAY ? settings.get('trial_cap_observed') : 0);
  /** A Trial Reel got through with more already published than the cap we believed in: the cap was higher. */
  function noteTrialSuccess() {
    const n = trialTimes(now()).length, cap = learnedCap();
    if (cap && n > cap) settings.set('trial_cap_observed', n);
  }
  /** When the next Trial Reel slot opens, from the account's own history; null when it cannot be told. */
  function trialFreesAt(extra = 0) {
    const cap = learnedCap(), t = trialTimes(now());
    const need = t.length + extra + 1 - cap;
    return cap && need > 0 && need <= t.length ? t[need - 1] + DAY + MIN : null;
  }

  // ---------- checks ----------
  async function credentials({ remote, phase, ttl }) {
    const label = 'Instagram account';
    if (!settings.get('ig_user_id')) return item('credentials', label, 'fail', 'No Instagram account is connected. Connect one in Settings.', { kind: 'auth' });
    const exp = (settings.get('token_info')?.expiresAt || 0) * 1000;
    if (exp && exp < now()) return item('credentials', label, 'fail', `The access token expired on ${day(exp)}. Replace it in Settings.`, { kind: 'auth' });
    const soon = exp && exp - now() < 3 * DAY;
    const meta = remote ? getMeta() : null;
    if (!meta) return item('credentials', label, soon ? 'warn' : 'pass', `@${settings.get('ig_username') || 'account'} is connected${exp ? `, token valid until ${day(exp)}` : ''}${remote ? '' : ' (token not contacted from here)'}`);
    try {
      await cached('account', ttl, () => withRetry(() => meta.account(), { tries: 3, baseMs: 250 }));
    } catch (e) { return metaProblem('credentials', label, e); }
    return item('credentials', label, soon ? 'warn' : 'pass', `@${settings.get('ig_username') || 'account'} answered${exp ? `; token valid until ${day(exp)}` : ''}`);
  }

  async function quota({ post, at, remote, phase, ttl }) {
    const label = 'Publishing quota';
    const meta = remote ? getMeta() : null;
    if (!meta) return item('quota', label, 'skip', 'Checked by the running app');
    let q;
    try { q = await cached('quota', ttl, () => withRetry(() => meta.quota(), { tries: 3, baseMs: 250 })); } catch (e) { return metaProblem('quota', label, e); }
    if (q.total == null) return item('quota', label, 'pass', `${q.used} used in the last 24 h`);
    const left = q.total - q.used;
    if (left <= 0) return item('quota', label, 'fail', `Publishing quota exhausted (${q.used}/${q.total} in the last ${Math.round((q.windowSec || 86400) / 3600)} h). Try again later.`, { kind: 'quota', temporary: true, retryAt: now() + 30 * MIN });
    const from = at ?? now();
    const planned = db.prepare("SELECT COUNT(*) c FROM posts WHERE status='scheduled' AND id<>? AND scheduled_at>=? AND scheduled_at<?").get(post?.id ?? '', from, from + DAY).c;
    if (phase === 'schedule' && planned >= left) return item('quota', label, 'warn', `${left} of ${q.total} left, and ${planned} other posts are scheduled within 24 h of this one. Some may not get through.`);
    return item('quota', label, 'pass', `${left} of ${q.total} left in the rolling window`);
  }

  function trialCap({ post, at, phase }) {
    if (post?.kind !== 'trial') return null;
    const label = 'Trial Reel limit';
    const ref = phase === 'publish' ? now() : at ?? now();
    const published = trialTimes(ref).length;
    // Scheduled for the same window will use slots too; at publish time only posts already mid-flight do.
    const ahead = phase === 'publish'
      ? db.prepare("SELECT COUNT(*) c FROM posts WHERE kind='trial' AND status IN ('ready_to_publish','publishing') AND id<>?").get(post.id).c
      : db.prepare("SELECT COUNT(*) c FROM posts WHERE kind='trial' AND status='scheduled' AND id<>? AND scheduled_at>? AND scheduled_at<=?").get(post.id, ref - DAY, ref).c;
    const used = published + ahead, cap = learnedCap(ref);
    if (!cap) return item('trial_cap', label, 'pass', `${used} Trial Reels in the 24 h before this one. Meta does not publish its cap and it changes; Instazap only holds back for 24 h after Meta refuses one.`);
    if (used + 1 > cap) {
      const freesAt = phase === 'publish' ? trialFreesAt(ahead) : null;
      return item('trial_cap', label, 'fail', `Meta refused a Trial Reel once ${cap} had been published in 24 h, and ${used} already count here${freesAt ? `; the next slot opens at ${day(freesAt)}` : ''}.`,
        { kind: 'trial_quota', temporary: true, retryAt: freesAt || now() + 30 * MIN, definite: !!freesAt }); // definite: the slot opens at a known time, so waiting for it is not a guess
    }
    return item('trial_cap', label, 'pass', `${used} of ${cap} Trial Reels used in the 24 h window (where Meta last refused one)`);
  }

  async function tunnelCheck({ phase, recover }) {
    const label = 'Public tunnel';
    if (!tunnel) return item('tunnel', label, 'skip', 'Checked by the running app');
    if (tunnel.url()) return item('tunnel', label, 'pass', 'Running');
    const provider = settings.get('tunnel_provider');
    if (provider === 'manual') {
      if (!/^https?:\/\/[^/\s]+$/.test(settings.get('public_base_url').replace(/\/+$/, ''))) return item('tunnel', label, 'fail', 'Enter an https:// base URL in Settings > Public tunnel.', { kind: 'tunnel' });
    } else if (!media.findBin(provider)) return item('tunnel', label, 'fail', `${provider} is not installed. Use Install in Settings > Public tunnel.`, { kind: 'tunnel' });
    if (phase !== 'publish') return item('tunnel', label, 'pass', `${provider === 'manual' ? 'Your own address is set' : `${provider} is installed`}; it is opened when a post goes out`);
    if (!recover) return item('tunnel', label, 'warn', `${provider} is not running`);
    await tunnel.start(); // safe: it only opens a local port to the public media server
    return tunnel.url() ? item('tunnel', label, 'pass', 'Was not running; started', { recovered: true })
      : item('tunnel', label, 'fail', tunnel.state.note || `The tunnel could not be started: ${tunnel.state.error || 'unknown error'}`, { kind: 'tunnel', temporary: true, retryAt: now() + 3 * MIN });
  }

  function content({ post }) {
    if (!post) return null;
    const label = 'Caption and settings';
    if (!post.asset_id) return item('content', label, 'fail', 'Choose a video first.', { kind: 'user' });
    try { validateCaption(post.caption || ''); } catch (e) { return item('content', label, 'fail', e.message, { kind: 'user' }); }
    if (post.kind === 'trial' && !['MANUAL', 'SS_PERFORMANCE'].includes(post.graduation)) return item('content', label, 'fail', 'Choose a graduation strategy.', { kind: 'user' });
    if (post.cover_asset_id && !assets.get(post.cover_asset_id)) return item('content', label, 'fail', 'The cover image is missing from the library.', { kind: 'user' });
    return item('content', label, 'pass', `${(post.caption || '').length} characters${post.kind === 'trial' ? `, Trial Reel (${post.graduation})` : ', regular Reel'}`);
  }

  function video({ post }) {
    if (!post?.asset_id) return null;
    const label = 'Video';
    const a = assets.get(post.asset_id);
    if (!a || !fs.existsSync(a.path)) return item('video', label, 'fail', 'The source video is missing from the library.', { kind: 'user' });
    const info = a.probe ? JSON.parse(a.probe) : null;
    if (!info) return item('video', label, 'warn', 'The video has not been inspected yet.');
    let res;
    try { res = media.validateReel(info, media.mp4Layout(a.path)); } catch { return item('video', label, 'warn', 'The video could not be re-checked.'); }
    if (res.blocking.length) return item('video', label, 'fail', `This video cannot be published: ${res.blocking.map((i) => i.message).join('; ')}.`, { kind: 'format' });
    if (!res.ok) {
      const why = res.issues.filter((i) => i.severity === 'error').map((i) => i.message).join('; ');
      return settings.get('auto_convert')
        ? item('video', label, 'pass', `It will be ${res.needs === 'remux' ? 'repackaged' : 're-encoded'} first (${why}).`, { recovered: false })
        : item('video', label, 'fail', `Video needs ${res.needs === 'remux' ? 'repackaging' : 're-encoding'} (${why}). Enable automatic conversion in Settings or convert it yourself.`, { kind: 'format' });
    }
    return item('video', label, 'pass', `${info.video.width}x${info.video.height}, ${Math.round(info.duration)} s, ready for Instagram as it is`);
  }

  function storage({ post }) {
    const label = 'Disk space';
    let free;
    try { const s = statfs(dirs.library); free = Number(s.bavail) * Number(s.bsize); } catch { return item('storage', label, 'skip', 'Free space could not be read'); }
    const size = (post?.asset_id && assets.get(post.asset_id)?.size) || 0;
    const need = size * 2 + 100e6; // a converted copy plus working room
    const gb = (n) => `${(n / 1e9).toFixed(1)} GB`;
    if (free < need) return item('storage', label, 'fail', `${gb(free)} free; converting this video needs about ${gb(need)}. Free some space.`, { kind: 'storage' });
    if (free < Math.max(need * 3, 2e9)) return item('storage', label, 'warn', `${gb(free)} free. That is getting low.`);
    return item('storage', label, 'pass', `${gb(free)} free`);
  }

  function scheduler({ phase }) {
    const label = 'Scheduler';
    const overdue = db.prepare("SELECT COUNT(*) c FROM posts WHERE status='scheduled' AND scheduled_at<? AND next_check_at IS NULL").get(now() - 3 * MIN).c;
    if (overdue) return item('scheduler', label, 'warn', `${overdue} scheduled post${overdue > 1 ? 's are' : ' is'} overdue. Is Instazap running?`);
    if (phase === 'publish') return item('scheduler', label, 'pass', 'Running');
    const age = now() - settings.get('scheduler_heartbeat');
    if (age > 30e3) return item('scheduler', label, 'warn', `Instazap is not running right now. Posts go out when it is started; one that is late follows your missed-schedule setting (${settings.get('missed_policy') === 'fail' ? 'fail after' : 'publish late within'} ${settings.get('missed_grace_min')} min).`);
    return item('scheduler', label, 'pass', 'Running');
  }

  /** The same file uploaded twice is two library entries; count it as one video. shortcut: same byte size and duration stands in for a content hash, which the schema does not store. */
  function sameFile(assetId) {
    const a = assets.get(assetId);
    if (!a?.size) return [assetId];
    const dur = (r) => { try { return JSON.parse(r.probe || '{}').duration || 0; } catch { return 0; } };
    const d = dur(a);
    return db.prepare("SELECT id, probe FROM assets WHERE kind='video' AND size=?").all(a.size).filter((r) => r.id === assetId || (d && Math.abs(dur(r) - d) < 0.01)).map((r) => r.id);
  }

  function duplicate({ post, phase }) {
    if (!post) return null;
    const label = 'Duplicate guard';
    if (post.media_id) return item('duplicate', label, 'fail', `This post is already on Instagram (media ${post.media_id}).`, { kind: 'duplicate' });
    if (!post.asset_id) return null;
    const ids = sameFile(post.asset_id);
    // Variations of one experiment are meant to look alike; a different cover is a different post.
    const twins = db.prepare(`SELECT id, status, published_at, scheduled_at, caption FROM posts WHERE id<>? AND asset_id IN (${ids.map(() => '?').join(',')}) AND kind=? AND cover_asset_id IS ? AND status NOT IN ('draft','canceled','failed') AND COALESCE(media_id,'') NOT IN (SELECT media_id FROM ig_gone)
      AND id NOT IN (SELECT v2.post_id FROM experiment_variants v1 JOIN experiment_variants v2 ON v1.experiment_id=v2.experiment_id WHERE v1.post_id=?)`).all(post.id, ...ids, post.kind, post.cover_asset_id ?? null, post.id)
      .filter((t) => norm(t.caption) === norm(post.caption));
    const live = twins.find((t) => t.status !== 'scheduled' && now() - (t.published_at || now()) < 3 * DAY);
    if (live) return item('duplicate', label, phase === 'publish' ? 'fail' : 'warn', `The same video, caption and type ${live.status === 'published' ? `were published ${day(live.published_at)}` : 'are being published'} (post ${live.id.slice(0, 8)}). Change the caption or video to post it again.`, { kind: 'duplicate' });
    const queued = twins.find((t) => t.status === 'scheduled');
    if (queued) return item('duplicate', label, 'warn', `Another scheduled post has the same video and caption (${queued.id.slice(0, 8)}, ${day(queued.scheduled_at)}). Only the first goes out.`);
    return item('duplicate', label, 'pass', 'Nothing identical was posted or queued');
  }

  const CHECKS = [['credentials', credentials], ['quota', quota], ['trial_cap', trialCap], ['tunnel', tunnelCheck], ['content', content], ['video', video], ['storage', storage], ['scheduler', scheduler], ['duplicate', duplicate]];

  /**
   * target: a post id, a post row, or null for the general health of the app.
   * phase 'schedule': problems Instagram or time may fix are warnings. phase 'publish': they block, and `retryAt` says when to try again.
   * remote:false skips everything that needs the token (the CLI does not hold it).
   */
  async function run(target, { phase = 'schedule', at = null, remote = true, recover = false, only = null, ttl = 0 } = {}) {
    const post = typeof target === 'string' ? db.prepare('SELECT * FROM posts WHERE id=?').get(target) : target || null;
    const ctx = { post, phase, at: at ?? post?.scheduled_at ?? null, remote, recover, ttl };
    const items = [];
    for (const [id, fn] of CHECKS) {
      if (only && !only.includes(id)) continue;
      let it;
      try { it = await fn(ctx); } catch (e) { it = item(id, id, 'warn', `This check could not run: ${redact(e.message)}`); }
      if (!it) continue;
      if (phase === 'schedule' && it.status === 'fail' && it.temporary) { it.status = 'warn'; delete it.retryAt; } // not a reason to refuse a schedule
      items.push(it);
    }
    const blocking = items.filter((i) => i.status === 'fail'), warnings = items.filter((i) => i.status === 'warn');
    const retryAt = blocking.length && blocking.every((i) => i.temporary && i.retryAt) ? Math.max(...blocking.map((i) => i.retryAt)) : null;
    return { ok: !blocking.length, phase, at: ctx.at, checkedAt: now(), items, blocking, warnings, retryAt, definite: !!blocking.length && blocking.every((i) => i.definite) };
  }
  const summarize = (report) => report.blocking.map((i) => `${i.label}: ${i.detail}`).join(' ');

  return { run, summarize, noteTrialRefusal, noteTrialSuccess, trialFreesAt, learnedCap };
}
