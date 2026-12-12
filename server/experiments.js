// A/B experiments: several Reel variations share a caption, cover and time, and are compared at fixed ages
// (1, 6, 24 and 48 hours after publishing) using only the numbers Meta actually returned for them.
import crypto from 'node:crypto';
import { METRICS, readInsights, refreshInsights } from './insights.js';
import { UserError } from './publisher.js';
import { log } from './redact.js';

const MIN = 60e3, HOUR = 3600e3;
export const CHECKPOINTS = [1, 6, 24, 48]; // hours after publishing
export const MAX_VARIANTS = 6;
const EDITABLE = ['draft', 'scheduled', 'failed', 'canceled'];
// A reading is only a fair 1 h / 6 h / 24 h / 48 h number if it was taken close to that age; otherwise the checkpoint is recorded as missed.
const tolerance = (h) => Math.max(15 * MIN, h * HOUR * 0.25);

const pct = (a, b) => (a == null || !b ? null : (a / b) * 100);
const n0 = (v) => new Intl.NumberFormat('en-US').format(Math.round(v));
const skipPct = (v) => (v <= 1 ? v * 100 : v); // Meta does not say whether this arrives as 0-1 or 0-100
/** What can be compared. Each is computed from the metrics Meta returned, never filled in. */
export const COMPARE = {
  views: { label: 'Views', get: (m) => m.views, fmt: n0 },
  reach: { label: 'Reach', get: (m) => m.reach, fmt: n0 },
  engagement: { label: 'Interactions per 100 views', get: (m) => pct(m.total_interactions, m.views), fmt: (v) => v.toFixed(1) },
  shares_rate: { label: 'Shares per 100 views', get: (m) => pct(m.shares, m.views), fmt: (v) => v.toFixed(2) },
  saves_rate: { label: 'Saves per 100 views', get: (m) => pct(m.saved, m.views), fmt: (v) => v.toFixed(2) },
  watch_time: { label: 'Average watch time', get: (m) => m.ig_reels_avg_watch_time, fmt: (v) => `${(v / 1000).toFixed(1)} s` },
  skip_rate: { label: 'Skip rate', get: (m) => m.reels_skip_rate, fmt: (v) => `${skipPct(v).toFixed(1)}%`, lowIsBetter: true },
};
// shortcut: these thresholds are plain rules of thumb for "clear / slight / too close", not a significance test; revisit if Instazap ever gets enough volume to run one.
const CLEAR = { margin: 0.15, views: 100 }, LEAN = { margin: 0.05, views: 30 };

/**
 * Pure: which variation leads, and why, from stored snapshots.
 * variants: [{ label, publishedAt, snaps: { [hours]: { metrics, missed, takenAt, dueAt } } }]
 */
export function analyze(primary, variants) {
  const P = COMPARE[primary] || COMPARE.views;
  const live = variants.filter((v) => v.publishedAt);
  if (live.length < 2) return { state: 'waiting', summary: live.length ? 'Waiting for the other variations to publish.' : 'Nothing is published yet.', reasons: [], notes: [] };
  const ok = (v, h) => v.snaps[h] && !v.snaps[h].missed;
  const common = CHECKPOINTS.filter((h) => live.every((v) => ok(v, h)));
  if (!common.length) {
    const next = CHECKPOINTS.find((h) => live.some((v) => !v.snaps[h]));
    return { state: 'collecting', summary: next ? `Waiting for the ${next} h numbers.` : 'Every checkpoint was missed for at least one variation, so there is no fair comparison.', reasons: [], notes: [] };
  }
  const h = common.at(-1);
  const rows = live.map((v) => {
    const m = v.snaps[h].metrics;
    const values = Object.fromEntries(Object.entries(COMPARE).map(([k, c]) => [k, c.get(m)]));
    return { label: v.label, metrics: m, value: P.get(m), values, display: Object.fromEntries(Object.entries(values).map(([k, x]) => [k, x == null ? null : COMPARE[k].fmt(x)])) };
  });
  const have = rows.filter((r) => r.value != null);
  if (have.length < 2) return { state: 'no-data', checkpoint: h, metric: primary, summary: `Instagram returned no ${P.label.toLowerCase()} for ${rows.length - have.length === rows.length ? 'any variation' : 'some variations'} at ${h} h. Pick another metric to compare.`, reasons: [], notes: [], table: rows };
  const best = (a, b) => (P.lowIsBetter ? a.value - b.value : b.value - a.value);
  have.sort(best);
  const [lead, next] = have;
  const gap = (a, b) => (a === b ? 0 : Math.abs(a - b) / Math.max(Math.min(Math.abs(a), Math.abs(b)), 1e-9)); // relative to the smaller of the two
  const margin = gap(lead.value, next.value);
  const minViews = Math.min(...rows.map((r) => r.values.views ?? Infinity));
  const sample = Number.isFinite(minViews) ? minViews : null;
  const confidence = margin >= CLEAR.margin && (sample == null || sample >= CLEAR.views) ? 'clear' : margin >= LEAN.margin && (sample == null || sample >= LEAN.views) ? 'lean' : 'tie';

  const reasons = [];
  const diff = `${lead.value >= next.value ? '+' : '-'}${Math.round(margin * 100)}%`;
  reasons.push(`At ${h} h, ${lead.label} ${P.lowIsBetter ? 'had the lowest' : 'led on'} ${P.label.toLowerCase()}: ${P.fmt(lead.value)} against ${P.fmt(next.value)} for ${next.label} (${diff}).`);
  const ahead = [], behind = [];
  for (const [k, c] of Object.entries(COMPARE)) {
    if (k === primary) continue;
    const a = lead.values[k], b = next.values[k];
    if (a == null || b == null || gap(a, b) < 0.05) continue;
    const better = c.lowIsBetter ? a < b : a > b;
    (better ? ahead : behind).push(`${c.label.toLowerCase()} (${better ? `${c.fmt(a)} vs ${c.fmt(b)}` : `${c.fmt(b)} vs ${c.fmt(a)}`})`); // the one that was ahead is named first
  }
  if (ahead.length) reasons.push(`${lead.label} was also ahead on ${ahead.join(', ')}.`);
  if (behind.length) reasons.push(`${next.label} was ahead on ${behind.join(', ')}.`);
  const earlier = common.filter((x) => x < h);
  if (earlier.length) {
    const who = (x) => { const r = live.map((v) => ({ l: v.label, value: P.get(v.snaps[x].metrics) })).filter((r2) => r2.value != null).sort(best); return r.length > 1 ? r[0].l : null; };
    const leaders = earlier.map((x) => [x, who(x)]).filter(([, l]) => l);
    if (leaders.length && leaders.every(([, l]) => l === lead.label)) reasons.push(`${lead.label} was also in front at ${earlier.join(', ')} h.`);
    else if (leaders.length) reasons.push(`The lead changed over time: ${leaders.map(([x, l]) => `${l} at ${x} h`).join(', ')}, then ${lead.label} at ${h} h.`);
  }
  const notes = [];
  if (confidence === 'tie') notes.push(`The gap is ${Math.round(margin * 100)}%${sample != null && sample < LEAN.views ? ` and the smallest variation has only ${n0(sample)} views` : ''}. Too close to call. Let it run longer before choosing.`);
  else if (confidence === 'lean') notes.push(`A lead, but a small one${sample != null && sample < CLEAR.views ? ` (the smallest variation has ${n0(sample)} views)` : ''}. Treat it as a hint, not a result.`);
  const pubs = live.map((v) => v.publishedAt);
  if (Math.max(...pubs) - Math.min(...pubs) > 10 * MIN) notes.push('The variations were published more than 10 minutes apart, so time of day also differs.');
  const late = live.map((v) => v.snaps[h].takenAt - v.snaps[h].dueAt);
  if (Math.max(...late) - Math.min(...late) > 15 * MIN) notes.push(`The ${h} h readings were taken at different ages (up to ${Math.round(Math.max(...late) / MIN)} min late), which favours the variation measured later.`);
  const gone = Object.entries(COMPARE).filter(([, c]) => rows.every((r) => c.get(r.metrics) == null)).map(([, c]) => c.label.toLowerCase());
  if (gone.length) notes.push(`Instagram returned no ${gone.join(', ')} for these Reels.`);

  const summary = confidence === 'tie' ? `Too close to call at ${h} h.` : `${lead.label} ${confidence === 'clear' ? 'is ahead' : 'is slightly ahead'} on ${P.label.toLowerCase()} at ${h} h.`;
  return { state: 'ready', checkpoint: h, metric: primary, leader: lead.label, confidence, summary, reasons, notes, table: rows };
}

export function createExperiments({ db, settings, publisher, assets, now = Date.now }) {
  const row = (id) => db.prepare('SELECT * FROM experiments WHERE id=?').get(id) || (() => { throw new UserError('Experiment not found'); })();
  const variantRows = (id) => db.prepare(`SELECT v.label, v.caption own_caption, p.* FROM experiment_variants v JOIN posts p ON p.id=v.post_id WHERE v.experiment_id=? ORDER BY v.label`).all(id);
  const snapsOf = (postId) => Object.fromEntries(db.prepare('SELECT * FROM experiment_snapshots WHERE post_id=?').all(postId)
    .map((s) => [s.hours, { takenAt: s.taken_at, dueAt: s.due_at, missed: !!s.missed, metrics: JSON.parse(s.metrics) }]));
  const notes = new Map(); // experiment id -> why numbers could not be fetched, shown next to the table
  const retryAfter = new Map(); // post id -> do not ask Instagram again before this

  function create(f = {}) {
    const name = String(f.name ?? '').trim();
    if (!name || name.length > 80) throw new UserError('Give the experiment a name (up to 80 characters).');
    const ids = f.assetIds;
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > MAX_VARIANTS) throw new UserError(`An experiment needs 2 to ${MAX_VARIANTS} videos.`);
    if (new Set(ids).size !== ids.length) throw new UserError('Each variation needs its own video.');
    if (ids.some((a) => assets.get(a)?.kind !== 'video')) throw new UserError('Unknown video.');
    const kind = f.kind ?? (settings.get('default_trial') ? 'trial' : 'reel');
    if (!['trial', 'reel'].includes(kind)) throw new UserError('kind must be "trial" or "reel"');
    const graduation = f.graduation ?? settings.get('default_graduation');
    const primary = f.primaryMetric ?? 'views';
    if (!COMPARE[primary]) throw new UserError(`Compare on one of: ${Object.keys(COMPARE).join(', ')}`);
    const stagger = Number(f.staggerMin ?? 0);
    if (!Number.isInteger(stagger) || stagger < 0 || stagger > 1440) throw new UserError('The gap between variations is 0 to 1440 minutes.');
    const caption = String(f.caption ?? '');
    const made = [];
    try {
      ids.forEach((assetId, i) => {
        const own = String(f.captions?.[i] ?? '').trim();
        made.push({ own, post: publisher.createDraft({ asset_id: assetId, caption: own || caption, kind, graduation, cover_asset_id: f.coverAssetId || null, share_to_feed: kind === 'reel' && !!f.shareToFeed }) });
      });
    } catch (e) { made.forEach((m) => publisher.remove(m.post.id)); throw e; }
    const id = crypto.randomUUID();
    db.prepare('INSERT INTO experiments(id,name,kind,graduation,caption,cover_asset_id,stagger_min,primary_metric,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(id, name, kind, graduation, caption, f.coverAssetId || null, stagger, primary, now());
    made.forEach((m, i) => db.prepare('INSERT INTO experiment_variants(experiment_id,post_id,label,caption) VALUES(?,?,?,?)').run(id, m.post.id, String.fromCharCode(65 + i), m.own || null));
    return get(id);
  }

  /** Shared settings change for every variation that has not started publishing; a variation with its own caption keeps it. */
  function edit(id, f = {}) {
    const ex = row(id), vs = variantRows(id);
    const content = ['caption', 'coverAssetId', 'kind', 'graduation'].filter((k) => k in f);
    if (content.length && vs.some((v) => !EDITABLE.includes(v.status))) throw new UserError('A variation has already started publishing, so the shared content can no longer change. Start a new experiment instead.');
    const next = { ...ex };
    if ('name' in f) { next.name = String(f.name).trim(); if (!next.name || next.name.length > 80) throw new UserError('Give the experiment a name (up to 80 characters).'); }
    if ('primaryMetric' in f) { if (!COMPARE[f.primaryMetric]) throw new UserError('Unknown comparison metric.'); next.primary_metric = f.primaryMetric; }
    if ('staggerMin' in f) { if (!Number.isInteger(f.staggerMin) || f.staggerMin < 0 || f.staggerMin > 1440) throw new UserError('The gap between variations is 0 to 1440 minutes.'); next.stagger_min = f.staggerMin; }
    for (const v of vs) {
      const p = {};
      if ('caption' in f && !v.own_caption) p.caption = String(f.caption);
      if ('coverAssetId' in f) p.cover_asset_id = f.coverAssetId || null;
      if ('kind' in f) p.kind = f.kind;
      if ('graduation' in f) p.graduation = f.graduation;
      if (Object.keys(p).length) publisher.edit(v.id, p);
    }
    if ('caption' in f) next.caption = String(f.caption);
    if ('coverAssetId' in f) next.cover_asset_id = f.coverAssetId || null;
    if ('kind' in f) next.kind = f.kind;
    if ('graduation' in f) next.graduation = f.graduation;
    db.prepare('UPDATE experiments SET name=?, caption=?, cover_asset_id=?, kind=?, graduation=?, primary_metric=?, stagger_min=? WHERE id=?')
      .run(next.name, next.caption, next.cover_asset_id, next.kind, next.graduation, next.primary_metric, next.stagger_min, id);
    return get(id);
  }

  /** All variations share one start time (optionally staggered). If one cannot be scheduled, the others are put back as they were. */
  function schedule(id, at, { confirm } = {}) {
    const ex = row(id);
    if (ex.canceled_at) throw new UserError('This experiment was canceled.');
    const vs = variantRows(id);
    const movable = vs.filter((v) => EDITABLE.includes(v.status));
    if (!movable.length) throw new UserError('Every variation has already started publishing.');
    const done = [];
    try {
      for (const v of movable) {
        const prev = { id: v.id, status: v.status, at: v.scheduled_at };
        publisher.schedule(v.id, at + vs.indexOf(v) * ex.stagger_min * MIN, { confirm });
        done.push(prev);
      }
    } catch (e) {
      for (const d of done.reverse()) { try { if (d.status === 'scheduled' && d.at > now() + 30e3) publisher.schedule(d.id, d.at, { confirm: 'PUBLISH' }); else publisher.toDraft(d.id); } catch { /* best effort */ } }
      throw e;
    }
    db.prepare('UPDATE experiments SET scheduled_at=? WHERE id=?').run(at, id);
    return get(id);
  }

  function cancel(id) {
    row(id);
    for (const v of variantRows(id)) if (v.status === 'scheduled') publisher.cancel(v.id);
    db.prepare('UPDATE experiments SET canceled_at=? WHERE id=?').run(now(), id);
    return get(id);
  }

  function remove(id) {
    row(id);
    const vs = variantRows(id);
    if (vs.some((v) => !['draft', 'canceled', 'failed', 'scheduled'].includes(v.status))) throw new UserError('A variation is publishing or already on Instagram. Cancel the experiment instead; its results stay.');
    for (const v of vs) { if (v.status === 'scheduled') publisher.cancel(v.id); publisher.remove(v.id); }
    for (const t of ['experiment_variants', 'experiments']) db.prepare(`DELETE FROM ${t} WHERE ${t === 'experiments' ? 'id' : 'experiment_id'}=?`).run(id);
    db.prepare('DELETE FROM experiment_snapshots WHERE post_id NOT IN (SELECT post_id FROM experiment_variants)').run();
  }

  function statusOf(ex, vs) {
    if (ex.canceled_at) return 'canceled';
    const st = vs.map((v) => v.status);
    if (st.every((s) => s === 'draft')) return 'draft';
    if (st.some((s) => s === 'failed')) return 'attention';
    if (st.every((s) => s === 'published')) return vs.every((v) => CHECKPOINTS.every((h) => v.snaps[h])) ? 'complete' : 'measuring';
    return st.some((s) => s === 'published') ? 'running' : 'scheduled';
  }

  function get(id) {
    const ex = row(id);
    const vs = variantRows(id).map((v) => ({ ...v, snaps: snapsOf(v.id) }));
    const P = COMPARE[ex.primary_metric];
    const series = (v) => Object.fromEntries(CHECKPOINTS.map((h) => {
      const s = v.snaps[h], dueAt = v.published_at ? v.published_at + h * HOUR : null;
      if (!s) return [h, { state: 'pending', dueAt }];
      if (s.missed) return [h, { state: 'missed', dueAt }];
      const x = P.get(s.metrics);
      return [h, x == null ? { state: 'na' } : { state: 'ok', value: x, text: P.fmt(x) }];
    }));
    const variants = vs.map((v) => ({ label: v.label, postId: v.id, status: v.status, caption: v.caption, ownCaption: !!v.own_caption, scheduledAt: v.scheduled_at, publishedAt: v.published_at, mediaId: v.media_id, permalink: v.permalink, snaps: v.snaps, series: series(v) }));
    return {
      id, name: ex.name, kind: ex.kind, graduation: ex.graduation, caption: ex.caption, coverAssetId: ex.cover_asset_id, scheduledAt: ex.scheduled_at, staggerMin: ex.stagger_min,
      primaryMetric: ex.primary_metric, canceledAt: ex.canceled_at, createdAt: ex.created_at, status: statusOf(ex, vs), variants, note: notes.get(id) || null,
      checkpoints: CHECKPOINTS, analysis: analyze(ex.primary_metric, variants),
    };
  }
  const list = () => db.prepare('SELECT id FROM experiments ORDER BY created_at DESC').all().map((r) => get(r.id));
  const ofPost = (postId) => db.prepare('SELECT e.id, e.name, v.label FROM experiment_variants v JOIN experiments e ON e.id=v.experiment_id WHERE v.post_id=?').get(postId) || null;

  /**
   * Take the numbers for every checkpoint that has come due. A reading is stored only when it was taken close to that age;
   * a checkpoint the app slept through is recorded as missed rather than filled with a later (larger) number.
   */
  let running = null;
  async function collect(meta, opts = {}) {
    if (!meta) return { taken: 0 };
    if (running) { await running.catch(() => {}); if (!opts.force) return { taken: 0 }; } // a button press waits for the background run instead of reporting nothing
    const mine = running = collectNow(meta, opts);
    try { return await mine; } finally { if (running === mine) running = null; }
  }
  async function collectNow(meta, { experimentId = null, force = false }) {
    let taken = 0;
    try {
      const vs = db.prepare(`SELECT v.experiment_id eid, p.id pid, p.media_id mid, p.published_at pub FROM experiment_variants v JOIN posts p ON p.id=v.post_id
        WHERE p.status='published' AND p.media_id IS NOT NULL AND p.media_id NOT IN (SELECT media_id FROM ig_gone) AND p.published_at IS NOT NULL${experimentId ? ' AND v.experiment_id=?' : ''}`).all(...(experimentId ? [experimentId] : []));
      const put = db.prepare('INSERT OR IGNORE INTO experiment_snapshots(post_id,hours,taken_at,due_at,metrics,missed) VALUES(?,?,?,?,?,?)');
      for (const v of vs) {
        const have = new Set(db.prepare('SELECT hours FROM experiment_snapshots WHERE post_id=?').all(v.pid).map((r) => r.hours));
        const due = CHECKPOINTS.filter((h) => !have.has(h) && v.pub + h * HOUR <= now());
        const fresh = due.filter((h) => now() - (v.pub + h * HOUR) <= tolerance(h));
        for (const h of due) if (!fresh.includes(h)) put.run(v.pid, h, now(), v.pub + h * HOUR, '{}', 1);
        if (!fresh.length || (!force && (retryAfter.get(v.pid) || 0) > now())) continue;
        const res = await refreshInsights({ db, meta, mediaId: v.mid, now });
        const ins = readInsights(db, v.mid);
        const metrics = Object.fromEntries(METRICS.map(([k]) => [k, ins[k]?.value ?? null]));
        if (Object.values(metrics).every((x) => x == null)) {
          retryAfter.set(v.pid, now() + 5 * MIN);
          notes.set(v.eid, res.permissionDenied ? 'Instagram refused the numbers: the token lacks the instagram_manage_insights permission (see Analytics for the steps).' : `Instagram returned no numbers yet${ins.views?.error ? `: ${ins.views.error}` : ''}. Instazap will try again.`);
          if (res.haltKind) break; // the same error would hit every other Reel
          continue;
        }
        notes.delete(v.eid);
        for (const h of fresh) { put.run(v.pid, h, now(), v.pub + h * HOUR, JSON.stringify(metrics), 0); taken++; }
      }
    } catch (e) { log('error', 'experiment numbers failed', e); }
    return { taken };
  }

  return { create, edit, schedule, cancel, remove, get, list, ofPost, collect, row };
}
