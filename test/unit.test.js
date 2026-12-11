import assert from 'node:assert/strict';
import test from 'node:test';
import { redact, registerSecret, redactDeep } from '../server/redact.js';
import { distribute, formatZoned, fromLocalInput, toLocalInput, zonedToUtc, utcToZoned } from '../server/tz.js';
import { buildContainerRequest, classify, createMeta, MetaError, withRetry, detectAuthHost } from '../server/meta.js';
import { createSecretStore } from '../server/secrets.js';
import { validateReel } from '../server/media.js';
import { matchKeyword, verifySignature } from '../server/autoreply.js';
import { validateCaption } from '../server/publisher.js';
import crypto from 'node:crypto';
import { tmpDir } from './helpers.js';

test('timezone: Asia/Jakarta is UTC+7 and round-trips', () => {
  const utc = zonedToUtc({ y: 2026, m: 12, d: 25, h: 9, mi: 30 }, 'Asia/Jakarta');
  assert.equal(new Date(utc).toISOString(), '2026-12-25T02:30:00.000Z');
  assert.equal(formatZoned(utc, 'Asia/Jakarta'), '2026-12-25 09:30');
  assert.equal(fromLocalInput(toLocalInput(utc, 'Asia/Jakarta'), 'Asia/Jakarta'), utc);
  assert.equal(utcToZoned(utc, 'America/New_York').h, 21);
});

test('timezone: DST spring-forward gap resolves forward, fall-back picks a valid instant', () => {
  const gap = zonedToUtc({ y: 2026, m: 3, d: 8, h: 2, mi: 30 }, 'America/New_York'); // does not exist
  assert.equal(utcToZoned(gap, 'America/New_York').h, 3);
  const fb = zonedToUtc({ y: 2026, m: 11, d: 1, h: 1, mi: 30 }, 'America/New_York');
  assert.equal(utcToZoned(fb, 'America/New_York').h, 1);
});

test('bulk distribute: times mode fills days in order; interval mode spaces posts', () => {
  const now = Date.UTC(2026, 11, 1);
  const slots = distribute({ count: 5, startDate: '2026-12-10', times: ['18:00', '09:00'], tz: 'Asia/Jakarta', now });
  assert.deepEqual(slots.map((s) => formatZoned(s, 'Asia/Jakarta')), ['2026-12-10 09:00', '2026-12-10 18:00', '2026-12-11 09:00', '2026-12-11 18:00', '2026-12-12 09:00']);
  const iv = distribute({ count: 3, startDate: '2026-12-10', times: ['09:00'], intervalMin: 90, tz: 'Asia/Jakarta', now });
  assert.deepEqual(iv.map((s, i) => s - iv[0]), [0, 90 * 60e3, 180 * 60e3]);
  const past = distribute({ count: 1, startDate: '2020-01-01', times: ['09:00'], tz: 'Asia/Jakarta', now });
  assert.ok(past[0] >= now + 5 * 60e3, 'past slots are pushed to the near future');
});

test('redaction removes registered secrets, token shapes and bearer headers', () => {
  registerSecret('super-secret-value-123');
  const t = 'EAAB' + 'x'.repeat(40);
  const out = redact(`token=${t} and super-secret-value-123 Authorization: Bearer ${'a'.repeat(30)} ?access_token=abc123456`);
  assert.ok(!out.includes(t) && !out.includes('super-secret-value-123') && !/a{30}/.test(out) && !out.includes('abc123456'), out);
  assert.equal(redactDeep({ authorization: 'x', nested: { access_token: 'y', ok: 'fine' } }).nested.ok, 'fine');
  assert.equal(redactDeep({ nested: { access_token: 'y' } }).nested.access_token, '[redacted]');
});

test('secret store: encrypted at rest, survives re-open, delete works', () => {
  const dir = tmpDir();
  const s = createSecretStore(dir, { backend: 'file' });
  s.set('a', 'plain-token-value');
  assert.ok(!fs_read(dir).includes('plain-token-value'));
  assert.equal(createSecretStore(dir, { backend: 'file' }).get('a'), 'plain-token-value');
  s.delete('a');
  assert.equal(createSecretStore(dir, { backend: 'file' }).get('a'), null);
});
import fs from 'node:fs';
import path from 'node:path';
const fs_read = (d) => fs.readFileSync(path.join(d, 'secrets.json'), 'utf8');

test('secret store: Windows DPAPI round-trip (real)', { skip: process.platform !== 'win32' }, () => {
  const dir = tmpDir();
  const s = createSecretStore(dir);
  assert.equal(s.backend, 'dpapi');
  s.set('t', 'EAAdpapi-secret-token-0123456789');
  assert.ok(!fs_read(dir).includes('dpapi-secret'));
  assert.equal(createSecretStore(dir).get('t'), 'EAAdpapi-secret-token-0123456789');
});

test('Trial Reel request: JSON body with trial_params, never share_to_feed', () => {
  const req = buildContainerRequest({ igUserId: '1784', kind: 'trial', caption: 'hi', videoUrl: 'https://x.test/v/a.mp4', graduation: 'SS_PERFORMANCE', shareToFeed: true });
  assert.deepEqual(req, { path: '1784/media', body: { media_type: 'REELS', video_url: 'https://x.test/v/a.mp4', caption: 'hi', trial_params: { graduation_strategy: 'SS_PERFORMANCE' } } });
  assert.throws(() => buildContainerRequest({ igUserId: '1', kind: 'trial', videoUrl: 'https://x/a.mp4', graduation: 'AUTO' }), /graduation_strategy/);
});

test('regular Reel request has no trial_params; unknown kinds and http urls are rejected', () => {
  const req = buildContainerRequest({ igUserId: '1', kind: 'reel', caption: 'c', videoUrl: 'https://x/a.mp4', coverUrl: 'https://x/c.jpg', shareToFeed: false });
  assert.deepEqual(req.body, { media_type: 'REELS', video_url: 'https://x/a.mp4', caption: 'c', cover_url: 'https://x/c.jpg', share_to_feed: false });
  assert.ok(!('trial_params' in req.body));
  assert.throws(() => buildContainerRequest({ igUserId: '1', kind: 'story', videoUrl: 'https://x/a.mp4' }), /Unknown post kind/);
  assert.throws(() => buildContainerRequest({ igUserId: '1', kind: 'reel', videoUrl: 'http://x/a.mp4' }), /https/);
});

test('meta client: bearer header, token never in the URL, refuses foreign hosts', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url: String(url), init }); return new Response(JSON.stringify({ id: 'c1' }), { status: 200 }); };
  const m = createMeta({ token: 'EAAsecrettokensecrettoken', version: 'v27.0', host: 'graph.facebook.com', igUserId: '99' }, { fetchImpl });
  await m.createContainer(buildContainerRequest({ igUserId: '99', kind: 'trial', videoUrl: 'https://x/a.mp4', graduation: 'MANUAL' }));
  assert.equal(seen[0].url, 'https://graph.facebook.com/v27.0/99/media');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer EAAsecrettokensecrettoken');
  assert.equal(seen[0].init.headers['Content-Type'], 'application/json');
  assert.ok(!seen[0].url.includes('EAAsecret'));
  assert.throws(() => createMeta({ token: 'EAAx', version: 'v27.0', host: 'evil.example.com' }), /non-Meta host/);
  assert.equal(detectAuthHost('IGAAabc'), 'graph.instagram.com');
});

test('meta errors are classified and secrets are scrubbed from messages', async () => {
  assert.equal(classify({ code: 190 }), 'auth');
  assert.equal(classify({ code: 9, subcode: 2207042 }), 'quota');
  assert.equal(classify({ code: 9, subcode: 2207078 }), 'trial_quota');
  assert.equal(classify({ code: 4 }), 'rate_limit');
  assert.equal(classify({ code: 10 }), 'permission');
  assert.equal(classify({ code: 100, subcode: 2207052 }), 'media_fetch');
  assert.equal(classify({ status: 503 }), 'transient');
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'bad EAA' + 'q'.repeat(30), code: 190 } }), { status: 400 });
  const m = createMeta({ token: 'EAAx'.padEnd(30, 'x'), version: 'v27.0', host: 'graph.facebook.com' }, { fetchImpl });
  await assert.rejects(m.me(), (e) => e instanceof MetaError && e.kind === 'auth' && !/q{30}/.test(e.message));
});

test('withRetry backs off on transient errors only', async () => {
  let n = 0; const waits = [];
  const r = await withRetry(async () => { if (++n < 3) throw new MetaError({ message: 'x', kind: 'transient' }); return 'ok'; }, { sleep: async (ms) => waits.push(ms), baseMs: 100 });
  assert.equal(r, 'ok'); assert.equal(waits.length, 2); assert.ok(waits[1] > waits[0]);
  n = 0;
  await assert.rejects(withRetry(async () => { n++; throw new MetaError({ message: 'no', kind: 'auth' }); }, { sleep: async () => {} }));
  assert.equal(n, 1);
});

const base = { container: 'mov,mp4', duration: 20, size: 5e6, bitrate: 3e6, video: { codec: 'h264', width: 1080, height: 1920, fps: 30, pixFmt: 'yuv420p', fieldOrder: 'progressive', bitrate: 3e6 }, audio: { codec: 'aac', sampleRate: 48000, channels: 2 } };
const L = { isMp4: true, moovFirst: true, hasEditList: false };
test('reel validation: compliant video passes untouched', () => {
  const v = validateReel(base, L);
  assert.equal(v.ok, true); assert.equal(v.needs, 'none');
});
test('reel validation: each spec violation is detected with the right fix', () => {
  const t = (patch, code, needs) => {
    const info = structuredClone(base); Object.assign(info, patch.top || {}); Object.assign(info.video, patch.video || {}); if (patch.audio) info.audio = { ...info.audio, ...patch.audio };
    const v = validateReel(info, patch.layout || L);
    assert.ok(v.issues.some((i) => i.code === code && i.severity === 'error'), `${code} not flagged`);
    assert.equal(v.needs, needs, code);
  };
  t({ video: { codec: 'vp9' } }, 'video_codec', 'transcode');
  t({ video: { pixFmt: 'yuv444p' } }, 'chroma', 'transcode');
  t({ video: { width: 2160, height: 3840 } }, 'width', 'transcode');
  t({ video: { fps: 120 } }, 'fps', 'transcode');
  t({ video: { fps: 15 } }, 'fps', 'transcode');
  t({ audio: { codec: 'mp3' } }, 'audio_codec', 'transcode');
  t({ audio: { channels: 6 } }, 'audio_channels', 'transcode');
  t({ top: { duration: 2 } }, 'too_short', 'none');
  t({ top: { duration: 1000 } }, 'too_long', 'none');
  t({ layout: { isMp4: true, moovFirst: false, hasEditList: false } }, 'moov', 'remux');
  t({ layout: { isMp4: true, moovFirst: true, hasEditList: true } }, 'edit_list', 'remux');
  t({ layout: { isMp4: false } }, 'container', 'remux');
  const long = validateReel({ ...base, duration: 2 }, L);
  assert.equal(long.blocking.length, 1, 'duration problems cannot be fixed by conversion');
});

test('caption limits', () => {
  assert.throws(() => validateCaption('x'.repeat(2201)), /2200/);
  assert.throws(() => validateCaption(Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ')), /hashtags/);
  assert.doesNotThrow(() => validateCaption('hello #blender'));
});

test('webhook helpers: keyword matching and HMAC signature', () => {
  assert.ok(matchKeyword('send me BLENDER please', ['blender'])); assert.ok(!matchKeyword('blenders', ['blender']));
  assert.ok(matchKeyword('Blender', ['blender'], 'exact')); assert.ok(!matchKeyword('blender pls', ['blender'], 'exact'));
  const raw = Buffer.from('{"a":1}'); const sig = 'sha256=' + crypto.createHmac('sha256', 'shh').update(raw).digest('hex');
  assert.ok(verifySignature(raw, sig, 'shh')); assert.ok(!verifySignature(raw, sig, 'other')); assert.ok(!verifySignature(raw, 'sha256=00', 'shh')); assert.ok(!verifySignature(raw, undefined, 'shh'));
});
