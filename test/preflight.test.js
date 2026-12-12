import assert from 'node:assert/strict';
import test from 'node:test';
import { createPreflight } from '../server/preflight.js';
import { makeApp, makeFixtures, rawUpload, settle } from './helpers.js';

const HOUR = 3600e3;
/** An app on a clock the test can move. The mock Instagram stamps posts with real time, so "later" is clock + hours. */
async function setup({ upload = 'good', ...opts } = {}) {
  const clock = { off: 0, get t() { return Date.now() + this.off; }, set t(v) { this.off = v - Date.now(); } }; // keeps running, can jump ahead
  const t = await makeApp({ ...opts, appOpts: { now: () => clock.t } });
  t.connect();
  t.app.settings.set('live_confirmed_at', Date.now());
  const up = await rawUpload(t, makeFixtures()[upload]);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const mk = (extra = {}) => t.app.publisher.createDraft({ asset_id: up.body.id, caption: `Hello #blender ${Math.random()}`, ...extra });
  const due = (id) => { t.app.db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(clock.t - 1000, id); }; // fast-forward the 45 s minimum lead
  return { t, clock, mk, due, assetId: up.body.id };
}
const publishes = (t) => t.meta.state.requests.filter((r) => r.path.endsWith('/media_publish'));
const item = (r, id) => r.items.find((i) => i.id === id);

test('preflight: a healthy post passes every check and says so per check', async () => {
  const { t, mk } = await setup();
  const r = await t.app.preflight.run(mk().id, { phase: 'schedule', at: Date.now() + 3600e3 });
  assert.equal(r.ok, true);
  for (const id of ['credentials', 'quota', 'content', 'video', 'storage', 'scheduler', 'duplicate']) assert.equal(item(r, id)?.status, 'pass', `${id}: ${item(r, id)?.detail}`);
  assert.match(item(r, 'quota').detail, /of 100 left/);
  assert.equal(item(r, 'trial_cap').status, 'pass'); // the default post is a Trial Reel
  await t.close();
});

test('preflight: credentials, caption, disk space and the scheduler heartbeat each fail or warn on their own', async () => {
  const { t, mk } = await setup();
  const p = mk();
  t.meta.state.token = 'something-else'; // Meta now rejects the stored token
  const bad = await t.app.preflight.run(p.id, { phase: 'publish' });
  assert.equal(bad.ok, false); assert.equal(item(bad, 'credentials').kind, 'auth'); assert.equal(bad.retryAt, null, 'a rejected token is not worth waiting for');
  t.meta.state.token = 'EAAmocktokenmocktokenmocktoken';

  t.app.db.prepare('UPDATE posts SET caption=? WHERE id=?').run('x'.repeat(2300), p.id);
  assert.match(item(await t.app.preflight.run(p.id), 'content').detail, /2200/);
  t.app.db.prepare('UPDATE posts SET caption=? WHERE id=?').run('fine', p.id);

  t.app.settings.set('scheduler_heartbeat', 0);
  const asleep = item(await t.app.preflight.run(p.id, { phase: 'schedule' }), 'scheduler');
  assert.equal(asleep.status, 'warn'); assert.match(asleep.detail, /not running/);

  const low = createPreflight({ db: t.app.db, settings: t.app.settings, assets: t.app.ctx.assets, dirs: t.app.ctx.dirs, statfs: () => ({ bavail: 10, bsize: 1e6 }) });
  assert.equal(item(await low.run(p.id, { remote: false }), 'storage').status, 'fail');
  await t.close();
});

test('preflight: when scheduling, a full quota is a warning; when publishing it is a wait with a retry time', async () => {
  const { t, mk } = await setup();
  const p = mk();
  t.meta.state.quotaTotal = 0;
  const early = await t.app.preflight.run(p.id, { phase: 'schedule', at: Date.now() + HOUR });
  assert.equal(early.ok, true); assert.equal(item(early, 'quota').status, 'warn');
  const late = await t.app.preflight.run(p.id, { phase: 'publish' });
  assert.equal(late.ok, false); assert.ok(late.retryAt > Date.now(), 'a temporary failure says when to try again');
  await t.close();
});

test('scheduled post that hits a full quota waits instead of failing, then publishes by itself once there is room', async () => {
  const { t, clock, mk, due } = await setup();
  const p = mk({ kind: 'reel' });
  t.app.publisher.schedule(p.id, Date.now() + 3600e3);
  t.meta.state.quotaTotal = 0;
  due(p.id); t.app.tick(); await t.app.publisher.idle();
  const waiting = t.app.publisher.get(p.id);
  assert.equal(waiting.status, 'scheduled'); assert.ok(waiting.next_check_at > clock.t); assert.match(waiting.step, /Waiting/);
  assert.equal(t.meta.state.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/media')).length, 0, 'nothing was uploaded while waiting');
  t.app.tick(); await t.app.publisher.idle();
  assert.equal(t.app.publisher.get(p.id).status, 'scheduled', 'the wait is respected on the next tick');

  t.meta.state.quotaTotal = 100; clock.t += 31 * 60e3;
  t.app.tick();
  const done = await settle(t, p.id, ['published', 'failed']);
  assert.equal(done.status, 'published'); assert.equal(publishes(t).length, 1);
  await t.close();
});

test('a post started by hand does not wait: it fails at once with the reason', async () => {
  const { t, mk } = await setup();
  t.meta.state.quotaTotal = 0;
  const p = mk({ kind: 'reel' });
  t.app.publisher.publishNow(p.id);
  const done = await settle(t, p.id, ['failed']);
  assert.match(JSON.parse(done.error).message, /quota exhausted/i);
  await t.close();
});

test('Trial Reel cap: Meta refuses once, the cap is learned, the scheduled post waits for a slot and then goes out', async () => {
  const { t, clock, mk, due } = await setup();
  for (let i = 0; i < 2; i++) { const a = mk(); t.app.publisher.publishNow(a.id); await settle(t, a.id, ['published']); } // two Trial Reels in the last 24 h
  const p = mk();
  t.app.publisher.schedule(p.id, Date.now() + 3600e3);
  t.meta.state.publishMode = 'trial-limit';
  due(p.id); t.app.tick();
  await settle(t, p.id, ['scheduled']);
  const waiting = t.app.publisher.get(p.id);
  assert.equal(waiting.status, 'scheduled'); assert.ok(waiting.next_check_at > clock.t + 20 * HOUR, 'waits for the oldest Trial Reel to age out');
  assert.equal(t.app.settings.get('trial_cap_observed'), 2);
  assert.equal(publishes(t).length, 3, 'one refused attempt, not a retry storm');
  assert.ok(waiting.container_id, 'the processed video is kept for the next attempt');

  // Before the slot opens, the preflight alone now stops it without asking Meta again.
  clock.t = waiting.next_check_at - 5 * 60e3; t.app.db.prepare('UPDATE posts SET next_check_at=? WHERE id=?').run(clock.t - 1, p.id);
  t.meta.state.publishMode = 'ok'; t.app.tick(); await t.app.publisher.idle();
  assert.equal(t.app.publisher.get(p.id).status, 'scheduled'); assert.equal(publishes(t).length, 3);

  clock.t += 25 * HOUR; t.app.db.prepare('UPDATE posts SET next_check_at=? WHERE id=?').run(clock.t - 1, p.id);
  t.app.tick();
  const done = await settle(t, p.id, ['published', 'failed']);
  assert.equal(done.status, 'published'); assert.equal(publishes(t).length, 4);
  await t.close();
});

test('waiting has a limit: after six hours past its time the post fails and says it gave up', async () => {
  const { t, clock, mk, due } = await setup();
  const p = mk({ kind: 'reel' });
  t.app.publisher.schedule(p.id, Date.now() + 3600e3);
  t.meta.state.quotaTotal = 0;
  due(p.id); t.app.tick(); await t.app.publisher.idle();
  assert.equal(t.app.publisher.get(p.id).status, 'scheduled');
  clock.t += 7 * HOUR; t.app.db.prepare('UPDATE posts SET next_check_at=? WHERE id=?').run(clock.t - 1, p.id);
  t.app.tick();
  const done = await settle(t, p.id, ['failed']);
  assert.match(JSON.parse(done.error).message, /Gave up waiting/);
  await t.close();
});

test('duplicate guard: the same video, caption and type is not published twice, but a changed caption is', async () => {
  const { t, mk } = await setup();
  const a = mk({ caption: 'same words', kind: 'reel' });
  t.app.publisher.publishNow(a.id); await settle(t, a.id, ['published']);
  const twin = mk({ caption: 'same words', kind: 'reel' });
  const warn = item(await t.app.preflight.run(twin.id, { phase: 'schedule' }), 'duplicate');
  assert.equal(warn.status, 'warn');
  t.app.publisher.publishNow(twin.id);
  const done = await settle(t, twin.id, ['failed']);
  assert.match(JSON.parse(done.error).message, /already|published/i); assert.equal(publishes(t).length, 1);
  const changed = mk({ caption: 'other words', kind: 'reel' });
  t.app.publisher.publishNow(changed.id); assert.equal((await settle(t, changed.id, ['published'])).status, 'published');
  assert.equal((await t.app.preflight.run(a.id, { phase: 'publish' })).blocking[0].kind, 'duplicate', 'a post already on Instagram is never sent again');
  await t.close();
});

test('duplicate guard: the same file uploaded twice is still the same video', async () => {
  const { t, mk } = await setup();
  const again = await rawUpload(t, makeFixtures().good);
  assert.notEqual(again.body.id, t.app.db.prepare('SELECT asset_id FROM posts LIMIT 1').get()?.asset_id);
  const a = mk({ caption: 'one file, two uploads', kind: 'reel' });
  const b = t.app.publisher.createDraft({ asset_id: again.body.id, caption: 'one file, two uploads', kind: 'reel' });
  assert.notEqual(a.asset_id, b.asset_id);
  t.app.publisher.publishNow(a.id); await settle(t, a.id, ['published']);
  assert.equal(item(await t.app.preflight.run(b.id, { phase: 'schedule' }), 'duplicate').status, 'warn');
  t.app.publisher.publishNow(b.id);
  await settle(t, b.id, ['failed']); assert.equal(publishes(t).length, 1);
  await t.close();
});

test('a scheduled post with a leftover next_check_at from an older version still publishes and follows the missed policy', async () => {
  const { t, clock, mk } = await setup();
  const p = mk({ kind: 'reel' });
  t.app.publisher.schedule(p.id, clock.t + 3600e3, { confirm: 'PUBLISH' });
  assert.equal(t.api && (await t.api('GET', `/api/posts/${p.id}`)).body.post.waitingUntil, null);
  t.app.db.prepare('UPDATE posts SET next_check_at=?, step=NULL WHERE id=?').run(clock.t + 90 * 60e3, p.id); // the shape an old release could leave
  assert.equal((await t.api('GET', `/api/posts/${p.id}`)).body.post.waitingUntil, null, 'not shown as waiting');
  clock.t += 3600e3 + 1000; t.app.tick();
  assert.equal((await settle(t, p.id, ['published'])).status, 'published');
  const q = mk({ kind: 'reel' });
  t.app.publisher.schedule(q.id, clock.t + 3600e3, { confirm: 'PUBLISH' });
  t.app.db.prepare('UPDATE posts SET next_check_at=?, step=NULL WHERE id=?').run(clock.t + 90 * 60e3, q.id);
  t.app.settings.set('missed_policy', 'fail');
  clock.t += 5 * 3600e3; t.app.tick();
  assert.equal(t.app.publisher.get(q.id).status, 'failed', 'a stale value does not excuse a missed schedule');
  await t.close();
});

test('the Overview polling the general check does not ask Meta every time', async () => {
  const { t } = await setup();
  const calls = () => t.meta.state.requests.length;
  await t.api('GET', '/api/preflight'); const first = calls();
  for (let i = 0; i < 5; i++) await t.api('GET', '/api/preflight');
  assert.equal(calls(), first, 'repeat polls are answered from the recent result');
  await t.close();
});

test('a learned Trial Reel cap is only held for 24 h, because Meta changes it', async () => {
  const { t, clock, mk } = await setup();
  const now = clock.t;
  for (let i = 0; i < 10; i++) t.app.db.prepare("INSERT INTO posts(id,status,kind,caption,asset_id,published_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").run(`old${i}`, 'published', 'trial', `c${i}`, null, now - (20 - i) * HOUR, now, now);
  assert.equal(t.app.preflight.noteTrialRefusal(), 10);
  const p = mk({ kind: 'trial' });
  assert.equal(item(await t.app.preflight.run(p.id, { phase: 'publish', only: ['trial_cap'] }), 'trial_cap').status, 'fail', 'held back right after the refusal');
  clock.t = now + 25 * HOUR; // nothing published in the window any more, and the refusal is a day old
  t.app.db.prepare("INSERT INTO posts(id,status,kind,caption,asset_id,published_at,created_at,updated_at) VALUES('o2','published','trial','x',NULL,?,?,?)").run(clock.t - HOUR, clock.t, clock.t);
  for (let i = 0; i < 10; i++) t.app.db.prepare("UPDATE posts SET published_at=? WHERE id=?").run(clock.t - (2 + i) * HOUR, `old${i}`);
  const later = item(await t.app.preflight.run(p.id, { phase: 'publish', only: ['trial_cap'] }), 'trial_cap');
  assert.equal(later.status, 'pass', 'a day later Meta decides again: ' + later.detail);
  assert.equal(t.app.preflight.learnedCap(), 0);
  await t.close();
});

test('tunnel: one that is not running is started before publishing, and the report says so', async () => {
  const { t, mk } = await setup();
  assert.equal(t.app.tunnel.url(), null);
  const r = await t.app.preflight.run(mk().id, { phase: 'publish', recover: true });
  assert.equal(item(r, 'tunnel').recovered, true); assert.ok(t.app.tunnel.url());
  t.app.settings.set('tunnel_provider', 'cloudflared'); await t.app.tunnel.stop();
  const none = await t.app.preflight.run(mk().id, { phase: 'schedule' });
  assert.match(item(none, 'tunnel').detail, /cloudflared/); // installed or not, it says which
  await t.close();
});

test('API: scheduling returns the preflight, refuses what can never publish, and a video that needs converting is fine when auto-convert is on', async () => {
  const { t, mk } = await setup({ upload: 'bad' });
  const p = mk();
  let r = await t.api('POST', `/api/posts/${p.id}/schedule`, { at: Date.now() + 3600e3 });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.preflight.items.some((i) => i.id === 'video' && i.status === 'pass' && /re-encoded/.test(i.detail)), 'said, but not a warning');
  t.app.settings.set('auto_convert', false);
  r = await t.api('POST', `/api/posts/${mk().id}/schedule`, { at: Date.now() + 3600e3 });
  assert.equal(r.status, 400); assert.match(r.body.error.message, /re-encoding/);
  const g = await t.api('GET', `/api/preflight?post=${p.id}`);
  assert.equal(g.status, 200); assert.ok(Array.isArray(g.body.items));
  assert.equal((await t.api('GET', '/api/preflight')).body.items.some((i) => i.id === 'video'), false, 'no post, no post checks');
  assert.equal((await t.api('GET', '/api/preflight?post=nope')).status, 404);
  await t.close();
});
