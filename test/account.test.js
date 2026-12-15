import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA_VERSION } from '../server/db.js';
import { adoptLegacyData, createProfiles } from '../server/profiles.js';
import { makeApp, makeFixtures, rawUpload, tmpDir, waitFor } from './helpers.js';

test('profiles: the main profile is the root folder; new ones get their own folder and can be switched', () => {
  const root = tmpDir();
  const p = createProfiles(root);
  assert.equal(p.activeId(), 'default');
  assert.equal(p.dirOf('default'), root);
  const id = p.add('Second');
  assert.equal(p.dirOf(id), path.join(root, 'profiles', id));
  p.setActive(id); p.rename(id, '@second');
  const again = createProfiles(root).list(); // persisted
  assert.equal(again.active, id);
  assert.deepEqual(again.profiles.map((x) => x.name), ['Main account', '@second']);
  assert.throws(() => p.setActive('../evil'), /Unknown profile/);
  fs.writeFileSync(path.join(root, 'profiles.json'), '{broken');
  assert.equal(createProfiles(root).activeId(), 'default', 'a damaged list falls back to the main profile');
});

test('adoptLegacyData copies old data once and leaves the original in place', () => {
  const legacy = tmpDir(), dest = path.join(tmpDir(), 'Instazap');
  assert.equal(adoptLegacyData(dest, legacy), false, 'nothing to adopt');
  const seed = new DatabaseSync(path.join(legacy, 'instazap.db'));
  seed.exec('CREATE TABLE assets(path TEXT, thumb TEXT); CREATE TABLE media_links(path TEXT)');
  seed.prepare('INSERT INTO assets VALUES(?,?)').run(path.join(legacy, 'library', 'a.mp4'), path.join(legacy, 'thumbs', 'a.jpg'));
  seed.prepare('INSERT INTO media_links VALUES(?)').run(path.join(legacy, 'converted', 'c.mp4')); seed.close();
  fs.writeFileSync(path.join(legacy, 'secrets.json'), 's'); fs.writeFileSync(path.join(legacy, 'startup.log'), 'x');
  assert.equal(adoptLegacyData(dest, legacy), true);
  assert.equal(fs.readFileSync(path.join(dest, 'secrets.json'), 'utf8'), 's');
  assert.ok(!fs.existsSync(path.join(dest, 'startup.log')));
  assert.ok(fs.existsSync(path.join(legacy, 'instazap.db')));
  const moved = new DatabaseSync(path.join(dest, 'instazap.db'));
  assert.deepEqual({ ...moved.prepare('SELECT path, thumb FROM assets').get() }, { path: path.join(dest, 'library', 'a.mp4'), thumb: path.join(dest, 'thumbs', 'a.jpg') });
  assert.equal(moved.prepare('SELECT path FROM media_links').get().path, path.join(dest, 'converted', 'c.mp4')); moved.close();
  fs.writeFileSync(path.join(dest, 'instazap.db'), 'newer');
  assert.equal(adoptLegacyData(dest, legacy), false, 'never overwrites existing data');
  assert.equal(fs.readFileSync(path.join(dest, 'instazap.db'), 'utf8'), 'newer');
});

test('1.0 data keeps working after it is copied and the old program folder is deleted', async () => {
  const old = await makeApp({ dataDir: path.join(tmpDir(), 'data') }); old.connect();
  const vid = await rawUpload(old, makeFixtures().good); const cov = await rawUpload(old, makeFixtures().cover, 'image');
  const p = old.app.publisher.createDraft({ asset_id: vid.body.id, cover_asset_id: cov.body.id, caption: 'survives', kind: 'trial' });
  const legacy = old.dataDir; await old.close();
  const dest = path.join(tmpDir(), 'Instazap');
  assert.equal(adoptLegacyData(dest, legacy), true);
  fs.rmSync(path.dirname(legacy), { recursive: true, force: true }); // the old release folder is gone
  const t = await makeApp({ dataDir: dest }); // secrets and launch key came across too
  const post = (await t.api('GET', `/api/posts/${p.id}`)).body.post;
  assert.equal(post.caption, 'survives'); assert.equal(post.asset.id, vid.body.id); assert.equal(post.thumbAssetId, cov.body.id);
  assert.equal((await fetch(`${t.base}/api/assets/${cov.body.id}/thumb`, { headers: { cookie: (await fetch(`${t.base}/?k=${t.app.launchKey}`)).headers.get('set-cookie').split(';')[0] } })).status, 200);
  assert.equal((await t.api('GET', `/api/assets/${vid.body.id}/video`, null, { range: 'bytes=0-9' })).status, 206);
  assert.equal(t.app.secrets.get('publish_token'), old.meta.state.token);
  await t.close();
});

test('upgrading: an older database is backed up, migrated in place and keeps its rows; a newer one is refused', () => {
  const dir = tmpDir(), file = path.join(dir, 'instazap.db');
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE posts(id TEXT PRIMARY KEY, status TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'trial', caption TEXT NOT NULL DEFAULT '', graduation TEXT NOT NULL DEFAULT 'MANUAL', share_to_feed INTEGER NOT NULL DEFAULT 0, verify_only INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, asset_id TEXT, cover_asset_id TEXT, prepared_asset_id TEXT, scheduled_at INTEGER, batch_id TEXT, container_id TEXT, media_id TEXT, permalink TEXT, published_at INTEGER, publish_started_at INTEGER, step TEXT, progress REAL, error TEXT, api_snapshot TEXT, api_log TEXT, next_check_at INTEGER);");
  old.prepare("INSERT INTO posts(id,status,caption,created_at,updated_at) VALUES('p1','draft','keep me',1,1)").run();
  old.close();
  const db = openDb(file);
  assert.equal(db.prepare('SELECT caption FROM posts WHERE id=?').get('p1').caption, 'keep me');
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='ig_media'").get(), 'new tables are added');
  const backups = fs.readdirSync(path.join(dir, 'backups'));
  assert.equal(backups.length, 1);
  assert.equal(new DatabaseSync(path.join(dir, 'backups', backups[0])).prepare('SELECT caption FROM posts').get().caption, 'keep me');
  db.close();
  openDb(file).close();
  assert.equal(fs.readdirSync(path.join(dir, 'backups')).length, 1, 'no backup when nothing changes');
  const future = new DatabaseSync(file); future.exec(`PRAGMA user_version=${SCHEMA_VERSION + 1}`); future.close();
  assert.throws(() => openDb(file), /newer Instazap/);
});

test('existing Instagram posts are imported, de-duplicated against app posts, and feed history, analytics and auto-reply', async () => {
  const t = await makeApp(); t.connect();
  t.meta.state.media.push(
    { id: 'old1', caption: 'made on my phone', timestamp: '2025-06-01T10:00:00+0000', permalink: 'https://www.instagram.com/reel/old1/', thumbnail_url: 'https://scontent.cdninstagram.com/a.jpg' },
    { id: 'old2', caption: 'a photo', timestamp: '2025-05-01T10:00:00+0000', permalink: 'https://www.instagram.com/p/old2/', media_type: 'IMAGE', product: 'FEED', thumbnail_url: 'http://insecure.example/x.jpg' },
  );
  const sync = await t.api('POST', '/api/instagram/sync');
  assert.equal(sync.status, 200); assert.equal(sync.body.total, 2);
  const all = (await t.api('GET', '/api/posts?filter=all')).body.posts;
  assert.deepEqual(all.map((p) => p.id), ['ig:old1', 'ig:old2']);
  assert.equal(all[0].source, 'instagram'); assert.equal(all[0].typeLabel, 'Reel'); assert.equal(all[1].typeLabel, 'Photo');
  assert.equal(all[0].thumbUrl, 'https://scontent.cdninstagram.com/a.jpg'); assert.equal(all[1].thumbUrl, null, 'only https thumbnails are passed on');
  assert.equal((await t.api('GET', '/api/posts?filter=instagram&q=phone')).body.posts.length, 1);
  assert.equal((await t.api('GET', '/api/posts?filter=failed')).body.posts.length, 0, 'imported posts are not failures');
  // an app post whose media id already came in through the import is shown once, as the app post
  const up = await rawUpload(t, makeFixtures().good);
  const mine = t.app.publisher.createDraft({ asset_id: up.body.id, caption: 'mine', kind: 'reel' });
  t.app.db.prepare("UPDATE posts SET status='published', media_id='old1', published_at=? WHERE id=?").run(Date.now(), mine.id);
  const merged = (await t.api('GET', '/api/posts?filter=all')).body.posts;
  assert.equal(merged.filter((p) => p.mediaId === 'old1').length, 1);
  assert.equal(merged.find((p) => p.mediaId === 'old1').source, undefined);
  // analytics covers imported Reels (not photos) and says when it last refreshed
  t.meta.state.media.push({ id: 'm_new', caption: 'x', timestamp: new Date().toISOString(), permalink: 'https://www.instagram.com/reel/m_new/' });
  await t.api('POST', '/api/instagram/sync');
  let an = (await t.api('GET', '/api/analytics')).body;
  assert.equal(an.lastRefreshAt, null);
  assert.deepEqual(an.reels.map((r) => r.mediaId).sort(), ['m_new', 'old1']);
  await t.api('POST', '/api/analytics/refresh', {});
  an = (await waitFor(async () => { const a = await t.api('GET', '/api/analytics'); return a.body.refresh.finishedAt ? a : null; })).body;
  assert.ok(an.lastRefreshAt > 0); assert.ok(an.reels.every((r) => r.fetchedAt === an.lastRefreshAt || r.fetchedAt > 0));
  // a campaign can target an imported post by media id
  const c = await t.api('POST', '/api/autoreply/campaigns', { name: 'old', keywords: ['hi'], replies: ['yo'], mediaId: 'old2' });
  assert.equal(c.body.campaign.mediaId, 'old2');
  // disconnecting forgets the imported posts of that account
  await t.api('POST', '/api/connection/disconnect');
  assert.equal((await t.api('GET', '/api/posts?filter=instagram')).body.posts.length, 0);
  await t.close();
});

test('auto-reply uses the connected account by default and a separate token only when one is saved', async () => {
  const t = await makeApp(); t.connect();
  let v = (await t.api('PUT', '/api/autoreply', { enabled: true, appSecret: 'secret' })).body;
  assert.equal(v.usingConnected, true); assert.equal(v.hasOwnToken, false); assert.equal(v.igUserId, t.meta.state.igId); assert.equal(v.ready, true);
  const ok = (await t.api('POST', '/api/autoreply/test')).body;
  assert.equal(ok.ok, true); assert.equal(ok.username, t.meta.state.username);
  v = (await t.api('PUT', '/api/autoreply', { replyToken: 'EAAseparatereplytokenxxxxxxxxxxxx' })).body;
  assert.equal(v.usingConnected, false); assert.equal(v.hasOwnToken, true);
  assert.equal((await t.api('POST', '/api/autoreply/test')).body.ok, false, 'the separate token is the one used');
  v = (await t.api('PUT', '/api/autoreply', { useConnected: true })).body;
  assert.equal(v.usingConnected, true);
  assert.equal((await t.api('POST', '/api/autoreply/test')).body.ok, true);
  await t.close();
});

test('a custom cover is the picture shown for the post everywhere in the app', async () => {
  const t = await makeApp(); t.connect();
  const vid = await rawUpload(t, makeFixtures().good);
  const cov = await rawUpload(t, makeFixtures().cover, 'image');
  const p = t.app.publisher.createDraft({ asset_id: vid.body.id, caption: 'c', kind: 'reel' });
  assert.equal((await t.api('GET', `/api/posts/${p.id}`)).body.post.thumbAssetId, vid.body.id, 'video frame until a cover is chosen');
  await t.api('PATCH', `/api/posts/${p.id}`, { coverAssetId: cov.body.id });
  assert.equal((await t.api('GET', `/api/posts/${p.id}`)).body.post.thumbAssetId, cov.body.id);
  await t.close();
});

test('account profiles: add switches to a fresh account; switching is refused while a Reel is publishing', async () => {
  const switched = [];
  const t = await makeApp({ appOpts: { onSwitchProfile: (id) => switched.push(id) } });
  assert.equal((await t.api('GET', '/api/profiles')).body.current, 'default');
  const add = (await t.api('POST', '/api/profiles', { name: 'Second brand' })).body;
  assert.equal(add.restarting, true);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(switched, [add.id]);
  const list = (await t.api('GET', '/api/profiles')).body;
  assert.equal(list.current, add.id); assert.equal(list.profiles.length, 2);
  assert.equal((await t.api('POST', '/api/profiles/switch', { id: 'nope' })).status, 400);
  t.app.db.prepare("INSERT INTO posts(id,status,created_at,updated_at) VALUES('busy','uploading',1,1)").run();
  assert.equal((await t.api('POST', '/api/profiles/switch', { id: 'default' })).status, 400);
  assert.equal((await t.api('GET', '/api/profiles')).body.current, add.id, 'still on the same account');
  await t.close();
});

test('analytics refresh runs in the background, reports progress, honours the newest-N setting and stops when Instagram refuses', async () => {
  const t = await makeApp(); t.connect();
  for (let i = 1; i <= 5; i++) t.meta.state.media.push({ id: `r${i}`, caption: `reel ${i}`, timestamp: new Date(Date.UTC(2026, 0, i)).toISOString(), permalink: `https://www.instagram.com/reel/r${i}/` });
  await t.api('POST', '/api/instagram/sync');
  const done = () => waitFor(async () => { const a = await t.api('GET', '/api/analytics'); return a.body.refresh.finishedAt ? a.body : null; });
  assert.equal((await t.api('POST', '/api/analytics/refresh', {})).body.started, true);
  let a = await done();
  assert.equal(a.refresh.total, 5); assert.equal(a.refresh.done, 5); assert.ok(a.reels.every((r) => r.insights.views.value === 42));
  // the newest-N setting is off by default and limits the run when on
  assert.equal(a.limit, null);
  assert.equal((await t.api('PUT', '/api/settings', { analytics_limit_enabled: true, analytics_limit: 2 })).status, 200);
  t.app.db.exec('DELETE FROM insights');
  await t.api('POST', '/api/analytics/refresh', {}); a = await done();
  assert.equal(a.refresh.total, 2); assert.equal(a.limit, 2);
  assert.deepEqual(a.reels.filter((r) => r.fetchedAt).map((r) => r.mediaId).sort(), ['r4', 'r5'], 'the newest two');
  assert.equal((await t.api('PUT', '/api/settings', { analytics_limit: 0 })).status, 400);
  // one Reel on demand
  assert.equal((await t.api('POST', '/api/analytics/refresh', { mediaId: 'r1' })).status, 200);
  assert.equal((await t.api('POST', '/api/analytics/refresh', { mediaId: 'nope' })).status, 404);
  assert.ok((await t.api('GET', '/api/analytics')).body.reels.find((r) => r.mediaId === 'r1').fetchedAt);
  // a refusal stops the whole run instead of hammering Instagram once per Reel
  t.meta.state.insightsPermission = false; t.app.db.exec('DELETE FROM insights');
  await t.api('PUT', '/api/settings', { analytics_limit_enabled: false });
  const before = t.meta.state.requests.length;
  await t.api('POST', '/api/analytics/refresh', {}); a = await done();
  assert.equal(a.refresh.permissionDenied, true); assert.equal(a.refresh.done, 1, 'stopped after the first Reel'); assert.ok(a.help);
  assert.ok(t.meta.state.requests.length - before <= 3);
  await t.close();
});

test('campaign templates: save, update by name, start a campaign from one, delete; the CLI can copy from a template', async () => {
  const t = await makeApp(); t.connect();
  const body = { name: 'Blender giveaway', keywords: ['BLENDER', ' file '], match: 'exact', replies: ['hi {username}', ' '], dm: 'the file' };
  const a = (await t.api('POST', '/api/autoreply/templates', body)).body.template;
  assert.deepEqual([a.keywords, a.replies, a.match, a.dm], [['BLENDER', 'file'], ['hi {username}'], 'exact', 'the file']);
  const b = (await t.api('POST', '/api/autoreply/templates', { ...body, name: 'blender GIVEAWAY', dm: 'v2' })).body.template;
  assert.equal(b.id, a.id, 'the same name updates instead of duplicating');
  assert.equal((await t.api('GET', '/api/autoreply/templates')).body.templates.length, 1);
  assert.equal((await t.api('POST', '/api/autoreply/templates', { keywords: [], replies: [] })).status, 400);
  assert.equal((await t.api('GET', '/api/autoreply/campaigns')).body.campaigns.length, 0, 'a template is not a campaign');
  const { cli } = await import('./cli-helper.js');
  await cli(t, ['campaign', '--keywords', 'NEW', '--like', 'Blender Giveaway', '--media', 'm1']);
  const c = t.app.autoreply.list()[0];
  assert.deepEqual([c.keywords, c.replies, c.dm, c.match, c.mediaId], [['NEW'], ['hi {username}'], 'v2', 'exact', 'm1']);
  assert.equal((await t.api('DELETE', `/api/autoreply/templates/${a.id}`)).status, 200);
  assert.equal((await t.api('GET', '/api/autoreply/templates')).body.templates.length, 0);
  await t.close();
});

test('the app warns when the callback URL Meta was given is not the live one, and stops once confirmed', async () => {
  const t = await makeApp(); t.connect();
  await t.api('PUT', '/api/autoreply', { enabled: true });
  assert.equal((await t.api('POST', '/api/autoreply/webhook-confirmed')).status, 400, 'no tunnel yet, nothing to confirm');
  await t.api('POST', '/api/tunnel/start');
  let r = (await t.api('GET', '/api/autoreply')).body;
  assert.equal(r.webhookStale, true); assert.equal(r.webhookConfirmed, false); assert.equal((await t.api('GET', '/api/overview')).body.webhookStale, true);
  r = (await t.api('POST', '/api/autoreply/webhook-confirmed')).body;
  assert.equal(r.webhookStale, false); assert.equal((await t.api('GET', '/api/overview')).body.webhookStale, false);
  t.app.settings.set('webhook_url_confirmed', 'https://old-tunnel.trycloudflare.com/webhook'); // the tunnel came back on a new address
  r = (await t.api('GET', '/api/autoreply')).body;
  assert.equal(r.webhookStale, true); assert.equal(r.webhookConfirmed, true);
  await t.api('PUT', '/api/autoreply', { enabled: false });
  assert.equal((await t.api('GET', '/api/overview')).body.webhookStale, false, 'nothing to warn about while the module is off');
  await t.close();
});

test('analytics rows carry what the auto-reply campaigns aimed at each Reel did', async () => {
  const t = await makeApp(); t.connect();
  for (const id of ['r1', 'r2']) t.meta.state.media.push({ id, caption: id, timestamp: new Date(Date.UTC(2026, 0, 2)).toISOString(), permalink: `https://www.instagram.com/reel/${id}/` });
  await t.api('POST', '/api/instagram/sync');
  const c = (await t.api('POST', '/api/autoreply/campaigns', { name: 'g', keywords: ['BLENDER', 'file'], replies: ['hi'], mediaId: 'r1' })).body.campaign;
  await t.api('POST', '/api/autoreply/campaigns', { name: 'every', keywords: ['ALL'], replies: ['hi'] }); // not tied to a Reel
  const log = t.app.db.prepare('INSERT INTO reply_log(ts,campaign_id,comment_id,commenter,comment_text,reply_status,dm_status) VALUES(?,?,?,?,?,?,?)');
  log.run(1, c.id, 'a', 'u', 'x', 'sent', 'sent'); log.run(2, c.id, 'b', 'u', 'x', 'sent', 'failed'); log.run(3, c.id, 'c', 'u', 'x', 'skipped', 'skipped');
  const reels = (await t.api('GET', '/api/analytics')).body.reels;
  assert.deepEqual(reels.find((r) => r.mediaId === 'r1').campaign, { keywords: ['BLENDER', 'file'], comments: 3, replies: 2, dms: 1, failed: 1 });
  assert.equal(reels.find((r) => r.mediaId === 'r2').campaign, null);
  await t.close();
});

test('follower readings: taken on refresh, matched to each Reel as before/24 h/7 d, cleared on disconnect; skip rate is a metric', async () => {
  const t = await makeApp(); t.connect();
  const day = 864e5, h = 36e5, base = Date.now() - 10 * day;
  const iso = (ms) => new Date(ms).toISOString();
  for (const [id, at] of [['a', base], ['b', base + day], ['c', base + 2 * day]]) t.meta.state.media.push({ id, caption: id, timestamp: iso(at), permalink: `https://www.instagram.com/reel/${id}/` });
  await t.api('POST', '/api/instagram/sync');
  t.meta.state.followers = 1234;
  const done = () => waitFor(async () => { const a = await t.api('GET', '/api/analytics'); return a.body.refresh.finishedAt ? a.body : null; });
  await t.api('POST', '/api/analytics/refresh', {}); let a = await done();
  assert.equal(a.followerNow.count, 1234); assert.equal(a.followerNow.readings, 1);
  assert.ok(a.metrics.some((m) => m.key === 'reels_skip_rate'));
  t.app.db.exec('DELETE FROM follower_log');
  const put = t.app.db.prepare('INSERT INTO follower_log(ts,followers) VALUES(?,?)');
  // reel a: reading 2 h before, then +24 h and +7 d; reel b: only a reading 20 h before (too old to be a baseline); reel c: nothing around it
  put.run(base - 2 * h, 1000); put.run(base + 25 * h, 1012); put.run(base + 7 * day + h, 1050); put.run(base + day - 20 * h, 1001);
  a = (await t.api('GET', '/api/analytics')).body;
  const by = (id) => a.reels.find((r) => r.mediaId === id).followers;
  assert.deepEqual(by('a'), { before: 1000, gain24h: 12, gain7d: 50 });
  assert.equal(by('b'), null); assert.equal(by('c'), null);
  await t.api('POST', '/api/connection/disconnect');
  assert.equal(t.app.db.prepare('SELECT COUNT(*) c FROM follower_log').get().c, 0);
  await t.close();
});

test('posts deleted on Instagram leave the import, and ones published from here are marked deleted and left out of analytics', async () => {
  const t = await makeApp(); t.connect();
  t.meta.state.media.push({ id: 'phone1', caption: 'phone one', timestamp: '2025-06-01T10:00:00+0000', permalink: 'https://www.instagram.com/reel/phone1/' }, { id: 'phone2', caption: 'phone two', timestamp: '2025-06-02T10:00:00+0000', permalink: 'https://www.instagram.com/reel/phone2/' });
  const up = await rawUpload(t, makeFixtures().good);
  const mk = (caption, media) => { const p = t.app.publisher.createDraft({ asset_id: up.body.id, caption, kind: 'reel' }); t.app.db.prepare("UPDATE posts SET status='published', media_id=?, published_at=? WHERE id=?").run(media, Date.now(), p.id); if (!t.meta.state.media.some((m) => m.id === media)) t.meta.state.media.push({ id: media, caption, timestamp: new Date().toISOString(), permalink: `https://www.instagram.com/reel/${media}/` }); return p; };
  const keep = mk('stays', 'mine1'), drop = mk('deleted later', 'mine2');
  assert.equal((await t.api('POST', '/api/instagram/sync')).body.gone, 0);
  // the account owner deletes one phone post and one Instazap post in the Instagram app
  t.meta.state.media = t.meta.state.media.filter((m) => !['phone2', 'mine2'].includes(m.id)); t.meta.state.gone = new Set(['phone2', 'mine2']);
  const s = await t.api('POST', '/api/instagram/sync');
  assert.equal(s.status, 200); assert.equal(s.body.gone, 1);
  const all = (await t.api('GET', '/api/posts?filter=all')).body.posts;
  assert.equal(all.some((p) => p.id === 'ig:phone2'), false, 'the imported one is gone');
  assert.equal(all.some((p) => p.id === 'ig:phone1'), true);
  assert.equal(all.find((p) => p.id === drop.id).removedOnInstagram, true); assert.equal(all.find((p) => p.id === keep.id).removedOnInstagram, false);
  const reels = (await t.api('GET', '/api/analytics')).body.reels.map((r) => r.mediaId);
  assert.ok(reels.includes('mine1') && !reels.includes('mine2'), 'no insights are requested for a deleted post');
  // an Instagram error that is not "does not exist" never marks anything
  t.meta.state.gone = new Set(); t.meta.state.token = 'revoked-token-so-everything-fails';
  await t.api('POST', '/api/instagram/sync').catch(() => {});
  assert.equal(t.app.db.prepare('SELECT COUNT(*) c FROM ig_gone').get().c, 1, 'unchanged');
  await t.close();
});

test('analytics keeps the reading before each refresh, so a number can show up, down or unchanged', async () => {
  const t = await makeApp(); t.connect();
  const up = await rawUpload(t, makeFixtures().good);
  const p = t.app.publisher.createDraft({ asset_id: up.body.id, caption: 'x', kind: 'reel' });
  t.app.db.prepare("UPDATE posts SET status='published', media_id='tr1', published_at=? WHERE id=?").run(Date.now(), p.id);
  const refresh = async () => { assert.equal((await t.api('POST', '/api/analytics/refresh', { mediaId: 'tr1' })).status, 200); const r = (await t.api('GET', '/api/analytics')).body.reels.find((x) => x.mediaId === 'tr1'); return r.insights; };
  t.meta.state.media.push({ id: 'tr1', caption: 'x', timestamp: new Date().toISOString(), permalink: 'https://www.instagram.com/reel/tr1/' });
  t.meta.state.insights = { tr1: { views: 100, likes: 10, reach: 80 } };
  let i = await refresh();
  assert.equal(i.views.value, 100); assert.equal(i.views.prev, null, 'the first reading has nothing to compare with');
  t.meta.state.insights.tr1 = { views: 150, likes: 4, reach: 80 };
  i = await refresh();
  assert.deepEqual([i.views.value, i.views.prev.value], [150, 100]);
  assert.deepEqual([i.likes.value, i.likes.prev.value], [4, 10]);
  assert.deepEqual([i.reach.value, i.reach.prev.value], [80, 80], 'unchanged still has a previous reading');
  i = await refresh(); // nothing changed between refreshes: previous becomes the last reading
  assert.deepEqual([i.views.value, i.views.prev.value], [150, 150]);
  t.meta.state.insights.tr1 = { views: 200 };
  i = await refresh();
  assert.equal(i.views.prev.value, 150);
  await t.close();
});

test('testing a saved connection checks the saved account, and the expiring picture link is renewed', async () => {
  const t = await makeApp(); t.connect();
  t.meta.state.noDiscovery = true; // a token that cannot list its accounts: the ID was typed by hand
  const r = (await t.api('POST', '/api/connection/test', {})).body;
  assert.equal(r.selected?.id, t.meta.state.igId, JSON.stringify(r.steps));
  assert.ok(r.steps.every((s) => s.ok), JSON.stringify(r.steps));
  const other = (await t.api('POST', '/api/connection/test', { token: t.meta.state.token })).body;
  assert.equal(other.selected, null, 'a newly pasted token is not assumed to belong to the saved account');
  t.meta.state.picture = 'https://scontent.cdninstagram.com/new.jpg';
  t.app.db.exec('DELETE FROM follower_log');
  t.app.tick();
  await waitFor(() => (t.app.settings.get('ig_picture') === t.meta.state.picture ? true : null));
  await t.close();
});
