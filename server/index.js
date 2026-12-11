// Entry point: `node server/index.js [--mock-meta] [--no-open]`
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { createMockMeta } from './mock-meta.js';
import { adoptLegacyData, createProfiles, defaultDataDir } from './profiles.js';
import { log } from './redact.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = new Set(process.argv.slice(2));
const mock = argv.has('--mock-meta');
// Outside the program folder, so a newer release keeps the data. Mock mode stays in the project and never touches real data.
const rootDir = mock ? path.join(root, 'data-mock') : defaultDataDir();
const adminPort = Number(process.env.INSTAZAP_PORT || 4787);
const publicPort = Number(process.env.INSTAZAP_PUBLIC_PORT || 4788);

const portInUse = (port) => new Promise((resolve) => {
  const s = net.createServer().once('error', () => resolve(true)).once('listening', () => s.close(() => resolve(false)));
  s.listen(port, '127.0.0.1');
});
let app = null;
function openBrowser(url) {
  if (argv.has('--no-open')) return;
  url = `${url}/?k=${app.launchKey}`;
  if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

let mockServer = null, mockUrl = null;
if (mock) {
  mockServer = createMockMeta();
  mockUrl = await mockServer.listen();
  log('info', `MOCK MODE: Graph API is simulated at ${mockUrl}. Nothing reaches Instagram. Token: ${mockServer.state.token}`);
}

// A second launch must not start a second scheduler (or copy data out from under the running one).
if (await portInUse(adminPort)) {
  console.log(`Instazap is already running on port ${adminPort}.`);
  process.exit(0);
}
if (!mock && !process.env.INSTAZAP_DATA && adoptLegacyData(rootDir, path.join(root, 'data'))) log('info', `Copied your existing data from ${path.join(root, 'data')} to ${rootDir}. The old folder was left untouched.`);

const profiles = createProfiles(rootDir);

async function boot() {
  const id = profiles.activeId();
  const dataDir = profiles.dirOf(id);
  app = createApp({ dataDir, rootDir, adminPort, publicPort, mockMetaUrl: mockUrl, onSwitchProfile: switchProfile });
  await app.start();
  if (mock) {
    app.secrets.set('publish_token', mockServer.state.token);
    app.settings.set('ig_user_id', mockServer.state.igId); app.settings.set('ig_username', mockServer.state.username);
    app.settings.set('tunnel_provider', 'manual'); app.settings.set('public_base_url', `http://127.0.0.1:${publicPort}`);
  }
  log('info', `Instazap ready at http://127.0.0.1:${adminPort} (profile ${id}, public media server on 127.0.0.1:${publicPort}, data in ${dataDir})`);
}

let switching = false;
async function switchProfile() {
  if (switching) return;
  switching = true;
  try {
    await app.stop();
    for (let i = 0; ; i++) { // the old sockets can take a moment to release the ports
      try { await boot(); break; } catch (e) { if (i >= 20) throw e; await new Promise((r) => setTimeout(r, 250)); }
    }
  } catch (e) { log('error', 'profile switch failed', e); console.error(`Switching accounts failed: ${e.message}`); process.exit(1); }
  switching = false;
}

try { await boot(); } catch (e) { console.error(`Startup failed: ${e.message}`); process.exit(1); }
openBrowser(`http://127.0.0.1:${adminPort}`);

const shutdown = async () => { await app.stop().catch(() => {}); await mockServer?.close(); process.exit(0); };
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => log('error', 'unhandledRejection', e));
process.on('uncaughtException', (e) => log('error', 'uncaughtException', e)); // one bad request must not stop the scheduler
