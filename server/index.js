// Entry point: `node server/index.js [--mock-meta] [--no-open]`
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { createMockMeta } from './mock-meta.js';
import { log } from './redact.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = new Set(process.argv.slice(2));
const mock = argv.has('--mock-meta');
const dataDir = process.env.INSTAZAP_DATA || path.join(root, mock ? 'data-mock' : 'data');
const adminPort = Number(process.env.INSTAZAP_PORT || 4787);
const publicPort = Number(process.env.INSTAZAP_PUBLIC_PORT || 4788);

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

const app = createApp({ dataDir, adminPort, publicPort, mockMetaUrl: mockUrl });
try {
  await app.start();
} catch (e) {
  if (e.code === 'EADDRINUSE') {
    // A second launch must not start a second scheduler against the same database.
    console.log(`Instazap is already running on port ${adminPort}; opening it.`);
    openBrowser(`http://127.0.0.1:${adminPort}`);
    process.exit(0);
  }
  console.error(`Startup failed: ${e.message}`);
  process.exit(1);
}
const url = `http://127.0.0.1:${adminPort}`;
log('info', `Instazap ready at ${url} (public media server on 127.0.0.1:${publicPort}, data in ${dataDir})`);
if (mock) {
  app.secrets.set('publish_token', mockServer.state.token);
  app.settings.set('ig_user_id', mockServer.state.igId); app.settings.set('ig_username', mockServer.state.username);
  app.settings.set('tunnel_provider', 'manual'); app.settings.set('public_base_url', `http://127.0.0.1:${publicPort}`);
}
openBrowser(url);

const shutdown = async () => { await app.stop().catch(() => {}); await mockServer?.close(); process.exit(0); };
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => log('error', 'unhandledRejection', e));
process.on('uncaughtException', (e) => log('error', 'uncaughtException', e)); // one bad request must not stop the scheduler
