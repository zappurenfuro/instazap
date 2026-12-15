// Manages the public HTTPS tunnel that points ONLY at the public media server.
// It never touches any other tunnel (e.g. a webhook tunnel you run elsewhere).
import { spawn } from 'node:child_process';
import { findBin } from './media.js';
import { log, redact } from './redact.js';

const URL_RE = { cloudflared: /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i, ngrok: /https:\/\/[a-z0-9.-]+\.(?:ngrok(?:-free)?\.(?:app|dev|io)|ngrok\.pizza)/i };

export function createTunnel({ settings, publicPort, fetchImpl = fetch, spawnImpl = spawn, reachRetries = 15, reachDelayMs = 2000, slowRetries = 120, slowDelayMs = 15000, allowHttp = false, findImpl = findBin }) {
  const state = { status: 'stopped', provider: null, url: null, error: null, note: null, startedAt: null, lines: [] };
  let child = null, starting = null;

  const note = (l) => { state.lines.push(redact(l)); if (state.lines.length > 40) state.lines.shift(); };

  async function reachable(url, tries = reachRetries, delay = reachDelayMs, live = () => true) {
    for (let i = 0; i < tries && live(); i++) {
      try {
        const r = await fetchImpl(`${url}/healthz`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
        if (r.ok && (await r.text()).trim() === 'ok') return true;
      } catch { /* DNS for new tunnel hostnames can take a few seconds */ }
      await new Promise((r) => setTimeout(r, delay));
    }
    return false;
  }

  const up = (provider, url) => { Object.assign(state, { status: 'running', url, note: null, startedAt: Date.now() }); log('info', `tunnel up (${provider})`); };
  const unreachable = (url) => `${url} is not reachable from this machine yet. Check the tunnel and try again.`;

  /** Cloudflare sometimes takes many minutes to publish a new quick-tunnel address. Keep this one open and keep looking: a restart only asks for another new address. */
  async function waitForAddress(provider, url, p) {
    log('info', 'tunnel address not published yet; keeping the tunnel open and waiting');
    const ok = await reachable(url, slowRetries, slowDelayMs, () => child === p);
    if (child !== p) return; // stopped, or the program exited
    if (ok) return up(provider, url);
    await stop();
    Object.assign(state, { status: 'error', error: unreachable(url) });
  }

  /** Resolves with the address a quick tunnel reports; with `named`, a tunnel set up beforehand is run and its address is already known. */
  function launch(provider, named = '') {
    const bin = findImpl(provider);
    if (!bin) throw new Error(`${provider} is not installed. Use Install in Settings > Public tunnel.`);
    const target = `http://127.0.0.1:${publicPort}`;
    const args = named ? ['tunnel', '--no-autoupdate', 'run', '--url', target, named]
      : provider === 'cloudflared' ? ['tunnel', '--no-autoupdate', '--url', target]
        : ['http', `127.0.0.1:${publicPort}`, '--log', 'stdout', '--log-format', 'json'];
    return new Promise((resolve, reject) => {
      const p = spawnImpl(bin, args, { windowsHide: true });
      child = p;
      const onData = (d) => {
        for (const line of String(d).split(/\r?\n/).filter(Boolean)) {
          note(line);
          const m = !named && URL_RE[provider].exec(line);
          if (m) resolve(m[0]);
        }
      };
      p.stdout.on('data', onData); p.stderr.on('data', onData);
      p.on('error', reject);
      p.on('close', (c) => {
        if (child === p) { child = null; if (state.status !== 'stopped') { state.status = 'error'; state.error = `${provider} exited (${c})`; state.url = null; state.note = null; } }
        reject(new Error(`${provider} exited (${c}) before a URL was reported`));
      });
      if (named) setImmediate(() => resolve(null));
      setTimeout(() => reject(new Error(`Timed out waiting for ${provider} to report a URL`)), 45000).unref();
    });
  }

  async function start() {
    if (state.status === 'running') return state;
    if (starting) return starting;
    if (state.status === 'starting' && child) return state; // already waiting for its address
    starting = (async () => {
      const provider = settings.get('tunnel_provider');
      Object.assign(state, { status: 'starting', provider, error: null, url: null, note: null, lines: [] });
      try {
        let url;
        if (provider === 'manual') {
          url = settings.get('public_base_url').replace(/\/+$/, '');
          if (!(allowHttp ? /^https?:\/\/[^/\s]+$/ : /^https:\/\/[^/\s]+$/).test(url)) throw new Error('Enter an https:// base URL (no path) in Settings.');
          const name = settings.get('cloudflare_tunnel_name');
          if (name) await launch('cloudflared', name);
        } else {
          url = await launch(provider);
        }
        const p = child, alive = () => !p || child === p;
        const ok = await reachable(url, reachRetries, reachDelayMs, alive);
        if (state.status === 'stopped') return state; // Stop was pressed while it was still being checked
        if (!alive()) throw new Error(state.error || 'the tunnel program exited');
        if (ok) up(provider, url);
        else if (provider === 'cloudflared' && p && child === p) {
          state.note = 'Waiting for Cloudflare to publish the new address. This can take several minutes; leave Instazap open.';
          waitForAddress(provider, url, p).catch((e) => log('error', 'tunnel wait failed', e));
        } else throw new Error(unreachable(url));
      } catch (e) {
        await stop();
        Object.assign(state, { status: 'error', error: redact(e.message) });
      }
      return state;
    })().finally(() => { starting = null; });
    return starting;
  }

  async function stop() {
    const p = child; child = null;
    state.status = 'stopped'; state.url = null; state.note = null;
    if (p && !p.killed) p.kill();
    return state;
  }

  return { state, start, stop, url: () => (state.status === 'running' ? state.url : null) };
}
