import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cli } from './cli-helper.js';
import { makeApp, makeFixtures, tmpDir } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = async (t, args) => JSON.parse((await cli(t, [...args, '--json'])).out.at(-1));
const f = () => makeFixtures();
async function post(t, caption, at, extra = []) { return (await json(t, ['post', '--video', f().good, '--caption', caption, '--at', at, ...extra])).post; }

test('cli list/show: filters, JSON shape, and ids may be shortened', async () => {
  const t = await makeApp(); t.connect(); t.app.settings.set('timezone', 'Asia/Jakarta');
  const a = await post(t, 'first', '2099-03-01T10:00', ['--regular']);
  await post(t, 'second', '2099-03-02T10:00');
  await cli(t, ['post', '--video', f().good, '--caption', 'only a draft']);
  const l = await json(t, ['list']);
  assert.equal(l.ok, true); assert.deepEqual(l.posts.map((p) => p.caption), ['first', 'second'], 'scheduled, soonest first');
  assert.deepEqual([l.posts[0].scheduledLocal, l.posts[0].scheduledAt, l.posts[0].kind], ['2099-03-01T10:00', '2099-03-01T03:00:00.000Z', 'reel']);
  assert.equal((await json(t, ['list', '--status', 'draft'])).posts.length, 1);
  assert.equal((await json(t, ['list', '--status', 'all', '--limit', '2'])).posts.length, 2);
  const text = (await cli(t, ['list'])).out;
  assert.match(text[0], /scheduled\s+reel\s+2099-03-01 10:00\s+first/);
  const s = await json(t, ['show', a.id.slice(0, 8)]);
  assert.equal(s.post.id, a.id); assert.ok(s.events.length);
  await assert.rejects(cli(t, ['show', 'nope123']), (e) => e.cli && /not found/.test(e.message));
  await assert.rejects(cli(t, ['list', '--status', 'weird']), (e) => e.cli);
  await t.close();
});

test('cli edit/reschedule: caption, cover, type, graduation and time change; a refused change leaves the post alone', async () => {
  const t = await makeApp(); t.connect(); t.app.settings.set('timezone', 'Asia/Jakarta');
  const p = await post(t, 'original', '2099-03-01T10:00', ['--regular']);
  let r = await json(t, ['edit', p.id, '--caption', 'changed', '--trial', '--graduation', 'ss_performance', '--cover', f().cover]);
  assert.deepEqual([r.post.caption, r.post.kind, r.post.graduation, r.post.status], ['changed', 'trial', 'SS_PERFORMANCE', 'scheduled']); assert.equal(r.post.cover, 'cover.png');
  r = await json(t, ['edit', p.id, '--no-cover', '--feed', '--regular']);
  assert.equal(r.post.cover, null); assert.equal(r.post.shareToFeed, true);
  r = await json(t, ['reschedule', p.id, '--shift', '+90m']);
  assert.equal(r.post.scheduledLocal, '2099-03-01T11:30'); assert.equal(r.post.status, 'scheduled'); assert.equal(r.preflight.ok, true);
  r = await json(t, ['reschedule', p.id, '--at', '2099-04-01T09:15']);
  assert.equal(r.post.scheduledLocal, '2099-04-01T09:15');
  const before = t.app.publisher.get(p.id);
  for (const bad of [['edit', p.id], ['reschedule', p.id], ['edit', p.id, '--trial', '--regular'], ['edit', p.id, '--at', 'soon'], ['edit', p.id, '--now', '--at', '2099-01-01T10:00'], ['edit', p.id, '--caption', 'x'.repeat(2300)]]) {
    await assert.rejects(cli(t, bad), (e) => !!(e.cli || e.kind), bad.join(' '));
  }
  assert.equal(t.app.publisher.get(p.id).caption, before.caption); assert.equal(t.app.publisher.get(p.id).scheduled_at, before.scheduled_at);
  const d = await json(t, ['edit', (await json(t, ['post', '--video', f().good, '--caption', 'draft one'])).post.id, '--at', '2099-05-05T05:05']);
  assert.equal(d.post.status, 'scheduled', 'a time on a draft schedules it');
  await t.close();
});

test('cli cancel and duplicate: several ids at once, per-id results, and a copy that can be changed and scheduled in one go', async () => {
  const t = await makeApp(); t.connect(); t.app.settings.set('timezone', 'Asia/Jakarta');
  const a = await post(t, 'a', '2099-03-01T10:00'), b = await post(t, 'b', '2099-03-02T10:00');
  const d = await json(t, ['duplicate', a.id, '--caption', 'a again', '--at', '2099-03-03T10:00', '--regular']);
  assert.notEqual(d.post.id, a.id); assert.deepEqual([d.post.caption, d.post.kind, d.post.status, d.post.scheduledLocal], ['a again', 'reel', 'scheduled', '2099-03-03T10:00']);
  assert.equal(t.app.publisher.get(a.id).caption, 'a', 'the original is untouched');
  const c = await json(t, ['cancel', a.id.slice(0, 8), b.id, 'ffffffffff']);
  assert.equal(c.ok, false); assert.deepEqual(c.results.map((r) => r.ok), [true, true, false]);
  assert.equal(t.app.publisher.get(a.id).status, 'canceled');
  assert.equal((await json(t, ['cancel', a.id])).results[0].ok, false, 'canceling twice is reported, not hidden');
  await t.close();
});

test('cli bulk: select by ids or by status and time window, shift or respace, dry-run changes nothing', async () => {
  const t = await makeApp(); t.connect(); t.app.settings.set('timezone', 'Asia/Jakarta');
  const ps = [];
  for (const [i, day] of ['01', '02', '03', '04'].entries()) ps.push(await post(t, `p${i}`, `2099-03-${day}T10:00`));
  const dry = await json(t, ['bulk', 'edit', '--status', 'scheduled', '--caption', 'nope', '--shift', '+1h', '--dry-run']);
  assert.equal(dry.dryRun, true); assert.equal(dry.results.length, 4); assert.equal(t.app.publisher.get(ps[0].id).caption, 'p0');

  let r = await json(t, ['bulk', 'edit', '--ids', `${ps[0].id},${ps[1].id.slice(0, 8)}`, '--caption', 'shared words', '--trial', '--graduation', 'manual']);
  assert.deepEqual(r.results.map((x) => x.ok), [true, true]); assert.equal(t.app.publisher.get(ps[1].id).caption, 'shared words'); assert.equal(t.app.publisher.get(ps[2].id).caption, 'p2');

  r = await json(t, ['bulk', 'reschedule', '--status', 'scheduled', '--from', '2099-03-03T00:00', '--to', '2099-03-04T23:59', '--shift', '+2h']);
  assert.deepEqual(r.results.map((x) => x.id), [ps[2].id, ps[3].id]);
  assert.deepEqual([ps[2], ps[3]].map((p) => (new Date(t.app.publisher.get(p.id).scheduled_at).toISOString())), ['2099-03-03T05:00:00.000Z', '2099-03-04T05:00:00.000Z']);

  r = await json(t, ['bulk', 'reschedule', '--ids', ps.map((p) => p.id).join(','), '--at', '2099-06-01T08:00', '--every', '45m']);
  assert.deepEqual(ps.map((p) => t.app.publisher.get(p.id).scheduled_at), [0, 45, 90, 135].map((m) => Date.parse('2099-06-01T01:00:00Z') + m * 60e3), 'spaced in order, first at --at');

  r = await json(t, ['bulk', 'duplicate', '--ids', ps[0].id, '--caption', 'copy']);
  assert.equal(r.results.length, 1); assert.equal(t.app.publisher.get(r.results[0].id).caption, 'copy'); assert.equal(t.app.publisher.get(r.results[0].id).status, 'draft');

  r = await json(t, ['bulk', 'cancel', '--status', 'scheduled']);
  assert.equal(r.results.length, 4); assert.ok(r.results.every((x) => x.ok));
  assert.equal((await json(t, ['bulk', 'cancel', '--status', 'scheduled'])).results.length, 0);
  for (const bad of [['bulk'], ['bulk', 'explode'], ['bulk', 'edit', '--status', 'canceled'], ['bulk', 'reschedule', '--status', 'canceled', '--every', '5m']]) await assert.rejects(cli(t, bad), (e) => e.cli, bad.join(' '));
  await t.close();
});

test('cli preflight: reports each check, exits non-zero when blocked, and warns when scheduling', async () => {
  const t = await makeApp(); t.connect();
  const p = await post(t, 'pre', '2099-03-01T10:00');
  const r = await json(t, ['preflight', p.id]);
  assert.equal(r.ok, true); assert.ok(r.preflight.items.some((i) => i.id === 'video' && i.status === 'pass'));
  assert.ok(r.preflight.items.some((i) => i.id === 'quota' && i.status === 'skip'), 'what needs the token is left to the running app');
  const g = await json(t, ['preflight']); assert.equal(g.ok, true);
  t.app.settings.set('auto_convert', false);
  const bad = await json(t, ['post', '--video', makeFixtures().bad, '--caption', 'needs work']).then((x) => x.post);
  const blocked = await json(t, ['preflight', bad.id]);
  assert.equal(blocked.ok, false); assert.match(blocked.preflight.blocking[0], /re-encoding/);
  await assert.rejects(cli(t, ['edit', bad.id, '--at', '2099-03-01T10:00']), /Not scheduled .*re-encoding/);
  assert.equal(t.app.publisher.get(bad.id).status, 'draft');
  const lines = (await cli(t, ['preflight', p.id])).out; assert.match(lines.join('\n'), /Ready/);
  t.app.settings.set('scheduler_heartbeat', 0);
  const warned = await cli(t, ['post', '--video', f().good, '--caption', 'quiet app', '--at', '2099-03-02T10:00']);
  assert.match(warned.out.join('\n'), /Warning, Scheduler: .*not running/);
  await t.close();
});

test('cli experiment: create, schedule, list, show, edit, cancel and delete, all with JSON', async () => {
  const t = await makeApp(); t.connect(); t.app.settings.set('timezone', 'Asia/Jakarta');
  const c = await json(t, ['experiment', 'create', '--name', 'Hook test', '--variant', f().good, '--variant', f().good, '--caption', 'shared', '--variant-caption', '', '--variant-caption', 'B only', '--trial', '--stagger', '15', '--primary', 'reach', '--at', '2099-03-01T10:00']);
  assert.equal(c.ok, true); const ex = c.experiment;
  assert.deepEqual(ex.variants.map((v) => v.label), ['A', 'B']); assert.equal(ex.primaryMetric, 'reach'); assert.equal(ex.status, 'scheduled');
  assert.deepEqual(ex.variants.map((v) => t.app.publisher.get(v.postId).caption), ['shared', 'B only']);
  assert.deepEqual(ex.variants.map((v) => t.app.publisher.get(v.postId).scheduled_at - t.app.publisher.get(ex.variants[0].postId).scheduled_at), [0, 15 * 60e3]);
  assert.equal(c.preflight.length, 2);
  const l = await json(t, ['experiment', 'list']); assert.equal(l.experiments.length, 1);
  const s = await json(t, ['experiment', 'show', ex.id.slice(0, 8)]);
  assert.equal(s.experiment.analysis.state, 'waiting'); assert.match((await cli(t, ['experiment', 'show', ex.id])).out.join('\n'), /Result: Nothing is published yet/);
  const e = await json(t, ['experiment', 'edit', ex.id, '--name', 'Renamed', '--primary', 'views']);
  assert.deepEqual([e.experiment.name, e.experiment.primaryMetric], ['Renamed', 'views']);
  const x = await json(t, ['experiment', 'cancel', ex.id]); assert.equal(x.experiment.status, 'canceled');
  await json(t, ['experiment', 'delete', ex.id]); assert.equal((await json(t, ['experiment', 'list'])).experiments.length, 0);
  for (const bad of [['experiment'], ['experiment', 'create', '--name', 'x', '--variant', f().good], ['experiment', 'create', '--variant', f().good, '--variant', f().good], ['experiment', 'schedule', 'zzzzzzzz', '--at', '2099-01-01T10:00']]) await assert.rejects(cli(t, bad), (e2) => e2.cli, bad.join(' '));
  await t.close();
});

test('cli --json: one JSON document on stdout, errors as {ok:false}, a non-zero exit code', () => {
  const dir = tmpDir('iz-cli-');
  const run = (...a) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server', 'cli.js'), ...a, '--json'], { env: { ...process.env, INSTAZAP_DATA: dir }, encoding: 'utf8' });
  const ok = run('list');
  assert.equal(ok.status, 0); assert.deepEqual(JSON.parse(ok.stdout).posts, []);
  const bad = run('list', '--status', 'nope');
  assert.equal(bad.status, 1); const e = JSON.parse(bad.stdout);
  assert.equal(e.ok, false); assert.equal(e.error.kind, 'usage'); assert.match(e.error.message, /--status/);
  assert.equal(run('frobnicate').status, 1);
  const general = JSON.parse(run('preflight').stdout);
  assert.equal(general.ok, false); assert.match(general.preflight.blocking[0], /No Instagram account/); // a fresh data folder has no account
  assert.equal(run('preflight').status, 1);
});
