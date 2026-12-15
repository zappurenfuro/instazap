import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { createLink, revokeLinks } from '../server/public.js';
import { fromLocalInput } from '../server/tz.js';
import { makeApp, makeFixtures, rawUpload, settle, tmpDir, waitFor } from './helpers.js';

const rawReq = (port, opts) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, ...opts }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c) })); });
  r.on('error', reject); r.end(opts.body);
});

test('admin server: foreign Host, missing session and cross-site writes are rejected', async () => {
  const t = await makeApp();
  assert.equal((await rawReq(t.adminPort, { path: '/', headers: { host: 'evil.example.com' } })).status, 403, 'DNS-rebinding host');
  assert.equal((await rawReq(t.adminPort, { path: '/api/connection' })).status, 401, 'no session cookie');
  assert.equal((await rawReq(t.adminPort, { path: '/' })).status, 403, 'no launch key, no session');
  assert.equal((await rawReq(t.adminPort, { path: '/?k=wrong' })).status, 403);
  const idx = await rawReq(t.adminPort, { path: `/?k=${t.app.launchKey}` });
  const cookie = idx.headers['set-cookie'][0].split(';')[0];
  assert.match(idx.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  assert.equal((await rawReq(t.adminPort, { path: '/api/connection', headers: { cookie } })).status, 200);
  assert.equal((await rawReq(t.adminPort, { method: 'POST', path: '/api/connection/disconnect', headers: { cookie } })).status, 403, 'no CSRF header');
  assert.equal((await rawReq(t.adminPort, { method: 'POST', path: '/api/connection/disconnect', headers: { cookie, 'x-instazap': '1', origin: 'https://evil.example.com' } })).status, 403, 'foreign origin');
  assert.equal((await rawReq(t.adminPort, { path: '/../server/secrets.js' })).status, 404, 'static path traversal');
  assert.equal(t.app.adminServer.address().address, '127.0.0.1', 'bound to loopback only');
  await t.close();
});

test('connection via GUI flow: discovery, quota, permissions, persistence across restart, no secret leaks', async () => {
  const dataDir = tmpDir();
  const t = await makeApp({ dataDir });
  const token = t.meta.state.token;
  const bad = await t.api('POST', '/api/connection/test', { token: 'EAA' + 'z'.repeat(40) });
  assert.equal(bad.status, 200); assert.equal(bad.body.ok, false);
  assert.ok(!JSON.stringify(bad.body).includes('zzzzzzzz'), 'bad token is not echoed');

  const r = await t.api('POST', '/api/connection/test', { token });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.equal(r.body.selected.username, 'mock.account');
  assert.equal(r.body.quota.total, 100);
  assert.deepEqual(r.body.permissions.filter((p) => !p.optional).map((p) => p.state), ['granted', 'granted']);
  assert.equal(r.body.permissions.find((p) => p.name === 'instagram_manage_insights').state, 'missing');
  assert.ok(r.body.steps.some((s) => s.name === 'Publishing quota access' && s.ok));

  const saved = await t.api('POST', '/api/connection/save', { token });
  assert.equal(saved.status, 200); assert.equal(saved.body.connected, true);
  for (const p of ['/api/connection', '/api/overview', '/api/settings', '/api/quota', '/api/tunnel', '/api/autoreply']) {
    const x = await t.api('GET', p);
    assert.ok(!JSON.stringify(x.body).includes(token), `${p} leaks the token`);
  }
  assert.ok(!fs.readFileSync(path.join(dataDir, 'secrets.json'), 'utf8').includes(token), 'token encrypted at rest');
  assert.ok(!fs.readFileSync(path.join(dataDir, 'instazap.db')).includes(token), 'token not in the database');
  await t.app.stop();

  const app2 = createApp({ dataDir, adminPort: 0, publicPort: 0, mockMetaUrl: t.app.ctx.mockMetaUrl, secretsBackend: 'file', tickMs: 3600e3 });
  await app2.start();
  assert.equal(app2.secrets.get('publish_token'), token, 'credentials restored after restart');
  assert.equal(app2.settings.get('ig_username'), 'mock.account');
  assert.ok(app2.ctx.getMeta(), 'publishing client is rebuilt without any user action');
  await app2.stop(); await t.meta.close();
});

test('disconnect deletes the stored token; replace token keeps the account', async () => {
  const t = await makeApp(); t.connect();
  t.app.secrets.set('publish_token', 'EAAoldoldoldoldoldoldoldoldold');
  assert.equal((await t.api('POST', '/api/connection/save', { token: 'EAAoldoldoldoldoldoldoldoldold' })).status, 400, 'invalid replacement is rejected and not saved');
  assert.equal(t.app.secrets.get('publish_token'), 'EAAoldoldoldoldoldoldoldoldold');
  const ok = await t.api('POST', '/api/connection/save', { token: t.meta.state.token });
  assert.equal(ok.status, 200);
  const d = await t.api('POST', '/api/connection/disconnect');
  assert.equal(d.body.connected, false); assert.equal(t.app.secrets.get('publish_token'), null); assert.equal(t.app.settings.get('ig_user_id'), '');
  await t.close();
});

test('uploads: server picks the file name, content is verified, bad types are refused', async () => {
  const t = await makeApp(); t.connect();
  const evil = path.join(makeFixtures().dir, '..evil.mp4');
  fs.copyFileSync(makeFixtures().good, evil);
  const r0 = await fetch(`${t.base}/?k=${t.app.launchKey}`); const cookie = r0.headers.get('set-cookie').split(';')[0];
  const send = (name, body, kind = 'video') => fetch(`${t.base}/api/assets?kind=${kind}`, { method: 'POST', headers: { cookie, 'x-instazap': '1', 'x-filename': encodeURIComponent(name) }, body });
  const ok = await send('../../../../Windows/evil.mp4', fs.readFileSync(makeFixtures().good));
  assert.equal(ok.status, 200);
  const a = t.app.ctx.assets.get((await ok.json()).id);
  assert.equal(path.dirname(a.path), t.app.ctx.dirs.library, 'stored inside the library regardless of the client name');
  assert.equal(a.name, 'evil.mp4');
  assert.equal((await send('notes.mp4', Buffer.from('this is not a video'))).status, 400, 'content sniffed with ffprobe');
  assert.equal((await send('run.exe', fs.readFileSync(makeFixtures().good))).status, 400, 'extension allow-list');
  assert.equal((await send('cover.png', fs.readFileSync(makeFixtures().cover), 'image')).status, 200);
  assert.equal(fs.readdirSync(t.app.ctx.dirs.library).length, 2, 'rejected uploads leave no files behind');
  await t.close();
});

test('settings API validates input and refuses to edit connection fields', async () => {
  const t = await makeApp();
  assert.equal((await t.api('PUT', '/api/settings', { timezone: 'Mars/Base' })).status, 400);
  assert.equal((await t.api('PUT', '/api/settings', { ig_user_id: '1' })).status, 400);
  assert.equal((await t.api('PUT', '/api/settings', { missed_policy: 'ignore' })).status, 400);
  assert.equal((await t.api('PUT', '/api/settings', { timezone: 'America/New_York', default_trial: false })).status, 200);
  assert.equal(t.app.settings.get('timezone'), 'America/New_York');
  await t.close();
});

test('public media server exposes only live, unguessable links', async () => {
  const t = await makeApp();
  const f = makeFixtures().good; const size = fs.statSync(f).size;
  const tok = createLink(t.app.db, { path: f, mime: 'video/mp4', postId: 'x' });
  const get = (p, headers = {}, method = 'GET') => rawReq(t.publicPort, { path: p, method, headers });
  const full = await get(`/v/${tok}.mp4`);
  assert.equal(full.status, 200); assert.equal(full.body.length, size); assert.equal(full.headers['content-length'], String(size));
  assert.equal(full.headers['content-type'], 'video/mp4'); assert.equal(full.headers['accept-ranges'], 'bytes'); assert.ok(!full.headers['transfer-encoding']);
  const head = await get(`/v/${tok}.mp4`, {}, 'HEAD'); assert.equal(head.status, 200); assert.equal(head.headers['content-length'], String(size)); assert.equal(head.body.length, 0);
  const part = await get(`/v/${tok}.mp4`, { range: 'bytes=10-19' }); assert.equal(part.status, 206); assert.equal(part.body.length, 10); assert.equal(part.headers['content-range'], `bytes 10-19/${size}`);
  assert.equal((await get(`/v/${tok}.mp4`, { range: `bytes=${size + 5}-` })).status, 416);
  for (const p of ['/', '/api/connection', '/v/short', `/v/${'A'.repeat(43)}.mp4`, '/v/../../etc/passwd', '/index.html', '/webhook', `/v/${tok}.exe`]) assert.equal((await get(p)).status, 404, p);
  assert.equal((await get(`/v/${tok}.mp4`, {}, 'POST')).status, 404);
  revokeLinks(t.app.db, 'x'); assert.equal((await get(`/v/${tok}.mp4`)).status, 404, 'revoked');
  const t2 = createLink(t.app.db, { path: f, mime: 'video/mp4', ttlMs: -1 }); assert.equal((await get(`/v/${t2}.mp4`)).status, 404, 'expired');
  await t.close();
});

test('planner: PATCH reschedules in the display timezone and keeps the post scheduled', async () => {
  const t = await makeApp(); t.connect();
  t.app.settings.set('live_confirmed_at', Date.now());
  const up = await rawUpload(t, makeFixtures().good);
  const p = t.app.publisher.createDraft({ asset_id: up.body.id, caption: 'c' });
  const day = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
  const r = await t.api('POST', `/api/posts/${p.id}/schedule`, { local: `${day}T09:30` });
  assert.equal(r.status, 200); assert.equal(r.body.post.status, 'scheduled');
  assert.equal(r.body.post.scheduledAt, fromLocalInput(`${day}T09:30`, 'Asia/Jakarta'));
  const day2 = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
  const m = await t.api('PATCH', `/api/posts/${p.id}`, { scheduledLocal: `${day2}T09:30` });
  assert.equal(m.body.post.status, 'scheduled'); assert.equal(m.body.post.scheduledLocal, `${day2}T09:30`);
  assert.equal((await t.api('POST', `/api/posts/${p.id}/cancel`, {})).body.post.status, 'canceled');
  assert.equal((await t.api('POST', `/api/posts/${p.id}/draft`, {})).body.post.status, 'draft');
  await t.close();
});

test('bulk scheduling spreads posts over days at given times and reports quota risk', async () => {
  const t = await makeApp(); t.connect(); t.app.settings.set('live_confirmed_at', Date.now());
  const up = await rawUpload(t, makeFixtures().good);
  const ids = [0, 1, 2].map((i) => t.app.publisher.createDraft({ asset_id: up.body.id, caption: `p${i}` }).id);
  const start = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  const r = await t.api('POST', '/api/posts/bulk-schedule', { ids, startDate: start, times: ['09:00', '18:00'] });
  assert.deepEqual(r.body.results.map((x) => x.local), [`${start}T09:00`, `${start}T18:00`, `${new Date(Date.parse(start) + 864e5).toISOString().slice(0, 10)}T09:00`]);
  const seq = await t.api('POST', '/api/posts/bulk', { ids, patch: { kind: 'reel' } });
  assert.ok(seq.body.results.every((x) => x.ok), 'scheduled posts can still be edited in bulk');
  await t.close();
});

/** The refresh runs in the background; wait for it to finish and return the analytics view. */
const refreshed = (t) => waitFor(async () => { const a = await t.api('GET', '/api/analytics'); return !a.body.refresh.running && a.body.refresh.finishedAt ? a : null; }, { label: 'analytics refresh' });

test('analytics: permission errors are explained, never shown as zero; analytics failure does not affect publishing', async () => {
  const t = await makeApp(); t.connect(); t.app.settings.set('live_confirmed_at', Date.now());
  const up = await rawUpload(t, makeFixtures().good);
  const p = t.app.publisher.createDraft({ asset_id: up.body.id, caption: 'a' });
  t.app.publisher.publishNow(p.id); await settle(t, p.id, ['published']);
  t.meta.state.insightsPermission = false;
  await t.api('POST', '/api/analytics/refresh', {});
  const a = await refreshed(t);
  assert.equal(a.body.refresh.permissionDenied, true); assert.match(a.body.help.needed, /instagram_manage_insights/);
  const r0 = a.body.reels[0]; // the CSV export reads these for Reels made here
  assert.ok(r0.asset.probe.duration > 0 && r0.asset.probe.video.width > 0 && r0.asset.size > 0 && r0.graduation && r0.scheduledAt !== undefined);
  assert.equal(a.body.reels[0].insights.views.error, 'permission'); assert.equal(a.body.reels[0].insights.views.value, null);
  t.meta.state.insightsPermission = true;
  await t.api('POST', '/api/analytics/refresh', {});
  assert.equal((await refreshed(t)).body.reels[0].insights.views.value, 42);
  await t.close();
});

// ---------- optional auto-reply module ----------
const sign = (secret, raw) => 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
const commentEvent = (over = {}) => JSON.stringify({ object: 'instagram', entry: [{ id: '17841000000000001', time: 1, changes: [{ field: 'comments', value: { id: 'cm1', text: 'BLENDER please', from: { id: '555', username: 'fan' }, media: { id: 'mXYZ', media_product_type: 'REELS' }, ...over } }] }] });

test('auto-reply is off by default: /webhook is invisible and no replies are sent', async () => {
  const t = await makeApp();
  assert.equal((await rawReq(t.publicPort, { path: '/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1' })).status, 404);
  assert.equal((await rawReq(t.publicPort, { method: 'POST', path: '/webhook', body: '{}' })).status, 404);
  await t.close();
});

test('auto-reply: handshake, signature check, keyword campaign, dedupe, own-comment and reply-loop protection', async () => {
  const t = await makeApp();
  await t.api('PUT', '/api/autoreply', { enabled: true, replyToken: t.meta.state.token, appSecret: 'app-secret-123', igUserId: t.meta.state.igId });
  t.app.secrets.set('publish_token', 'EAAdifferentpublishingtokenxxxxxxxx'); // publishing creds are independent
  const vt = t.app.autoreply.verifyToken();
  const wh = (p, o = {}) => rawReq(t.publicPort, { path: p, ...o });
  assert.equal((await wh(`/webhook?hub.mode=subscribe&hub.verify_token=${vt}&hub.challenge=4242`)).body.toString(), '4242');
  assert.equal((await wh('/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1')).status, 403);

  const camp = await t.api('POST', '/api/autoreply/campaigns', { name: 'giveaway', keywords: ['blender'], replies: ['Check your DMs {username}'], dm: 'Here is the file', mediaId: 'mXYZ' });
  assert.equal(camp.status, 200);
  const post = async (raw, sig = raw && sign('app-secret-123', raw)) => wh('/webhook', { method: 'POST', body: raw, headers: { ...(sig && { 'x-hub-signature-256': sig }), 'content-type': 'application/json' } });
  const body = commentEvent();
  assert.equal((await post(body, 'sha256=deadbeef')).status, 401, 'bad signature');
  assert.equal((await post(body, null)).status, 401, 'missing signature');
  assert.equal((await post(body)).status, 200);
  await new Promise((r) => setTimeout(r, 200));
  const sent = t.meta.state.requests.filter((r) => r.method === 'POST' && (r.path.endsWith('/replies') || r.path.endsWith('/messages')));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.find((r) => r.path.endsWith('/replies')).body, { message: 'Check your DMs fan' });
  assert.deepEqual(sent.find((r) => r.path.endsWith('/messages')).body, { recipient: { comment_id: 'cm1' }, message: { text: 'Here is the file' } });
  await post(body); await new Promise((r) => setTimeout(r, 100));
  assert.equal(t.meta.state.requests.filter((r) => r.path.endsWith('/messages')).length, 1, 'redelivery is ignored');
  await post(commentEvent({ id: 'cm2', from: { id: t.meta.state.igId, username: 'self' } })); await post(commentEvent({ id: 'cm3', parent_id: 'cm1' }));
  await post(commentEvent({ id: 'cm4', text: 'unrelated' })); await post(commentEvent({ id: 'cm5', media: { id: 'other' } }));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(t.meta.state.requests.filter((r) => r.path.endsWith('/messages')).length, 1, 'self, replies, other keywords and other media are ignored');
  const log = (await t.api('GET', '/api/autoreply/log')).body.log;
  assert.equal(log.length, 1); assert.equal(log[0].dm_status, 'sent');
  await t.close();
});

test('campaign attached to a post goes live only after Meta confirms the media id; a Trial Reel campaign is simply active', async () => {
  const t = await makeApp(); t.connect(); t.app.settings.set('live_confirmed_at', Date.now());
  await t.api('PUT', '/api/autoreply', { enabled: true, replyToken: t.meta.state.token, appSecret: 's', igUserId: t.meta.state.igId });
  const up = await rawUpload(t, makeFixtures().good);
  const p = t.app.publisher.createDraft({ asset_id: up.body.id, caption: 'x', kind: 'trial' });
  await t.api('PUT', `/api/posts/${p.id}/campaign`, { keywords: ['blender'], replies: ['hi'], dm: 'dm' });
  let c = (await t.api('GET', '/api/autoreply/campaigns')).body.campaigns[0];
  assert.equal(c.status.state, 'pending'); assert.equal(c.mediaId, null);
  t.app.publisher.publishNow(p.id); const done = await settle(t, p.id, ['published']);
  c = (await t.api('GET', '/api/autoreply/campaigns')).body.campaigns[0];
  assert.equal(c.mediaId, done.media_id);
  assert.equal(c.status.state, 'active'); // comments on Trial Reels are confirmed to work, so no special status
  await t.close();
});

test('an open browser tab survives an app restart (session derives from the launch key)', async () => {
  const dataDir = tmpDir();
  const t = await makeApp({ dataDir });
  const idx = await rawReq(t.adminPort, { path: `/?k=${t.app.launchKey}` });
  const cookie = idx.headers['set-cookie'][0].split(';')[0];
  await t.app.stop();
  const app2 = createApp({ dataDir, adminPort: 0, publicPort: 0, mockMetaUrl: t.app.ctx.mockMetaUrl, secretsBackend: 'file', tickMs: 3600e3 });
  const { adminPort } = await app2.start();
  assert.equal((await rawReq(adminPort, { path: '/api/connection', headers: { cookie } })).status, 200);
  await app2.stop(); await t.meta.close();
});

test('public port survives a malformed request line; internal addresses are refused as the public URL', async () => {
  const t = await makeApp();
  const sock = await new Promise((resolve, reject) => { const s = net.connect(t.publicPort, '127.0.0.1', () => resolve(s)); s.on('error', reject); });
  const reply = await new Promise((resolve) => { let d = ''; sock.on('data', (c) => { d += c; if (d.includes('\r\n')) resolve(d); }); sock.on('close', () => resolve(d)); sock.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'); });
  assert.match(reply, /^HTTP\/1\.1 400/); sock.destroy();
  assert.equal((await rawReq(t.publicPort, { path: '/healthz' })).status, 200, 'server still alive');
  for (const bad of ['https://169.254.169.254', 'https://127.0.0.1:4790', 'https://good.com@127.0.0.1', 'https://a.com/?x=1', 'http://a.com']) assert.equal((await t.api('PUT', '/api/settings', { public_base_url: bad })).status, 400, bad);
  assert.equal((await t.api('PUT', '/api/settings', { public_base_url: 'https://reels.example.com' })).status, 200);
  assert.equal((await t.api('PUT', '/api/settings', { constructor: 1 })).status, 400);
  await t.close();
});

test('malformed input is a 400, never a 500 or a crash', async () => {
  const t = await makeApp(); t.connect();
  const raw = (method, path, body) => fetch(`${t.base}${path}`, { method, headers: { cookie: `iz=${t.app.sessionToken}`, 'x-instazap': '1', 'content-type': 'application/json' }, body });
  for (const body of ['null', '[]', '"text"', '7', '{bad']) assert.equal((await raw('POST', '/api/posts', body)).status, 400, `body ${body}`);
  assert.equal((await raw('PATCH', '/api/posts/nope', 'null')).status, 400);
  assert.equal((await raw('GET', '/api/posts/%')).status, 400, 'a malformed percent escape in the address');
  assert.equal((await raw('GET', '/api/experiments/%ZZ')).status, 400);
  assert.equal((await raw('POST', '/api/posts/bulk', '{}')).status, 400, 'ids missing');
  assert.equal((await raw('POST', '/api/posts/bulk', '{"ids":"abc"}')).status, 400);
  assert.equal((await t.api('GET', '/api/preflight?local=zzz')).status, 400, 'an unreadable date');
  const p = t.app.publisher.createDraft({ caption: 'x' });
  assert.equal((await t.api('POST', `/api/posts/${p.id}/schedule`, { local: 'not a date' })).status, 400);
  await t.close();
});

test('a canceled post can be deleted; a published one or an experiment variation cannot', async () => {
  const t = await makeApp(); t.connect(); t.app.settings.set('live_confirmed_at', Date.now());
  const up = await rawUpload(t, makeFixtures().good);
  const mk = () => t.app.publisher.createDraft({ asset_id: up.body.id, caption: 'x', kind: 'reel' });
  const a = mk(); t.app.publisher.schedule(a.id, Date.now() + 3600e3, { confirm: 'PUBLISH' }); t.app.publisher.cancel(a.id);
  assert.equal((await t.api('GET', `/api/posts/${a.id}`)).body.post.status, 'canceled');
  assert.equal((await t.api('DELETE', `/api/posts/${a.id}`)).status, 200);
  assert.equal((await t.api('GET', `/api/posts/${a.id}`)).status, 404);
  const b = mk(); t.app.db.prepare("UPDATE posts SET status='published', media_id='m1' WHERE id=?").run(b.id);
  assert.equal((await t.api('DELETE', `/api/posts/${b.id}`)).status, 400);
  const up2 = await rawUpload(t, makeFixtures().good);
  const ex = await t.api('POST', '/api/experiments', { name: 'e', assetIds: [up.body.id, up2.body.id], caption: 'c', kind: 'reel' });
  const v = ex.body.experiment.variants[0].postId;
  const del = await t.api('DELETE', `/api/posts/${v}`);
  assert.equal(del.status, 400); assert.match(del.body.error.message, /experiment/i);
  await t.close();
});

test('changing the tunnel settings closes the tunnel that was opened with the old ones', async () => {
  const t = await makeApp();
  assert.equal((await t.api('POST', '/api/tunnel/start')).body.status, 'running');
  await t.api('PUT', '/api/settings', { public_base_url: t.app.settings.get('public_base_url'), theme: 'light' });
  assert.equal((await t.api('GET', '/api/tunnel')).body.status, 'running', 'saving the same values leaves it alone');
  await t.api('PUT', '/api/settings', { tunnel_provider: 'cloudflared' });
  assert.equal((await t.api('GET', '/api/tunnel')).body.status, 'stopped');
  await t.close();
});
