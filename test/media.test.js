import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { buildConvertArgs, convert, findBin, mp4Layout, nvencAvailable, probe, validateReel } from '../server/media.js';
import { makeFixtures } from './helpers.js';

test('ffmpeg and ffprobe are found', () => { assert.ok(findBin('ffmpeg')); assert.ok(findBin('ffprobe')); });

test('probe + layout detect a compliant file, a trailing moov and a non-video', async () => {
  const fx = makeFixtures();
  const info = await probe(fx.good);
  assert.equal(info.video.codec, 'h264'); assert.equal(info.video.width, 540); assert.equal(Math.round(info.video.fps), 30); assert.equal(info.audio.codec, 'aac');
  assert.deepEqual(mp4Layout(fx.good), { isMp4: true, moovFirst: true, hasEditList: false });
  assert.equal(validateReel(info, mp4Layout(fx.good)).ok, true);
  const tail = path.join(fx.dir, 'tail.mp4');
  execFileSync(findBin('ffmpeg'), ['-v', 'error', '-y', '-i', fx.good, '-c', 'copy', '-use_editlist', '0', tail]);
  assert.equal(mp4Layout(tail).moovFirst, false);
  const v = validateReel(await probe(tail), mp4Layout(tail));
  assert.equal(v.needs, 'remux'); assert.ok(v.issues.some((i) => i.code === 'moov'));
  await assert.rejects(probe(fx.cover), /No video stream|Invalid/i);
});

test('remux fixes the container without re-encoding (streams are copied)', async () => {
  const fx = makeFixtures();
  const tail = path.join(fx.dir, 'tail.mp4'), out = path.join(fx.dir, 'fixed.mp4');
  const info = await probe(tail);
  const { args, encoder } = await buildConvertArgs({ input: tail, output: out, mode: 'remux', info, settings: {}, ffmpeg: findBin('ffmpeg') });
  assert.equal(encoder, 'copy'); assert.ok(args.includes('copy') && !args.includes('libx264'));
  await convert({ input: tail, output: out, mode: 'remux', info, settings: {} });
  const v = validateReel(await probe(out), mp4Layout(out));
  assert.equal(v.ok, true, JSON.stringify(v.issues));
});

test('transcode honours the GPU preference: NVENC when available, CPU only when it is not (or forced)', async () => {
  const fx = makeFixtures();
  const info = await probe(fx.bad);
  const base = { input: fx.bad, info, ffmpeg: findBin('ffmpeg') };
  const cpu = await buildConvertArgs({ ...base, output: 'x.mp4', mode: 'transcode', settings: { convert_hwaccel: 'cpu', convert_quality: 'high', convert_max_width: 1080 } });
  assert.equal(cpu.encoder, 'libx264');
  const auto = await buildConvertArgs({ ...base, output: 'x.mp4', mode: 'transcode', settings: { convert_hwaccel: 'auto', convert_quality: 'high', convert_max_width: 1080 } });
  assert.equal(auto.encoder, (await nvencAvailable()) ? 'h264_nvenc' : 'libx264');
  const out = path.join(fx.dir, `gpu-${auto.encoder}.mp4`);
  const res = await convert({ input: fx.bad, output: out, mode: 'transcode', info, settings: { convert_hwaccel: 'auto', convert_quality: 'balanced', convert_max_width: 1080 } });
  assert.equal(res.encoder, auto.encoder);
  const v = validateReel(await probe(out), mp4Layout(out));
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  assert.equal((await probe(out)).video.pixFmt, 'yuv420p');
});
