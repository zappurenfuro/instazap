import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, CHECKPOINTS } from '../server/experiments.js';
import { makeApp, makeFixtures, rawUpload, settle } from './helpers.js';

const HOUR = 3600e3;

// ---------- the comparison itself: pure ----------
const snap = (metrics, extra = {}) => ({ metrics, missed: false, takenAt: 1000, dueAt: 1000, ...extra });
const variant = (label, byHour, publishedAt = 1) => ({ label, publishedAt, snaps: Object.fromEntries(Object.entries(byHour).map(([h, m]) => [h, snap(m)])) });
const full = (views, extra = {}) => ({ views, reach: Math.round(views * 0.8), likes: views / 20, shares: views / 50, saved: views / 100, total_interactions: views / 10, ig_reels_avg_watch_time: 6000, reels_skip_rate: null, ...extra });

test('analyze: a clear leader is named, with the real numbers and the other metrics that agree or disagree', () => {
  const a = variant('A', { 1: full(100), 6: full(500), 24: full(1000, { ig_reels_avg_watch_time: 5000 }) });
  const b = variant('B', { 1: full(80), 6: full(400), 24: full(600, { ig_reels_avg_watch_time: 8000 }) });
  const r = analyze('views', [a, b]);
  assert.equal(r.state, 'ready'); assert.equal(r.checkpoint, 24); assert.equal(r.leader, 'A'); assert.equal(r.confidence, 'clear');
  assert.match(r.reasons[0], /At 24 h, A led on views: 1,000 against 600 for B \(\+67%\)/);
  assert.ok(r.reasons.some((x) => /B was ahead on average watch time \(8\.0 s vs 5\.0 s\)/.test(x)), r.reasons.join('|'));
  assert.ok(r.reasons.some((x) => /A was also in front at 1, 6 h/.test(x)));
  assert.match(r.summary, /A is ahead on views at 24 h/);
});

test('analyze: a small gap or a tiny sample is called too close to call, never a winner', () => {
  assert.equal(analyze('views', [variant('A', { 1: full(1000) }), variant('B', { 1: full(1020) })]).confidence, 'tie');
  const few = analyze('views', [variant('A', { 1: full(20) }), variant('B', { 1: full(10) })]);
  assert.equal(few.confidence, 'tie'); assert.match(few.notes[0], /only 10 views/);
  assert.equal(analyze('views', [variant('A', { 1: full(130) }), variant('B', { 1: full(100) })]).confidence, 'clear');
  assert.equal(analyze('views', [variant('A', { 1: full(106) }), variant('B', { 1: full(100) })]).confidence, 'lean');
});

test('analyze: the lead can change, a missed checkpoint is left out, lower skip rate wins, rates compare per view', () => {
  const flip = analyze('views', [variant('A', { 1: full(50), 6: full(900) }), variant('B', { 1: full(90), 6: full(500) })]);
  assert.match(flip.reasons.join(' '), /The lead changed over time: B at 1 h, then A at 6 h/);
  const missed = analyze('views', [{ ...variant('A', { 1: full(100), 24: full(900) }), snaps: { 1: snap(full(100)), 6: { missed: true, metrics: {} }, 24: snap(full(900)) } }, variant('B', { 1: full(90), 6: full(400), 24: full(500) })]);
  assert.equal(missed.checkpoint, 24); assert.doesNotMatch(missed.reasons.join(' '), /6 h/);
  const skip = analyze('skip_rate', [variant('A', { 24: full(500, { reels_skip_rate: 0.3 }) }), variant('B', { 24: full(500, { reels_skip_rate: 0.5 }) })]);
  assert.equal(skip.leader, 'A'); assert.match(skip.reasons[0], /lowest skip rate: 30\.0% against 50\.0%/);
  const rate = analyze('engagement', [variant('A', { 24: full(1000, { total_interactions: 50 }) }), variant('B', { 24: full(500, { total_interactions: 40 }) })]);
  assert.equal(rate.leader, 'B'); assert.match(rate.reasons[0], /8\.0 against 5\.0/);
});

test('analyze: says plainly when there is nothing to compare, instead of guessing', () => {
  assert.equal(analyze('views', [variant('A', {}, null), variant('B', {}, null)]).state, 'waiting');
  assert.equal(analyze('views', [variant('A', {}), variant('B', {})]).state, 'collecting');
  const none = analyze('reach', [variant('A', { 1: full(100, { reach: null }) }), variant('B', { 1: full(90, { reach: null }) })]);
  assert.equal(none.state, 'no-data'); assert.match(none.summary, /no reach/i);
  const timing = analyze('views', [variant('A', { 1: full(500) }), variant('B', { 1: full(300) })].map((v, i) => ({ ...v, publishedAt: 1 + i * 30 * 60e3 })));
  assert.match(timing.notes.join(' '), /more than 10 minutes apart/);
});

// ---------- the whole thing against the mock Instagram ----------
async function setup(extra = {}) {
  const clock = { off: 0, get t() { return Date.now() + this.off; }, set t(v) { this.off = v - Date.now(); } };
  const t = await makeApp({ appOpts: { now: () => clock.t } });
  t.connect(); t.app.settings.set('live_confirmed_at', Date.now());
  const ids = [];
  for (let i = 0; i < (extra.videos ?? 2); i++) ids.push((await rawUpload(t, makeFixtures().good)).body.id);
  const create = (body = {}) => t.api('POST', '/api/experiments', { name: 'Hook test', assetIds: ids, caption: 'Same caption #blender', kind: 'trial', ...body });
  return { t, clock, ids, create };
}
/** Publish every variation now and return their media ids. */
async function publishAll(t, ex) {
  const s = await t.api('POST', `/api/experiments/${ex.id}/schedule`, { at: Date.now() + 3600e3 });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  for (const v of ex.variants) t.app.db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(Date.now() - 1000, v.postId);
  const media = [];
  for (const v of ex.variants) { t.app.tick(); media.push((await settle(t, v.postId, ['published'])).media_id); }
  return media;
}

test('experiment: variations share caption, cover and time (staggered), and run as Trial Reels', async () => {
  const { t, create } = await setup();
  const r = await create({ staggerMin: 10 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ex = r.body.experiment;
  assert.deepEqual(ex.variants.map((v) => v.label), ['A', 'B']); assert.equal(ex.status, 'draft');
  assert.ok(ex.variants.every((v) => v.post.kind === 'trial' && v.post.caption === 'Same caption #blender' && v.post.experiment.label === v.label));
  const at = Date.now() + 2 * HOUR;
  const s = await t.api('POST', `/api/experiments/${ex.id}/schedule`, { at });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual(s.body.experiment.variants.map((v) => v.post.scheduledAt), [at, at + 10 * 60e3]); assert.equal(s.body.experiment.status, 'scheduled');
  await t.close();
});

test('experiment: regular Reels work too, with a caption of their own for one variation, and shared edits keep it', async () => {
  const { t, create } = await setup();
  const ex = (await create({ kind: 'reel', captions: ['', 'Only B says this'] })).body.experiment;
  assert.ok(ex.variants.every((v) => v.post.kind === 'reel'));
  assert.deepEqual(ex.variants.map((v) => v.post.caption), ['Same caption #blender', 'Only B says this']);
  const e = await t.api('PATCH', `/api/experiments/${ex.id}`, { caption: 'New shared caption', primaryMetric: 'reach' });
  assert.deepEqual(e.body.experiment.variants.map((v) => v.post.caption), ['New shared caption', 'Only B says this']); assert.equal(e.body.experiment.primaryMetric, 'reach');
  const kind = await t.api('PATCH', `/api/experiments/${ex.id}`, { kind: 'trial', graduation: 'SS_PERFORMANCE' });
  assert.ok(kind.body.experiment.variants.every((v) => v.post.kind === 'trial' && v.post.graduation === 'SS_PERFORMANCE'));
  await t.close();
});

test('experiment: numbers are taken at 1, 6, 24 and 48 h, and the winner is explained from them', async () => {
  const { t, clock, create } = await setup();
  const ex = (await create({ primaryMetric: 'views' })).body.experiment;
  const [ma, mb] = await publishAll(t, ex);
  const refresh = async () => (await t.api('POST', `/api/experiments/${ex.id}/refresh`, {})).body.experiment;
  const at = clock.t;
  t.meta.state.insights = { [ma]: { views: 900, reach: 700, total_interactions: 90, shares: 18, saved: 9, likes: 45, ig_reels_avg_watch_time: 6000 }, [mb]: { views: 500, reach: 420, total_interactions: 60, shares: 5, saved: 5, likes: 30, ig_reels_avg_watch_time: 7000 } };

  let e = await refresh();
  assert.deepEqual(e.variants.map((v) => Object.keys(v.snaps)), [[], []], 'nothing is due before an hour has passed');
  assert.equal(e.analysis.state, 'collecting');
  for (const h of CHECKPOINTS) {
    clock.t = at + h * HOUR + 2 * 60e3;
    e = await refresh();
    assert.ok(e.variants.every((v) => v.snaps[h] && !v.snaps[h].missed), `${h} h taken for both`);
  }
  assert.equal(e.status, 'complete');
  assert.equal(e.analysis.state, 'ready'); assert.equal(e.analysis.checkpoint, 48); assert.equal(e.analysis.leader, 'A'); assert.equal(e.analysis.confidence, 'clear');
  assert.match(e.analysis.reasons[0], /900 against 500 for B/);
  assert.match(e.analysis.reasons.join(' '), /B was ahead on .*average watch time \(7\.0 s vs 6\.0 s\)/);
  const again = await refresh(); assert.equal(Object.keys(again.variants[0].snaps).length, 4, 'a checkpoint is never taken twice');
  await t.close();
});

test('experiment: a checkpoint the app slept through is recorded as missed, never filled with a later, bigger number', async () => {
  const { t, clock, create } = await setup();
  const ex = (await create()).body.experiment;
  await publishAll(t, ex);
  clock.t += 49 * HOUR + 60e3;
  const e = (await t.api('POST', `/api/experiments/${ex.id}/refresh`, {})).body.experiment;
  for (const v of e.variants) { assert.deepEqual([1, 6, 24].map((h) => v.snaps[h].missed), [true, true, true]); assert.equal(v.snaps[48].missed, false); }
  assert.equal(e.analysis.checkpoint, 48);
  await t.close();
});

test('experiment: when Instagram refuses the numbers nothing is stored and the page says why', async () => {
  const { t, clock, create } = await setup();
  const ex = (await create()).body.experiment;
  await publishAll(t, ex);
  t.meta.state.insightsPermission = false; clock.t += HOUR + 60e3;
  const e = (await t.api('POST', `/api/experiments/${ex.id}/refresh`, {})).body.experiment;
  assert.ok(e.variants.every((v) => !v.snaps[1])); assert.match(e.note, /instagram_manage_insights/);
  t.meta.state.insightsPermission = true;
  const ok = (await t.api('POST', `/api/experiments/${ex.id}/refresh`, {})).body.experiment;
  assert.ok(ok.variants.every((v) => v.snaps[1])); assert.equal(ok.note, null);
  await t.close();
});

test('experiment: cannot be created with fewer than two different videos or an unknown metric; cannot be edited once publishing', async () => {
  const { t, ids, create } = await setup();
  assert.equal((await create({ assetIds: [ids[0]] })).status, 400);
  assert.equal((await create({ assetIds: [ids[0], ids[0]] })).status, 400);
  assert.equal((await create({ primaryMetric: 'vibes' })).status, 400);
  assert.equal((await create({ name: '  ' })).status, 400);
  const ex = (await create()).body.experiment;
  await publishAll(t, ex);
  assert.equal((await t.api('PATCH', `/api/experiments/${ex.id}`, { caption: 'too late' })).status, 400);
  assert.equal((await t.api('PATCH', `/api/experiments/${ex.id}`, { primaryMetric: 'reach' })).status, 200, 'the comparison metric can change any time');
  assert.equal((await t.api('DELETE', `/api/experiments/${ex.id}`)).status, 400, 'a published experiment is kept');
  await t.close();
});

test('experiment: scheduling needs the live confirmation first and leaves every variation untouched when refused; cancel and delete clean up', async () => {
  const { t, create } = await setup();
  t.app.settings.set('live_confirmed_at', 0);
  const ex = (await create()).body.experiment;
  const s = await t.api('POST', `/api/experiments/${ex.id}/schedule`, { at: Date.now() + HOUR });
  assert.equal(s.status, 409);
  assert.ok((await t.api('GET', `/api/experiments/${ex.id}`)).body.experiment.variants.every((v) => v.status === 'draft'));
  const ok = await t.api('POST', `/api/experiments/${ex.id}/schedule`, { at: Date.now() + HOUR, confirm: 'PUBLISH' });
  assert.equal(ok.status, 200);
  const c = await t.api('POST', `/api/experiments/${ex.id}/cancel`);
  assert.equal(c.body.experiment.status, 'canceled'); assert.ok(c.body.experiment.variants.every((v) => v.status === 'canceled'));
  assert.equal((await t.api('DELETE', `/api/experiments/${ex.id}`)).status, 200);
  assert.equal((await t.api('GET', '/api/experiments')).body.experiments.length, 0);
  assert.equal(t.app.db.prepare('SELECT COUNT(*) c FROM posts').get().c, 0, 'its drafts went with it');
  await t.close();
});
