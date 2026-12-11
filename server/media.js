// FFmpeg / FFprobe integration: probing, Instagram Reels spec validation, remux/transcode, thumbnails.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const LIMITS = { maxWidth: 1920, minFps: 23, maxFps: 60, minSec: 3, maxSec: 900, maxBytes: 300 * 1024 * 1024, maxBitrate: 25e6 };
export const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi']);
export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);

// ---------- locating binaries ----------
const cache = new Map();
function candidates(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const dirs = (process.env.PATH || '').split(path.delimiter).filter((d) => d && path.isAbsolute(d)); // an empty PATH entry means the current directory
  const out = dirs.map((d) => path.join(d, exe));
  if (process.platform === 'win32') {
    const pk = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
    const list = (dir, filter) => { try { return fs.readdirSync(dir).filter(filter).map((x) => path.join(dir, x)); } catch { return []; } };
    for (const p of list(pk, (x) => /ffmpeg|cloudflared|ngrok/i.test(x))) {
      out.push(path.join(p, exe));
      for (const sub of list(p, (x) => /^ffmpeg/i.test(x))) out.push(path.join(sub, 'bin', exe));
    }
    out.push(`C:\\Program Files (x86)\\cloudflared\\${exe}`, `C:\\Program Files\\cloudflared\\${exe}`);
  }
  return out;
}
/** Resolve a tool, preferring an explicit override. Returns null when absent. */
export function findBin(name, override) {
  const key = `${name}|${override || ''}`;
  if (cache.get(key)) return cache.get(key);
  for (const c of [override, ...candidates(name)]) {
    if (c && fs.existsSync(c)) { cache.set(key, c); return c; }
  }
  return null;
}
export const clearBinCache = () => cache.clear();

export function toolStatus(overrides = {}) {
  return Object.fromEntries(['ffmpeg', 'ffprobe', 'cloudflared', 'ngrok'].map((n) => [n, findBin(n, overrides[n])]));
}

export async function nvencAvailable(ffmpeg = findBin('ffmpeg')) {
  if (!ffmpeg) return false;
  if (nvencAvailable.v !== undefined && nvencAvailable.k === ffmpeg) return nvencAvailable.v;
  let ok = false;
  try {
    await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1', '-c:v', 'h264_nvenc', '-f', 'null', '-'], { timeout: 20000, windowsHide: true });
    ok = true;
  } catch { /* no NVIDIA encoder */ }
  nvencAvailable.v = ok; nvencAvailable.k = ffmpeg;
  return ok;
}

// ---------- probing ----------
const frac = (s) => { const [a, b] = String(s || '0/1').split('/').map(Number); return b ? a / b : 0; };

export async function probe(file, ffprobe = findBin('ffprobe')) {
  if (!ffprobe) throw new Error('FFprobe is not installed');
  const { stdout } = await run(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const j = JSON.parse(stdout);
  const v = j.streams?.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = j.streams?.find((s) => s.codec_type === 'audio');
  if (!v || /_pipe$|^image2|^tty$/.test(j.format?.format_name || '')) throw new Error('No video stream found - is this a video file?');
  const rot = Math.abs(Number(v.tags?.rotate ?? v.side_data_list?.find((d) => d.rotation != null)?.rotation ?? 0)) % 180 === 90;
  const [w, h] = rot ? [v.height, v.width] : [v.width, v.height];
  return {
    container: j.format?.format_name || '',
    duration: Number(j.format?.duration || v.duration || 0),
    size: Number(j.format?.size || fs.statSync(file).size),
    bitrate: Number(j.format?.bit_rate || 0),
    video: { codec: v.codec_name, profile: v.profile, width: w, height: h, fps: frac(v.avg_frame_rate) || frac(v.r_frame_rate), pixFmt: v.pix_fmt, fieldOrder: v.field_order || 'unknown', bitrate: Number(v.bit_rate || 0) },
    audio: a ? { codec: a.codec_name, sampleRate: Number(a.sample_rate || 0), channels: a.channels, bitrate: Number(a.bit_rate || 0) } : null,
  };
}

/** Walk top-level MP4/MOV boxes: is `moov` before `mdat`, and does moov contain an edit list? */
export function mp4Layout(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const hdr = Buffer.alloc(16);
    const order = [];
    let pos = 0, hasEditList = false, first = true, isMp4 = false;
    while (pos + 8 <= size && order.length < 64) {
      fs.readSync(fd, hdr, 0, 16, pos);
      let len = hdr.readUInt32BE(0);
      const type = hdr.toString('latin1', 4, 8);
      if (first) { isMp4 = type === 'ftyp'; first = false; if (!isMp4) break; }
      if (len === 1) len = Number(hdr.readBigUInt64BE(8));
      else if (len === 0) len = size - pos;
      if (len < 8) break;
      order.push(type);
      if (type === 'moov') {
        const n = Math.min(len, 16 * 1024 * 1024);
        const buf = Buffer.alloc(n);
        fs.readSync(fd, buf, 0, n, pos);
        hasEditList = buf.includes('elst');
      }
      pos += len;
    }
    const moov = order.indexOf('moov'), mdat = order.indexOf('mdat');
    return { isMp4, moovFirst: moov !== -1 && (mdat === -1 || moov < mdat), hasEditList };
  } finally {
    fs.closeSync(fd);
  }
}

// ---------- validation against the Reels spec ----------
const err = (code, message, fix) => ({ code, severity: 'error', message, fix });
const warn = (code, message) => ({ code, severity: 'warn', message });

/** @returns {{ok:boolean, needs:'none'|'remux'|'transcode', issues:Array}} */
export function validateReel(info, layout = { isMp4: true, moovFirst: true, hasEditList: false }) {
  const L = LIMITS, v = info.video, a = info.audio, issues = [];
  if (!['h264', 'hevc'].includes(v.codec)) issues.push(err('video_codec', `Video codec ${v.codec} is not supported (need H.264 or HEVC)`, 'transcode'));
  if (!/^(yuv|yuvj)420/.test(v.pixFmt || '')) issues.push(err('chroma', `Pixel format ${v.pixFmt} is not 4:2:0`, 'transcode'));
  if (!['progressive', 'unknown'].includes(v.fieldOrder)) issues.push(err('interlaced', 'Interlaced video; Instagram requires progressive scan', 'transcode'));
  if (v.width > L.maxWidth) issues.push(err('width', `Width ${v.width}px exceeds ${L.maxWidth}px`, 'transcode'));
  if (v.fps < L.minFps || v.fps > L.maxFps) issues.push(err('fps', `Frame rate ${v.fps.toFixed(2)} fps is outside ${L.minFps}-${L.maxFps}`, 'transcode'));
  const ar = v.width / v.height;
  if (ar < 0.01 || ar > 10) issues.push(err('aspect', `Aspect ratio ${ar.toFixed(2)} is outside 0.01-10`, null));
  else if (Math.abs(ar - 9 / 16) > 0.03) issues.push(warn('aspect_916', `Aspect ratio is not 9:16 (${v.width}x${v.height}); Instagram will crop or letterbox it`));
  if ((v.bitrate || info.bitrate) > L.maxBitrate) issues.push(err('bitrate', `Bitrate above ${L.maxBitrate / 1e6} Mbps`, 'transcode'));
  if (info.duration < L.minSec) issues.push(err('too_short', `Duration ${info.duration.toFixed(1)}s is under ${L.minSec}s`, null));
  if (info.duration > L.maxSec) issues.push(err('too_long', `Duration ${(info.duration / 60).toFixed(1)} min exceeds ${L.maxSec / 60} min`, null));
  if (info.size > L.maxBytes) issues.push(err('size', `File is ${(info.size / 1048576).toFixed(0)} MB; the limit is ${L.maxBytes / 1048576} MB`, 'transcode'));
  if (a) {
    if (a.codec !== 'aac') issues.push(err('audio_codec', `Audio codec ${a.codec} is not AAC`, 'transcode'));
    if (a.sampleRate > 48000) issues.push(err('audio_rate', `Audio sample rate ${a.sampleRate} Hz exceeds 48 kHz`, 'transcode'));
    if (a.channels > 2) issues.push(err('audio_channels', `${a.channels} audio channels; maximum is 2`, 'transcode'));
  } else issues.push(warn('no_audio', 'No audio track'));
  if (!layout.isMp4) issues.push(err('container', `Container "${info.container.split(',')[0]}" is not MP4/MOV`, 'remux'));
  else {
    if (!layout.moovFirst) issues.push(err('moov', 'moov atom is at the end of the file (needs faststart)', 'remux'));
    if (layout.hasEditList) issues.push(err('edit_list', 'File contains an edit list, which Instagram rejects', 'remux'));
  }
  const errors = issues.filter((i) => i.severity === 'error');
  const needs = errors.some((i) => i.fix === 'transcode') ? 'transcode' : errors.some((i) => i.fix === 'remux') ? 'remux' : 'none';
  return { ok: errors.length === 0, needs, issues, blocking: errors.filter((i) => !i.fix), notChecked: ['closed GOP'] };
}

// ---------- conversion ----------
const QUALITY = { high: { cq: 17, preset: 'slow' }, balanced: { cq: 21, preset: 'medium' }, small: { cq: 25, preset: 'fast' } };

export async function buildConvertArgs({ input, output, mode, info, settings, ffmpeg }) {
  const args = ['-hide_banner', '-nostdin', '-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1'];
  let encoder = 'copy';
  if (mode === 'remux') {
    args.push('-c', 'copy');
  } else {
    const q = QUALITY[settings.convert_quality] || QUALITY.high;
    const useGpu = settings.convert_hwaccel !== 'cpu' && (await nvencAvailable(ffmpeg));
    encoder = useGpu ? 'h264_nvenc' : 'libx264';
    const maxW = Math.min(settings.convert_max_width || 1080, LIMITS.maxWidth);
    const vf = [`scale=w='min(${maxW},iw)':h=-2`];
    const fps = info.video.fps;
    if (fps > LIMITS.maxFps) vf.push('fps=60');
    else if (fps < LIMITS.minFps) vf.push('fps=30');
    vf.push('format=yuv420p');
    args.push('-vf', vf.join(','), '-c:v', encoder);
    args.push(...(useGpu
      ? ['-preset', 'p6', '-tune', 'hq', '-rc', 'vbr', '-cq', String(q.cq), '-b:v', '0']
      : ['-preset', q.preset, '-crf', String(q.cq)]));
    args.push('-profile:v', 'high', '-maxrate', '20M', '-bufsize', '40M', '-bf', '2', '-g', '60', '-flags', '+cgop');
    if (info.audio) args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2');
  }
  args.push('-use_editlist', '0', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', output);
  return { args, encoder };
}

/** Run ffmpeg; onProgress(0..1). Rejects with the tail of stderr on failure. */
export function runFfmpeg(ffmpeg, args, durationSec, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { windowsHide: true, signal });
    let tail = '';
    p.stdout.on('data', (d) => {
      const m = String(d).match(/out_time_(?:us|ms)=(\d+)/g);
      if (m && durationSec) onProgress?.(Math.min(0.99, Number(m.at(-1).split('=')[1]) / 1e6 / durationSec));
    });
    p.stderr.on('data', (d) => { tail = (tail + d).slice(-2000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? (onProgress?.(1), resolve()) : reject(new Error(`ffmpeg exited with ${code}: ${tail.trim().split('\n').slice(-4).join(' | ')}`))));
  });
}

export async function convert(opts, onProgress, signal) {
  const ffmpeg = findBin('ffmpeg');
  if (!ffmpeg) throw new Error('FFmpeg is not installed');
  const { args, encoder } = await buildConvertArgs({ ...opts, ffmpeg });
  await runFfmpeg(ffmpeg, args, opts.info.duration, onProgress, signal);
  return { encoder };
}

export async function makeThumb(input, output, atSec = 1) {
  const ffmpeg = findBin('ffmpeg');
  if (!ffmpeg) return false;
  try {
    await run(ffmpeg, ['-v', 'error', '-y', '-ss', String(atSec), '-i', input, '-frames:v', '1', '-vf', "scale='min(360,iw)':-2", '-q:v', '4', output], { timeout: 30000, windowsHide: true });
    return fs.existsSync(output);
  } catch { return false; }
}

/** Normalise any image to an sRGB JPEG <= 1080 wide, as the Reels cover endpoint requires JPEG. */
export async function toJpeg(input, output) {
  const ffmpeg = findBin('ffmpeg');
  if (!ffmpeg) throw new Error('FFmpeg is not installed');
  await run(ffmpeg, ['-v', 'error', '-y', '-i', input, '-frames:v', '1', '-vf', "scale='min(1080,iw)':-2,format=yuvj420p", '-q:v', '2', output], { timeout: 30000, windowsHide: true });
}

/** Stream `winget install` output line by line. Resolves with the exit code. */
export function wingetInstall(id, onLine) {
  return new Promise((resolve) => {
    const p = spawn('winget', ['install', '--id', id, '-e', '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity'], { windowsHide: true });
    const feed = (d) => String(d).split(/\r?\n|\r/).map((l) => l.trim()).filter((l) => l && !/^[-\\|/\s]+$/.test(l)).forEach(onLine);
    p.stdout.on('data', feed); p.stderr.on('data', feed);
    p.on('error', (e) => { onLine(`winget unavailable: ${e.message}`); resolve(-1); });
    p.on('close', (c) => { clearBinCache(); resolve(c); });
  });
}
