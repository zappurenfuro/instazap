import assert from 'node:assert/strict';
import test from 'node:test';
import { makeApp, makeFixtures, rawUpload, settle, tmpDir } from './helpers.js';

const FUT = () => Date.now() + 3600e3;
async function setup(opts) {
  const t = await makeApp(opts);
  t.connect();
  t.app.settings.set('live_confirmed_at', Date.now()); // most tests are about the pipeline, not the gate
  const up = await rawUpload(t, makeFixtures().good);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  return { t, assetId: up.body.id, mk: (extra = {}) => t.app.publisher.createDraft({ asset_id: up.body.id, caption: 'Hello #blender', ...extra }) };
}
const posts = (t) => t.meta.state.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/media'));
const publishes = (t) => t.meta.state.requests.filter((r) => r.path.endsWith('/media_publish'));

test('Trial Reel: full pipeline publishes once, with trial_params and a confirmed media id', async () => {
  const { t, mk } = await setup();
  const p = mk({ kind: 'trial', graduation: 'MANUAL' });
  t.app.publisher.publishNow(p.id);
  const done = await settle(t, p.id, ['published', 'failed']);
  assert.equal(done.status, 'published', done.error);
  assert.equal(posts(t).length, 1);
  assert.deepEqual(posts(t)[0].body.trial_params, { graduation_strategy: 'MANUAL' });
  assert.match(posts(t)[0].body.video_url, /^http:\/\/127\.0\.0\.1:\d+\/v\/[A-Za-z0-9_-]{43}\.mp4$/);
  assert.equal(publishes(t).length, 1);
  assert.equal(t.meta.state.media.length, 1);
  assert.equal(done.media_id, t.meta.state.media[0].id);
  assert.match(done.permalink, /instagram\.com/);
  assert.equal(t.meta.state.requests.every((r) => r.auth === `Bearer ${t.meta.state.token}`), true);
  assert.equal(t.app.db.prepare('SELECT COUNT(*) c FROM media_links WHERE revoked=0').get().c, 0, 'public links are revoked after ingestion');
  await t.close();
});

test('SS_PERFORMANCE graduation is passed through; regular Reel has no trial_params', async () => {
  const { t, mk } = await setup();
  const a = mk({ kind: 'trial', graduation: 'SS_PERFORMANCE' }), b = mk({ kind: 'reel', share_to_feed: 1 });
  for (const p of [a, b]) { t.app.publisher.publishNow(p.id); await settle(t, p.id, ['published']); }
  assert.deepEqual(posts(t)[0].body.trial_params, { graduation_strategy: 'SS_PERFORMANCE' });
  assert.ok(!('trial_params' in posts(t)[1].body));
  assert.equal(posts(t)[1].body.share_to_feed, true);
  await t.close();
});

test('Trial Reel rejected by Meta: fails with the exact error and NEVER falls back to a regular Reel', async () => {
  const { t, mk } = await setup();
  t.meta.state.rejectTrial = 'Trial reels are not supported for this account';
  const p = mk({ kind: 'trial' });
  t.app.publisher.publishNow(p.id);
  const done = await settle(t, p.id, ['failed', 'published']);
  assert.equal(done.status, 'failed');
  assert.match(JSON.parse(done.error).message, /Trial reels are not supported for this account/);
  assert.equal(posts(t).length, 1, 'exactly one container request');
  assert.ok(posts(t).every((r) => r.body.trial_params), 'no request without trial_params');
  assert.equal(publishes(t).length, 0);
  assert.equal(t.meta.state.media.length, 0);
  await t.close();
});

test('ambiguous publish that DID land: reconciled, never published twice', async () => {
  const { t, mk } = await setup();
  t.meta.state.publishMode = 'ambiguous-landed';
  const p = mk();
  t.app.publisher.publishNow(p.id);
  await settle(t, p.id, ['publishing']);
  t.app.db.prepare('UPDATE posts SET next_check_at=0 WHERE id=?').run(p.id); // skip the 60s cool-down
  const done = await settle(t, p.id, ['published', 'failed']);
  assert.equal(done.status, 'published');
  assert.equal(publishes(t).length, 1, 'media_publish called exactly once');
  assert.equal(t.meta.state.media.length, 1);
  assert.equal(done.media_id, t.meta.state.media[0].id);
  await t.close();
});

test('ambiguous publish that did NOT land: verified absent, then retried exactly once more', async () => {
  const { t, mk } = await setup();
  t.meta.state.publishMode = 'ambiguous-lost';
  const p = mk();
  t.app.publisher.publishNow(p.id);
  await settle(t, p.id, ['publishing']);
  for (let i = 0; i < 4; i++) { t.app.db.prepare('UPDATE posts SET next_check_at=0 WHERE id=?').run(p.id); await new Promise((r) => setTimeout(r, 20)); t.app.tick(); await t.app.publisher.idle(); if (t.app.publisher.get(p.id).status === 'published') break; }
  const done = t.app.publisher.get(p.id);
  assert.equal(done.status, 'published');
  assert.equal(t.meta.state.media.length, 1);
  assert.equal(publishes(t).length, 2);
  await t.close();
});

test('restart mid-processing resumes from the persisted container (no second container, one publish)', async () => {
  const dataDir = tmpDir();
  const mock = (await import('../server/mock-meta.js')).createMockMeta();
  mock.state.processPolls = 3;
  let { t, mk } = await setup({ dataDir, mock });
  const p = mk();
  t.app.publisher.publishNow(p.id);
  await settle(t, p.id, ['processing']);
  const containerId = t.app.publisher.get(p.id).container_id;
  assert.ok(containerId);
  await t.app.stop(); // simulated crash/shutdown while Meta is still processing
  const app2 = (await import('../server/app.js')).createApp({ dataDir, adminPort: 0, publicPort: 0, mockMetaUrl: t.app.ctx.mockMetaUrl, secretsBackend: 'file', tickMs: 3600e3, pollMs: 5, tunnelOpts: { reachRetries: 3, reachDelayMs: 20 } });
  const ports = await app2.start();
  app2.settings.set('public_base_url', `http://127.0.0.1:${ports.publicPort}`);
  const t2 = { app: app2, meta: mock };
  const done = await settle(t2, p.id, ['published', 'failed']);
  assert.equal(done.status, 'published');
  assert.equal(done.container_id, containerId);
  assert.equal(posts(t2).length, 1, 'still exactly one container');
  assert.equal(mock.state.media.length, 1);
  await app2.stop(); await mock.close();
});

test('the first live publish needs explicit confirmation; scheduling does too', async () => {
  const t = await makeApp(); t.connect();
  const up = await rawUpload(t, makeFixtures().good);
  const p = t.app.publisher.createDraft({ asset_id: up.body.id, caption: 'x' });
  assert.throws(() => t.app.publisher.publishNow(p.id), (e) => e.code === 'CONFIRMATION_REQUIRED');
  assert.throws(() => t.app.publisher.schedule(p.id, FUT()), (e) => e.code === 'CONFIRMATION_REQUIRED');
  assert.throws(() => t.app.publisher.publishNow(p.id, { confirm: 'yes' }), (e) => e.code === 'CONFIRMATION_REQUIRED');
  assert.equal(t.meta.state.requests.length, 0, 'nothing was sent to Meta');
  t.app.publisher.schedule(p.id, FUT(), { confirm: 'PUBLISH' });
  assert.ok(t.app.settings.get('live_confirmed_at') > 0);
  await t.close();
});

test('verify-only run creates and processes a container but never publishes', async () => {
  const { t, mk } = await setup();
  const p = mk({ kind: 'trial' });
  t.app.publisher.verifyUpload(p.id);
  const done = await settle(t, p.id, ['draft', 'failed']);
  assert.equal(done.status, 'draft'); assert.equal(done.verify_only, 0);
  assert.equal(publishes(t).length, 0); assert.equal(t.meta.state.media.length, 0);
  assert.equal(posts(t).length, 1); assert.ok(posts(t)[0].body.trial_params);
  assert.equal(t.app.settings.get('trial_verify').ok, true);
  await t.close();
});

test('video needing a re-encode is converted automatically (no re-encode when compliant)', async () => {
  const { t } = await setup();
  const bad = await rawUpload(t, makeFixtures().bad);
  assert.equal(bad.body.validation.needs, 'transcode');
  const p = t.app.publisher.createDraft({ asset_id: bad.body.id, caption: 'conv' });
  t.app.publisher.publishNow(p.id);
  const done = await settle(t, p.id, ['published', 'failed'], 60000);
  assert.equal(done.status, 'published', done.error);
  assert.ok(done.prepared_asset_id && done.prepared_asset_id !== done.asset_id, 'a converted asset was used');
  const good = t.app.publisher.createDraft({ asset_id: (await rawUpload(t, makeFixtures().good)).body.id });
  t.app.publisher.publishNow(good.id);
  const d2 = await settle(t, good.id, ['published']);
  assert.equal(d2.prepared_asset_id, d2.asset_id, 'compliant video is published as-is');
  await t.close();
});

test('quota exhausted fails before any container is created', async () => {
  const { t, mk } = await setup();
  t.meta.state.quotaTotal = 0;
  const p = mk();
  t.app.publisher.publishNow(p.id);
  const done = await settle(t, p.id, ['failed']);
  assert.match(JSON.parse(done.error).message, /quota/i);
  assert.equal(posts(t).length, 0);
  await t.close();
});

test('scheduler: due posts publish; missed beyond grace follow the policy; cancel prevents publishing', async () => {
  const { t, mk } = await setup();
  const due = mk({ caption: 'due' }), missed = mk({ caption: 'missed' }), canceled = mk({ caption: 'cancel' });
  t.app.publisher.schedule(due.id, FUT()); t.app.publisher.schedule(missed.id, FUT()); t.app.publisher.schedule(canceled.id, FUT());
  t.app.publisher.cancel(canceled.id);
  t.app.settings.set('missed_policy', 'fail'); t.app.settings.set('missed_grace_min', 30);
  t.app.db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(Date.now() - 5 * 60e3, due.id);
  t.app.db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(Date.now() - 3 * 3600e3, missed.id);
  t.app.db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(Date.now() - 5 * 60e3, canceled.id);
  const d = await settle(t, due.id, ['published']);
  assert.equal(d.status, 'published');
  assert.equal(t.app.publisher.get(missed.id).status, 'failed');
  assert.equal(JSON.parse(t.app.publisher.get(missed.id).error).kind, 'missed');
  assert.equal(t.app.publisher.get(canceled.id).status, 'canceled');
  assert.equal(t.meta.state.media.length, 1);
  await t.close();
});

test('scheduled posts survive a restart and publish exactly once', async () => {
  const dataDir = tmpDir();
  const mock = (await import('../server/mock-meta.js')).createMockMeta();
  const { t, mk } = await setup({ dataDir, mock });
  const p = mk(); t.app.publisher.schedule(p.id, FUT());
  t.app.db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(Date.now() - 1000, p.id);
  await t.app.stop();
  const { createApp } = await import('../server/app.js');
  const app2 = createApp({ dataDir, adminPort: 0, publicPort: 0, mockMetaUrl: t.app.ctx.mockMetaUrl, secretsBackend: 'file', tickMs: 3600e3, pollMs: 5, tunnelOpts: { reachRetries: 3, reachDelayMs: 20 } });
  const ports = await app2.start();
  app2.settings.set('public_base_url', `http://127.0.0.1:${ports.publicPort}`);
  const t2 = { app: app2, meta: mock };
  assert.ok(app2.secrets.get('publish_token'), 'credentials persisted across restart');
  await settle(t2, p.id, ['published']);
  app2.tick(); app2.tick(); await app2.publisher.idle();
  assert.equal(mock.state.media.length, 1);
  await app2.stop(); await mock.close();
});

test('failed posts retry through reconciliation and duplicates are fresh drafts', async () => {
  const { t, mk } = await setup();
  t.meta.state.publishMode = 'error';
  const p = mk();
  t.app.publisher.publishNow(p.id);
  const f = await settle(t, p.id, ['failed']);
  assert.match(JSON.parse(f.error).message, /permission/i);
  assert.equal(f.publish_started_at, null, 'Meta said no, so nothing may be on Instagram');
  assert.ok(f.container_id, 'the FINISHED container is kept for a safe retry');
  t.meta.state.publishMode = 'ok';
  t.app.publisher.retry(p.id);
  const done = await settle(t, p.id, ['published']);
  assert.equal(t.meta.state.media.length, 1); assert.equal(done.status, 'published');
  const dup = t.app.publisher.duplicate(p.id);
  assert.equal(dup.status, 'draft'); assert.equal(dup.media_id, null); assert.equal(dup.asset_id, p.asset_id);
  await t.close();
});

test('editing content drops the stale container and prepared file; a failed verify never turns a publish into a draft; past times are refused before saving', async () => {
  const { t, mk } = await setup();
  const p = mk();
  t.app.publisher.verifyUpload(p.id);
  await settle(t, p.id, ['draft']);
  const other = await rawUpload(t, makeFixtures().good);
  const edited = t.app.publisher.edit(p.id, { asset_id: other.body.id });
  assert.equal(edited.prepared_asset_id, null);
  t.meta.state.rejectTrial = true; t.app.publisher.verifyUpload(p.id); await settle(t, p.id, ['failed']);
  t.meta.state.rejectTrial = false;
  assert.equal(t.app.publisher.get(p.id).verify_only, 0, 'failure clears the verify flag');
  t.app.publisher.publishNow(p.id, { confirm: 'PUBLISH' });
  assert.equal((await settle(t, p.id, ['published'])).status, 'published');
  assert.throws(() => t.app.publisher.edit(p.id, { caption: 'x' }), /cannot be edited/);
  const q = mk(); t.app.publisher.schedule(q.id, FUT());
  assert.throws(() => t.app.publisher.edit(q.id, { scheduled_at: Date.now() - 1000 }), /future/);
  assert.ok(t.app.publisher.get(q.id).scheduled_at > Date.now(), 'bad time was not stored');
  await t.close();
});

test('a container that ends in ERROR is replaced by a fresh one', async () => {
  const { t, mk } = await setup();
  t.meta.state.containerErrors = 1;
  const p = mk(); t.app.publisher.publishNow(p.id);
  await settle(t, p.id, ['published']);
  const created = t.app.db.prepare("SELECT COUNT(*) c FROM post_events WHERE post_id=? AND message LIKE 'Container % created%'").get(p.id).c;
  assert.equal(created, 2); assert.equal(t.meta.state.media.length, 1);
  await t.close();
});

test('Trial Reel cap: Meta says no once, so no re-sends and no "ambiguous" status', async () => {
  const { t, mk } = await setup();
  t.meta.state.publishMode = 'trial-limit';
  const p = mk({ kind: 'trial', graduation: 'MANUAL' });
  t.app.publisher.publishNow(p.id);
  const done = await settle(t, p.id, ['failed']);
  const e = JSON.parse(done.error);
  assert.equal(e.kind, 'trial_quota');
  assert.match(e.message, /maximum number of trial reels/i);
  assert.equal(publishes(t).length, 1, 'a definitive refusal is not retried');
  await t.close();
});
