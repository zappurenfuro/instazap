import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { findBin } from '../server/media.js';
import { createMockMeta } from '../server/mock-meta.js';

export const tmpDir = (p = 'iz-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

let fixtures;
/** Small real videos made with ffmpeg: a spec-compliant Reel, and one that needs a re-encode. */
export function makeFixtures() {
  if (fixtures) return fixtures;
  const dir = tmpDir('iz-fx-');
  const ff = findBin('ffmpeg');
  const gen = (name, extra) => {
    const out = path.join(dir, name);
    execFileSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=540x960:r=30:d=4', '-f', 'lavfi', '-i', 'sine=f=440:d=4:r=44100', ...extra, '-shortest', out]);
    return out;
  };
  fixtures = {
    dir,
    good: gen('good.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-use_editlist', '0', '-movflags', '+faststart']),
    bad: gen('bad.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv444p', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-use_editlist', '0', '-movflags', '+faststart']),
    cover: (() => { const o = path.join(dir, 'cover.png'); execFileSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=270x480:d=0.1', '-frames:v', '1', o]); return o; })(),
  };
  return fixtures;
}

/** A full app wired to the mock Graph API, with fast polling and a manual (loopback) tunnel. */
export async function makeApp({ dataDir = tmpDir(), mock, appOpts = {} } = {}) {
  const meta = mock || createMockMeta();
  const url = await meta.listen();
  const app = createApp({ dataDir, adminPort: 0, publicPort: 0, mockMetaUrl: url, secretsBackend: 'file', tickMs: 3600e3, pollMs: 5, tunnelOpts: { reachRetries: 3, reachDelayMs: 20 }, ...appOpts });
  const { adminPort, publicPort } = await app.start();
  app.settings.set('tunnel_provider', 'manual');
  app.settings.set('public_base_url', `http://127.0.0.1:${publicPort}`);
  app.settings.set('convert_hwaccel', 'cpu');
  // `.start()` binds ephemeral ports; the tunnel must point at the real public port
  const base = `http://127.0.0.1:${adminPort}`;
  let cookie = '';
  const api = async (method, p, body, headers = {}) => {
    if (!cookie) { const r = await fetch(`${base}/?k=${app.launchKey}`); cookie = r.headers.get('set-cookie').split(';')[0]; }
    const res = await fetch(`${base}${p}`, { method, headers: { cookie, 'x-instazap': '1', ...(body && { 'content-type': 'application/json' }), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
  const connect = () => { app.secrets.set('publish_token', meta.state.token); app.settings.set('ig_user_id', meta.state.igId); app.settings.set('ig_username', meta.state.username); };
  const close = async () => { await app.stop(); await meta.close(); };
  return { app, meta, api, base, adminPort, publicPort, connect, close, dataDir };
}

/** Upload a file through the real endpoint and return the asset view. */
export async function rawUpload(t, file, kind = 'video') {
  const r0 = await fetch(`${t.base}/?k=${t.app.launchKey}`);
  const cookie = r0.headers.get('set-cookie').split(';')[0];
  const res = await fetch(`${t.base}/api/assets?kind=${kind}`, { method: 'POST', headers: { cookie, 'x-instazap': '1', 'x-filename': encodeURIComponent(path.basename(file)) }, body: fs.readFileSync(file) });
  return { status: res.status, body: await res.json() };
}

export async function waitFor(fn, { timeout = 15000, every = 25, label = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, every));
  }
}

/** Drive the worker + poller until the post reaches one of `statuses`. */
export async function settle(t, id, statuses, timeout = 20000) {
  return waitFor(async () => {
    t.app.tick();
    await t.app.publisher.idle();
    const p = t.app.publisher.get(id);
    return statuses.includes(p.status) ? p : null;
  }, { timeout, label: `post ${id.slice(0, 6)} to reach ${statuses.join('/')}` });
}
