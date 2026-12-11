// Manages the public HTTPS tunnel that points ONLY at the public media server.
// It never touches any other tunnel (e.g. a webhook tunnel you run elsewhere).
import { spawn } from 'node:child_process';
import { findBin } from './media.js';
import { log, redact } from './redact.js';

const URL_RE = { cloudflared: /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i, ngrok: /https:\/\/[a-z0-9.-]+\.(?:ngrok(?:-free)?\.(?:app|dev|io)|ngrok\.pizza)/i };

export function createTunnel({ settings, publicPort, fetchImpl = fetch, spawnImpl = spawn, reachRetries = 15, reachDelayMs = 2000, allowHttp = false }) {
  const state = { status: 'stopped', provider: null, url: null, error: null, startedAt: null, lines: [] };
  let child = null, starting = null;

  const note = (l) => { state.lines.push(redact(l)); if (state.lines.length > 40) state.lines.shift(); };

  async function reachable(url) {
    for (let i = 0; i < reachRetries; i++) {
      try {
        const r = await fetchImpl(`${url}/healthz`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
        if (r.ok && (await r.text()).trim() === 'ok') return true;
      } catch { /* DNS for new tunnel hostnames can take a few seconds */ }
      await new Promise((r) => setTimeout(r, reachDelayMs));
    }
    return false;
  }

  function launch(provider) {
    const bin = findBin(provider);
    if (!bin) throw new Error(`${provider} is not installed. Use Install in Settings > Public tunnel.`);
    const args = provider === 'cloudflared'
      ? ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${publicPort}`]
      : ['http', `127.0.0.1:${publicPort}`, '--log', 'stdout', '--log-format', 'json'];
    return new Promise((resolve, reject) => {
      const p = spawnImpl(bin, args, { windowsHide: true });
      child = p;
      const onData = (d) => {
        for (const line of String(d).split(/\r?\n/).filter(Boolean)) {
          note(line);
          const m = URL_RE[provider].exec(line);
          if (m) resolve(m[0]);
        }
      };
      p.stdout.on('data', onData); p.stderr.on('data', onData);
      p.on('error', reject);
      p.on('close', (c) => {
        if (child === p) { child = null; if (state.status !== 'stopped') { state.status = 'error'; state.error = `${provider} exited (${c})`; state.url = null; } }
        reject(new Error(`${provider} exited (${c}) before a URL was reported`));
      });
      setTimeout(() => reject(new Error(`Timed out waiting for ${provider} to report a URL`)), 45000).unref();
    });
  }

  async function start() {
    if (state.status === 'running') return state;
    if (starting) return starting;
    starting = (async () => {
      const provider = settings.get('tunnel_provider');
      Object.assign(state, { status: 'starting', provider, error: null, url: null, lines: [] });
      try {
        let url;
        if (provider === 'manual') {
          url = settings.get('public_base_url').replace(/\/+$/, '');
          if (!(allowHttp ? /^https?:\/\/[^/\s]+$/ : /^https:\/\/[^/\s]+$/).test(url)) throw new Error('Enter an https:// base URL (no path) in Settings.');
        } else {
          url = await launch(provider);
        }
        if (!(await reachable(url))) throw new Error(`${url} is not reachable from this machine yet. Check the tunnel and try again.`);
        Object.assign(state, { status: 'running', url, startedAt: Date.now() });
        log('info', `tunnel up (${provider})`);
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
    state.status = 'stopped'; state.url = null;
    if (p && !p.killed) p.kill();
    return state;
  }

  return { state, start, stop, url: () => (state.status === 'running' ? state.url : null) };
}
