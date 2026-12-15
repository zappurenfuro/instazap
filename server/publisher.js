// Publishing state machine. Every transition is persisted, so the pipeline resumes after a restart,
// and nothing here can create a second publication for the same post:
//   * media_publish is only ever called from `ready_to_publish`, claimed atomically, with a persisted container id;
//   * an ambiguous publish (timeout/5xx/crash) is RECONCILED against Meta before anything is retried;
//   * a Trial Reel request has no code path that drops `trial_params`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as defaultMedia from './media.js';
import * as defaultHosting from './public.js';
import { buildContainerRequest, explain, MetaError, withRetry } from './meta.js';
import { redact, redactDeep, log } from './redact.js';

const EDITABLE = ['draft', 'scheduled', 'failed', 'canceled'];
const CONTENT = ['asset_id', 'cover_asset_id', 'caption', 'kind', 'graduation', 'share_to_feed'];
const ACTIVE = ['validating', 'converting', 'preparing_upload', 'uploading', 'processing', 'ready_to_publish', 'publishing'];
const DEFINITIVE = new Set(['auth', 'permission', 'quota', 'trial_quota', 'restricted', 'format', 'expired']); // Meta answered "no": nothing was published

export class UserError extends Error {
  constructor(message, kind = 'user') { super(redact(message)); this.kind = kind; }
}
export class ConfirmationRequired extends Error {
  constructor() { super('The first live publish needs explicit confirmation.'); this.code = 'CONFIRMATION_REQUIRED'; }
}

// A scheduled post that cannot go out yet waits at most this long past its time: 6 h when nobody knows when the problem clears (a full quota, a tunnel),
// 36 h when the moment is known (a Trial Reel slot that opens when an older one turns 24 h).
const maxWait = (known) => (known ? 36 : 6) * 3600e3;

const sameCaption = (a, b) => (a || '').replace(/\r\n/g, '\n').trim() === (b || '').replace(/\r\n/g, '\n').trim();

/** The step a post shows while it waits for a quota or Trial Reel slot. A scheduled post is waiting only if it carries this, so an old row with a leftover next_check_at is not mistaken for one. */
export const WAIT_STEP = 'Waiting for a limit to clear';

export function validateCaption(caption) {
  if (caption.length > 2200) throw new UserError(`Caption is ${caption.length} characters; Instagram allows 2200.`);
  if ((caption.match(/#[\p{L}\p{N}_]+/gu) || []).length > 30) throw new UserError('Caption has more than 30 hashtags.');
  if ((caption.match(/@[\w.]+/g) || []).length > 20) throw new UserError('Caption has more than 20 @mentions.');
}

export function createPublisher({
  db, settings, getMeta, tunnel, assets, dirs,
  media = defaultMedia, hosting = defaultHosting, now = Date.now, onPublished, pollMs = 10000, allowHttpUrls = false, preflight = null,
}) {
  const get = (id) => db.prepare('SELECT * FROM posts WHERE id=?').get(id);
  const queue = [];
  const queued = new Set();
  let draining = null;
  const autoRuns = new Set(); // posts the scheduler started in this process: only these may wait for a limit instead of failing

  function update(id, patch) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    db.prepare(`UPDATE posts SET ${keys.map((k) => `${k}=?`).join(',')}, updated_at=? WHERE id=?`).run(...keys.map((k) => patch[k]), now(), id);
  }
  function setStatus(id, status, message, patch = {}) {
    update(id, { status, ...patch });
    db.prepare('INSERT INTO post_events(post_id,ts,status,message) VALUES(?,?,?,?)').run(id, now(), status, redact(message));
    log('info', `post ${id.slice(0, 8)} -> ${status}: ${message}`);
  }
  /** Atomic compare-and-set; the only way a post enters a worker-owned state from a user action. */
  function claim(id, from, to, message, patch = {}) {
    const keys = Object.keys(patch);
    const r = db.prepare(`UPDATE posts SET status=?, updated_at=?${keys.map((k) => `, ${k}=?`).join('')} WHERE id=? AND status IN (${from.map(() => '?').join(',')})`)
      .run(to, now(), ...keys.map((k) => patch[k]), id, ...from);
    if (r.changes !== 1) return false;
    db.prepare('INSERT INTO post_events(post_id,ts,status,message) VALUES(?,?,?,?)').run(id, now(), to, message);
    return true;
  }
  const logCall = (id) => (entry) => {
    const row = get(id);
    const prev = row?.api_log ? JSON.parse(row.api_log) : [];
    prev.push(redactDeep({ at: now(), ...entry, response: JSON.stringify(entry.response ?? null).slice(0, 1500) }));
    update(id, { api_log: JSON.stringify(prev.slice(-30)) });
  };
  const metaFor = (id) => {
    const m = getMeta(id ? logCall(id) : undefined);
    if (!m) throw new UserError('No Instagram account is connected. Open Settings and connect one.', 'auth');
    return m;
  };

  // ---------- user-facing operations ----------
  function normalize(f, base = {}) {
    const out = {};
    if ('caption' in f) out.caption = String(f.caption ?? '');
    if ('kind' in f) { if (!['trial', 'reel'].includes(f.kind)) throw new UserError('kind must be "trial" or "reel"'); out.kind = f.kind; }
    if ('graduation' in f) { if (!['MANUAL', 'SS_PERFORMANCE'].includes(f.graduation)) throw new UserError('Unknown graduation strategy'); out.graduation = f.graduation; }
    if ('share_to_feed' in f) out.share_to_feed = f.share_to_feed ? 1 : 0;
    for (const k of ['asset_id', 'cover_asset_id']) if (k in f) out[k] = f[k] || null;
    if ('scheduled_at' in f) out.scheduled_at = f.scheduled_at == null ? null : Number(f.scheduled_at);
    if ('batch_id' in f) out.batch_id = f.batch_id || null;
    if (out.asset_id && !assets.get(out.asset_id)) throw new UserError('Unknown video');
    if (out.cover_asset_id && assets.get(out.cover_asset_id)?.kind !== 'image') throw new UserError('Cover must be an image');
    return { ...base, ...out };
  }

  function createDraft(fields = {}) {
    const id = crypto.randomUUID();
    const f = normalize({
      kind: settings.get('default_trial') ? 'trial' : 'reel',
      graduation: settings.get('default_graduation'),
      share_to_feed: settings.get('default_share_to_feed'), ...fields,
    });
    db.prepare(`INSERT INTO posts(id,status,kind,caption,asset_id,cover_asset_id,graduation,share_to_feed,scheduled_at,batch_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'draft', f.kind, f.caption ?? '', f.asset_id ?? null, f.cover_asset_id ?? null, f.graduation, f.share_to_feed ?? 0, null, f.batch_id ?? null, now(), now());
    db.prepare('INSERT INTO post_events(post_id,ts,status,message) VALUES(?,?,?,?)').run(id, now(), 'draft', 'Draft created');
    return get(id);
  }

  function edit(id, fields) {
    const p = get(id);
    if (!p) throw new UserError('Post not found');
    if (!EDITABLE.includes(p.status)) throw new UserError(`A post that is ${p.status} cannot be edited.`);
    const f = normalize(fields);
    if (p.status === 'scheduled' && 'caption' in f) validateCaption(f.caption); // a drafted caption may be unfinished; one that is queued to go out must be valid
    if (f.scheduled_at != null && f.scheduled_at < now() + 30000) throw new UserError('Pick a time at least a minute in the future.');
    const changed = CONTENT.filter((k) => k in f && f[k] !== p[k]);
    if (changed.length) {
      if (p.publish_started_at || p.media_id) throw new UserError('This post may already be on Instagram, so its content can no longer be changed. Duplicate it to publish different content.');
      f.container_id = null; f.verify_only = 0; // a container captures video, caption, kind and cover; never resume a stale one
      if (changed.includes('asset_id')) f.prepared_asset_id = null;
    }
    const keys = Object.keys(f);
    if (keys.length) {
      const r = db.prepare(`UPDATE posts SET ${keys.map((k) => `${k}=?`).join(',')}, updated_at=? WHERE id=? AND status IN (${EDITABLE.map(() => '?').join(',')})`)
        .run(...keys.map((k) => f[k]), now(), id, ...EDITABLE);
      if (r.changes !== 1) throw new UserError('The post changed state while editing; reload and try again.');
    }
    return get(id);
  }

  function confirmLive(confirm) {
    if (settings.get('live_confirmed_at')) return;
    if (confirm !== 'PUBLISH') throw new ConfirmationRequired();
    settings.set('live_confirmed_at', now());
  }
  function assertPublishable(p) {
    if (!p.asset_id) throw new UserError('Choose a video first.');
    validateCaption(p.caption);
    if (p.kind === 'trial' && !['MANUAL', 'SS_PERFORMANCE'].includes(p.graduation)) throw new UserError('Choose a graduation strategy.');
  }

  function schedule(id, at, { confirm } = {}) {
    const p = get(id);
    if (!p) throw new UserError('Post not found');
    assertPublishable(p);
    if (p.publish_started_at || p.media_id) throw new UserError('This post may already be on Instagram. Use Retry, which verifies before publishing.');
    if (!Number.isFinite(at) || at < now() + 30000) throw new UserError('Pick a time at least a minute in the future.');
    confirmLive(confirm);
    if (!claim(id, ['draft', 'scheduled', 'failed', 'canceled'], 'scheduled', `Scheduled for ${new Date(at).toISOString()}`, { scheduled_at: at, error: null, verify_only: 0, next_check_at: null, step: null })) throw new UserError('This post cannot be scheduled in its current state.');
    return get(id);
  }

  function publishNow(id, { confirm } = {}) {
    const p = get(id);
    if (!p) throw new UserError('Post not found');
    if (p.status === 'failed' && (p.container_id || p.publish_started_at || p.media_id)) return retry(id); // reconcile first, never blind-publish
    assertPublishable(p);
    confirmLive(confirm);
    if (!claim(id, ['draft', 'scheduled', 'failed', 'canceled'], 'validating', 'Publishing requested', { error: null, verify_only: 0, next_check_at: null })) throw new UserError('This post is already being processed or is published.');
    enqueue(id);
    return get(id);
  }

  /** Run everything except media_publish: proves Trial Reel + tunnel + encode are accepted by Meta. Nothing is published. */
  function verifyUpload(id) {
    const p = get(id);
    if (!p) throw new UserError('Post not found');
    assertPublishable(p);
    if (!claim(id, ['draft', 'failed', 'canceled'], 'validating', 'Verification run requested (will NOT publish)', { error: null, verify_only: 1, container_id: null })) throw new UserError('This post cannot be verified in its current state.');
    enqueue(id);
    return get(id);
  }

  function cancel(id) {
    if (!claim(id, ['scheduled'], 'canceled', 'Canceled')) throw new UserError('Only scheduled posts can be canceled.');
    return get(id);
  }
  function toDraft(id) {
    const p = get(id);
    if (p?.publish_started_at || p?.media_id) throw new UserError('This post may already be on Instagram. Use Retry, which verifies before publishing.');
    if (!claim(id, ['canceled', 'failed', 'scheduled'], 'draft', 'Moved back to drafts', { scheduled_at: null })) throw new UserError('Cannot move this post to drafts.');
    return get(id);
  }
  function duplicate(id) {
    const p = get(id);
    if (!p) throw new UserError('Post not found');
    return createDraft({ caption: p.caption, kind: p.kind, graduation: p.graduation, share_to_feed: p.share_to_feed, asset_id: p.asset_id, cover_asset_id: p.cover_asset_id });
  }
  function remove(id) {
    const p = get(id);
    if (!p) return;
    if (['published', ...ACTIVE].includes(p.status)) throw new UserError(`A post that is ${p.status} cannot be deleted.`);
    db.prepare('DELETE FROM posts WHERE id=?').run(id);
    for (const t of ['post_events', 'campaigns', 'media_links']) db.prepare(`DELETE FROM ${t} WHERE post_id=?`).run(id);
  }

  /** Safe retry: resumes from the furthest persisted point and reconciles before any publish. */
  function retry(id) {
    const p = get(id);
    if (!p || p.status !== 'failed') throw new UserError('Only failed posts can be retried.');
    const to = p.media_id ? 'publishing' : p.publish_started_at ? 'publishing' : p.container_id ? 'processing' : 'validating';
    claim(id, ['failed'], to, `Retry requested; resuming from ${to}`, { error: null, next_check_at: null, attempts: 0 });
    enqueue(id);
    return get(id);
  }

  // ---------- worker ----------
  function enqueue(id) {
    if (queued.has(id)) return;
    queued.add(id);
    queue.push(id);
    draining ||= drain().finally(() => { draining = null; });
  }
  async function drain() {
    while (queue.length) {
      const id = queue.shift();
      try { await advance(id); } catch (e) { fail(id, e); } finally { queued.delete(id); if (!ACTIVE.includes(get(id)?.status)) autoRuns.delete(id); }
    }
  }
  const idle = () => draining || Promise.resolve();

  function fail(id, e) {
    const kind = e.kind || 'internal';
    const message = e instanceof UserError ? e.message : e instanceof MetaError ? explain(e) : `Unexpected error: ${redact(e.message)}`;
    setStatus(id, 'failed', message, {
      next_check_at: null, step: null, progress: null, verify_only: 0,
      error: JSON.stringify({ message, kind, code: e.code, subcode: e.subcode, fbtrace: e.fbtrace, at: now() }),
    });
    hosting.revokeLinks(db, id);
  }

  async function advance(id) {
    for (let i = 0; i < 12; i++) {
      const p = get(id);
      if (!p) return;
      if (p.next_check_at && p.next_check_at > now()) return;
      switch (p.status) {
        case 'validating': case 'converting': case 'preparing_upload': case 'uploading': await stageCreate(p); break;
        case 'processing': if (!(await stagePoll(p))) return; break;
        case 'ready_to_publish': await stagePublish(p); break;
        case 'publishing': if (!(await stageReconcile(p))) return; break;
        default: return;
      }
    }
  }

  /**
   * A preflight said no. A post the scheduler started waits for a temporary problem (a full limit, a tunnel that will not start)
   * to clear, up to maxWait() after its time; everything else fails with the reason. Nothing has been sent to Instagram yet.
   */
  function stop(p, report) {
    const why = preflight.summarize(report);
    const limit = maxWait(report.definite);
    if (report.retryAt && autoRuns.has(p.id) && now() - (p.scheduled_at ?? now()) < limit) return wait(p, report.retryAt, why);
    throw new UserError(report.retryAt && autoRuns.has(p.id) ? `${why} Gave up waiting after ${limit / 3600e3} hours.` : why, report.blocking[0].kind || 'preflight');
  }
  function wait(p, until, why) {
    setStatus(p.id, 'scheduled', `Waiting: ${why} Trying again at ${new Date(until).toISOString()}.`, { next_check_at: until, step: WAIT_STEP, error: null });
    return true;
  }

  // Stage 1: validate -> (convert) -> host -> create container. Ends in `processing`.
  async function stageCreate(p) {
    const id = p.id;
    const meta = metaFor(id);
    if (p.container_id) { setStatus(id, 'processing', 'Resuming: container already exists', { next_check_at: now() }); return; }

    if (preflight) {
      setStatus(id, 'validating', 'Preflight checks');
      const report = await preflight.run(p, { phase: 'publish', recover: true, only: p.verify_only ? ['credentials', 'quota', 'tunnel', 'content', 'video', 'storage', 'scheduler'] : null }); // a verification run publishes nothing, so the duplicate and Trial limits do not apply
      if (!report.ok) { stop(p, report); return; }
    }

    let prepared = p.prepared_asset_id ? assets.get(p.prepared_asset_id) : null;
    if (!prepared) {
      setStatus(id, 'validating', 'Inspecting video');
      const src = assets.get(p.asset_id);
      if (!src || !fs.existsSync(src.path)) throw new UserError('The source video is missing from the library.');
      const info = await media.probe(src.path);
      let res = media.validateReel(info, media.mp4Layout(src.path));
      if (res.blocking.length) throw new UserError(`This video cannot be published: ${res.blocking.map((i) => i.message).join('; ')}.`, 'format');
      prepared = src;
      if (!res.ok) {
        const why = res.issues.filter((i) => i.severity === 'error').map((i) => i.message).join('; ');
        if (!settings.get('auto_convert')) throw new UserError(`Video needs ${res.needs === 'remux' ? 'repackaging' : 're-encoding'} (${why}). Enable automatic conversion in Settings or convert it yourself.`, 'format');
        setStatus(id, 'converting', `Converting (${res.needs}): ${why}`, { progress: 0 });
        const out = path.join(dirs.converted, `${crypto.randomUUID()}.mp4`);
        const { encoder } = await media.convert({ input: src.path, output: out, mode: res.needs, info, settings: settings.all() }, (f) => update(id, { progress: f }));
        prepared = await assets.ingest(out, `${path.parse(src.name).name}.converted.mp4`, 'video');
        res = media.validateReel(JSON.parse(prepared.probe), media.mp4Layout(prepared.path));
        if (!res.ok) throw new UserError(`The converted video still fails Instagram's checks: ${res.issues.filter((i) => i.severity === 'error').map((i) => i.message).join('; ')}`, 'format');
        db.prepare('INSERT INTO post_events(post_id,ts,status,message) VALUES(?,?,?,?)').run(id, now(), 'converting', `Conversion finished (${encoder})`);
      }
      update(id, { prepared_asset_id: prepared.id, progress: null });
    }

    setStatus(id, 'preparing_upload', 'Opening a temporary public link');
    if (!tunnel.url()) await tunnel.start();
    const base = tunnel.url();
    if (!base) throw new UserError(tunnel.state.note ? `The public tunnel is not ready. ${tunnel.state.note} Try again once it shows Running in Settings > Public tunnel.` : `The public tunnel is not available: ${tunnel.state.error || 'not started'}. Fix it in Settings > Public tunnel.`, 'tunnel');
    hosting.revokeLinks(db, id);
    const vtoken = hosting.createLink(db, { path: prepared.path, mime: prepared.path.endsWith('.mov') ? 'video/quicktime' : 'video/mp4', postId: id });
    let coverUrl;
    if (p.cover_asset_id) {
      const c = assets.get(p.cover_asset_id);
      const jpg = c.thumb && /\.jpe?g$/i.test(c.path) && c.size <= 8 * 1048576 ? c.path : await toCover(c);
      coverUrl = `${base}/v/${hosting.createLink(db, { path: jpg, mime: 'image/jpeg', postId: id })}.jpg`;
    }

    setStatus(id, 'uploading', p.kind === 'trial' ? `Creating Trial Reel container (graduation ${p.graduation})` : 'Creating Reel container');
    const req = buildContainerRequest({
      igUserId: meta.cfg.igUserId, kind: p.kind, caption: p.caption, videoUrl: `${base}/v/${vtoken}.mp4`,
      coverUrl, graduation: p.graduation, shareToFeed: !!p.share_to_feed, allowHttp: allowHttpUrls,
    });
    const created = await withRetry(() => meta.createContainer(req)); // safe to retry: nothing is persisted or published yet
    if (!created.id) throw new UserError('Meta did not return a container id.');
    setStatus(id, 'processing', `Container ${created.id} created; Meta is fetching and processing the video`, { container_id: created.id, next_check_at: now() + Math.min(3000, pollMs), attempts: 0 });
  }

  async function toCover(c) {
    const out = path.join(dirs.covers, `${c.id}.jpg`);
    if (!fs.existsSync(out)) await media.toJpeg(c.path, out);
    if (fs.statSync(out).size > 8 * 1048576) throw new UserError('Cover image is larger than 8 MB after conversion.');
    return out;
  }

  // Stage 2: poll the container. Returns true when the post should keep advancing now.
  async function stagePoll(p) {
    const id = p.id;
    let st;
    try {
      st = await metaFor(id).containerStatus(p.container_id);
    } catch (e) {
      if (e instanceof MetaError && ['transient', 'rate_limit', 'network', 'not_ready'].includes(e.kind)) {
        update(id, { next_check_at: now() + 30000, step: 'Meta unreachable, will retry' });
        return false;
      }
      throw e;
    }
    const n = (p.attempts || 0) + 1;
    switch (st.status_code) {
      case 'FINISHED':
        hosting.revokeLinks(db, id);
        if (p.verify_only) {
          settings.set('trial_verify', { ok: true, at: now(), kind: p.kind });
          setStatus(id, 'draft', `Verification passed: Meta accepted the ${p.kind === 'trial' ? 'Trial Reel request (trial_params)' : 'Reel request'} and processed the video. Nothing was published.`, { container_id: null, verify_only: 0, next_check_at: null, step: null });
          return false;
        }
        setStatus(id, 'ready_to_publish', 'Meta finished processing', { next_check_at: null, step: null, attempts: 0 });
        return true;
      case 'ERROR': case 'EXPIRED':
        return recreate(p, st.status_code, st.status);
      case 'PUBLISHED':
        setStatus(id, 'publishing', 'Container is already published; locating the media', { publish_started_at: p.publish_started_at || containerCreatedAt(id) || now(), next_check_at: null, attempts: 0 });
        return true;
      default: {
        const wait = Math.min(pollMs * 1.4 ** Math.min(n, 8), 60000);
        update(id, { attempts: n, next_check_at: now() + wait, step: `Processing at Meta (${st.status_code || 'IN_PROGRESS'})` });
        return false;
      }
    }
  }

  const containerCreatedAt = (id) => db.prepare("SELECT MAX(ts) t FROM post_events WHERE post_id=? AND message LIKE 'Container % created%'").get(id)?.t;
  /** A dead (ERROR/EXPIRED) container that never published is replaced, at most 3 times per post. */
  function recreate(p, code, detail) {
    const created = db.prepare("SELECT COUNT(*) c FROM post_events WHERE post_id=? AND message LIKE 'Container % created%'").get(p.id).c;
    if (created >= 3) throw new UserError(code === 'ERROR' ? `Instagram could not process the video: ${detail || 'unknown error'}.` : 'The container expired repeatedly.', code === 'ERROR' ? 'format' : 'expired');
    setStatus(p.id, 'validating', `Container ${code.toLowerCase()} without publishing${detail ? ` (${detail})` : ''}; creating a fresh one`, { container_id: null, publish_started_at: null, next_check_at: null, attempts: 0 });
    return true;
  }

  // Stage 3: publish. After this point we never call media_publish blindly again.
  async function stagePublish(p) {
    const id = p.id;
    if (!settings.get('live_confirmed_at')) throw new ConfirmationRequired();
    if (preflight) { // the last look, right before the one irreversible call
      const report = await preflight.run(p, { phase: 'publish', only: ['duplicate', 'trial_cap', 'quota'] });
      if (!report.ok) { stop(p, report); return; }
    }
    if (!claim(id, ['ready_to_publish'], 'publishing', 'Publishing to Instagram', { publish_started_at: now(), next_check_at: null })) return;
    const meta = metaFor(id);
    try {
      const r = await meta.publish(p.container_id);
      update(id, { media_id: r.id });
    } catch (e) {
      if (e instanceof MetaError && DEFINITIVE.has(e.kind)) { // Meta said no: nothing is on Instagram, the container stays FINISHED for a safe retry
        update(id, { publish_started_at: null });
        if (e.kind === 'trial_quota') preflight?.noteTrialRefusal();
        const opens = e.kind === 'trial_quota' ? preflight?.trialFreesAt() : null;
        if (['trial_quota', 'quota'].includes(e.kind) && autoRuns.has(id) && now() - (p.scheduled_at ?? now()) < maxWait(!!opens)) {
          wait(get(id), opens || now() + 30 * 60e3, explain(e));
          return;
        }
        throw e;
      }
      if (e instanceof MetaError && e.kind === 'not_ready') { setStatus(id, 'processing', 'Meta is still processing the video; waiting', { next_check_at: now() + pollMs, publish_started_at: null }); return; }
      // Anything else is ambiguous: the request may have landed. Look first, retry later.
      setStatus(id, 'publishing', `Publish response was ambiguous (${redact(e.message)}); verifying with Instagram before any retry`, { next_check_at: now() + 60000, step: 'Reconciling' });
    }
  }

  // Stage 4: confirm with Meta that the media exists (also the ambiguity resolver).
  async function stageReconcile(p) {
    const id = p.id;
    const meta = metaFor(id);
    let mediaId = p.media_id;
    if (!mediaId) {
      const found = await findPublished(meta, p);
      if (found) {
        mediaId = found.id;
        update(id, { media_id: mediaId });
        db.prepare('INSERT INTO post_events(post_id,ts,status,message) VALUES(?,?,?,?)').run(id, now(), 'publishing', 'Matched an already-published media on Instagram (no second publish was made)');
      } else {
        const c = await withRetry(() => meta.containerStatus(p.container_id));
        const n = (p.attempts || 0) + 1;
        if (c.status_code === 'PUBLISHED' && n <= 40) {
          // Published but not yet listed: wait (about 20 min), never re-publish.
          update(id, { attempts: n, next_check_at: now() + 30000, step: 'Published; waiting for it to appear' });
          return false;
        }
        if (c.status_code === 'IN_PROGRESS') { setStatus(id, 'processing', 'Container is still processing; waiting', { next_check_at: now() + pollMs }); return true; }
        if (c.status_code === 'EXPIRED' || c.status_code === 'ERROR') return recreate(p, c.status_code);
        if (c.status_code === 'FINISHED' && n <= 4) {
          setStatus(id, 'ready_to_publish', `Not published (container still ${c.status_code}); retrying publish (attempt ${n})`, { attempts: n, next_check_at: now() + 5000 * 2 ** n });
          return true;
        }
        throw new UserError(`Could not confirm whether this was published (container ${c.status_code}). Check Instagram, then use "Mark as published" or retry.`, 'ambiguous');
      }
    }
    const info = await withRetry(() => meta.mediaInfo(mediaId)).catch((e) => {
      if (e instanceof MetaError && (e.kind === 'unknown' || DEFINITIVE.has(e.kind))) throw e;
      return null;
    });
    if (!info) { update(id, { next_check_at: now() + 60000, step: 'Waiting for Instagram to confirm' }); return false; }
    setStatus(id, 'published', `Instagram confirmed media ${mediaId}`, {
      permalink: info.permalink || null, published_at: info.timestamp ? Date.parse(info.timestamp) || now() : now(),
      api_snapshot: JSON.stringify(redactDeep(info)), next_check_at: null, step: null, progress: null,
    });
    if (p.kind === 'trial') preflight?.noteTrialSuccess();
    try { onPublished?.(get(id)); } catch (e) { log('error', 'onPublished hook failed', e); }
    return false;
  }

  async function findPublished(meta, p) {
    const { data = [] } = await withRetry(() => meta.recentMedia(20));
    if (!(p.caption || '').trim()) return null; // nothing distinguishes this post; rely on the container status instead
    const since = (p.publish_started_at || now()) - 2 * 60000; // margin for clock skew
    const taken = new Set(db.prepare('SELECT media_id FROM posts WHERE media_id IS NOT NULL AND id<>?').all(p.id).map((r) => r.media_id));
    const hits = data.filter((m) => !taken.has(m.id) && Date.parse(m.timestamp) >= since && sameCaption(m.caption, p.caption))
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    return hits[0] || null;
  }

  /** User asserts the media exists on Instagram (ambiguous case): record its id after verifying it with Meta. */
  async function markPublished(id, mediaId) {
    const p = get(id);
    if (!p || p.status !== 'failed') throw new UserError('Only failed posts can be marked as published.');
    if (!/^\d{5,25}$/.test(mediaId || '')) throw new UserError('Enter the numeric Instagram media id.');
    const info = await metaFor(id).mediaInfo(mediaId);
    claim(id, ['failed'], 'publishing', 'Media id supplied manually; verifying', { media_id: info.id, error: null, publish_started_at: p.publish_started_at || now() });
    enqueue(id);
  }

  // ---------- scheduler hooks ----------
  /** Called every tick and at boot. Idempotent. */
  function tick() {
    const t = now();
    const grace = settings.get('missed_grace_min') * 60000;
    if (settings.get('live_confirmed_at')) {
      for (const p of db.prepare("SELECT id, scheduled_at, next_check_at, step FROM posts WHERE status='scheduled' AND scheduled_at<=? AND (step IS NOT ? OR next_check_at IS NULL OR next_check_at<=?) ORDER BY scheduled_at").all(t, WAIT_STEP, t)) {
        const waited = !!p.next_check_at && p.step === WAIT_STEP;
        if (t - p.scheduled_at > grace && settings.get('missed_policy') === 'fail' && !waited) { // a post that waited for a limit was on time
          claim(p.id, ['scheduled'], 'failed', `Missed its schedule by ${Math.round((t - p.scheduled_at) / 60000)} min while the app was not running (policy: fail)`, { error: JSON.stringify({ message: 'Missed schedule', kind: 'missed', at: t }) });
        } else if (claim(p.id, ['scheduled'], 'validating', waited ? 'Waiting is over; trying again' : t - p.scheduled_at > 90000 ? `Publishing late (scheduled ${new Date(p.scheduled_at).toISOString()})` : 'Scheduled time reached', { error: null, next_check_at: null, step: null })) {
          autoRuns.add(p.id);
          enqueue(p.id);
        }
      }
    }
    for (const p of db.prepare(`SELECT id FROM posts WHERE status IN (${ACTIVE.map(() => '?').join(',')}) AND (next_check_at IS NULL OR next_check_at<=?)`).all(...ACTIVE, t)) enqueue(p.id);
  }
  /** After a restart, resume anything that was mid-flight. */
  function recover() {
    for (const p of db.prepare(`SELECT id FROM posts WHERE status IN (${ACTIVE.map(() => '?').join(',')})`).all(...ACTIVE)) enqueue(p.id);
  }

  return { get, createDraft, edit, schedule, publishNow, verifyUpload, cancel, toDraft, duplicate, remove, retry, markPublished, tick, recover, enqueue, idle };
}
