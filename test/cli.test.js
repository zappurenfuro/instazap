import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { run } from '../server/cli.js';
import { makeApp, makeFixtures, settle } from './helpers.js';

const cli = (t, args, opts = {}) => { const out = []; return run(args, { dataDir: t.dataDir, say: (l) => out.push(l), port: 1, ...opts }).then((r) => ({ r, out })); };

test('cli: a post scheduled with --now is published by the running app, with a copied campaign attached', async () => {
  const t = await makeApp(); t.connect();
  await t.api('PUT', '/api/autoreply', { enabled: true, appSecret: 's' });
  await t.api('POST', '/api/autoreply/campaigns', { name: 'Blender Master', keywords: ['master'], replies: ['hello {username}'], dm: 'the file', mediaId: 'mOLD' });
  const f = makeFixtures();
  const { r: id, out } = await cli(t, ['post', '--video', f.good, '--cover', f.cover, '--caption', 'from the cli', '--regular', '--now', '--keywords', 'BLENDER', '--like', 'Blender Master']);
  assert.match(out.join('\n'), /Draft .*\(regular Reel\)/); assert.match(out.join('\n'), /Instazap is not running/); // port 1 is closed
  assert.ok(t.app.settings.get('live_confirmed_at'), 'running with --now is the live confirmation');
  const row = t.app.publisher.get(id);
  assert.equal(row.status, 'scheduled'); assert.equal(row.kind, 'reel'); assert.ok(row.cover_asset_id);
  const camp = t.app.autoreply.list().find((c) => c.postId === id);
  assert.deepEqual([camp.keywords, camp.replies, camp.dm], [['BLENDER'], ['hello {username}'], 'the file']);
  t.app.db.prepare('UPDATE posts SET scheduled_at=? WHERE id=?').run(Date.now() - 1000, id); // fast-forward the 45 s
  t.app.tick();
  const done = await settle(t, id, ['published']);
  assert.equal(t.app.autoreply.list().find((c) => c.postId === id).mediaId, done.media_id);
  assert.match((await cli(t, ['status', id])).out[0], /published media/);
  await t.close();
});

test('cli: without --now/--at only a draft is saved; --at uses the app time zone; bad input is refused', async () => {
  const t = await makeApp(); t.connect(); t.app.settings.set('timezone', 'Asia/Jakarta');
  const f = makeFixtures();
  const d = await cli(t, ['post', '--video', f.good, '--caption', 'later']);
  assert.equal(t.app.publisher.get(d.r).status, 'draft'); assert.ok(!t.app.settings.get('live_confirmed_at'));
  const s = await cli(t, ['post', '--video', f.good, '--caption', 'x', '--trial', '--graduation', 'ss_performance', '--at', '2099-01-02T18:00']);
  const p = t.app.publisher.get(s.r);
  assert.equal(p.status, 'scheduled'); assert.equal(p.scheduled_at, Date.parse('2099-01-02T11:00:00Z')); assert.equal(p.graduation, 'SS_PERFORMANCE'); assert.equal(p.kind, 'trial');
  const cap = path.join(f.dir, 'cap.txt'); fs.writeFileSync(cap, '﻿line one\nline two\n');
  assert.equal(t.app.publisher.get((await cli(t, ['post', '--video', f.good, '--caption-file', cap])).r).caption, 'line one\nline two');
  for (const bad of [['post', '--video', f.good], ['post', '--video', 'nope.mp4', '--caption', 'x'], ['post', '--video', f.good, '--caption', 'x', '--at', 'tomorrow'], ['post', '--video', f.good, '--caption', 'x', '--now', '--at', '2099-01-02T18:00'], ['post', '--video', f.good, '--caption', 'x', '--trial', '--regular'], ['post', '--video', f.cover, '--caption', 'x'], ['campaign', '--keywords', 'a', '--post', 'missing']]) {
    await assert.rejects(cli(t, bad), (e) => e.cli, bad.join(' '));
  }
  await t.close();
});

test('cli: refuses to post when no account is connected', async () => {
  const t = await makeApp();
  await assert.rejects(cli(t, ['post', '--video', makeFixtures().good, '--caption', 'x', '--now']), /No Instagram account is connected/);
  await t.close();
});
