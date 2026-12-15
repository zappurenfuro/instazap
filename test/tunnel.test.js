import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createTunnel } from '../server/tunnel.js';
import { waitFor } from './helpers.js';

const URL_ = 'https://late-address-test.trycloudflare.com';
/** A stand-in for cloudflared that reports an address straight away; whether the address answers is up to the test. */
function setup({ slowRetries = 1000 } = {}) {
  const world = { published: false, spawned: 0, killed: 0 };
  const spawnImpl = () => {
    const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; world.killed++; };
    world.spawned++;
    setImmediate(() => p.stderr.emit('data', `INF |  ${URL_}  |\n`));
    return p;
  };
  const fetchImpl = async () => { if (!world.published) throw new Error('ENOTFOUND'); return new Response('ok'); };
  const tunnel = createTunnel({ settings: { get: () => 'cloudflared' }, publicPort: 1, fetchImpl, spawnImpl, findImpl: () => 'cloudflared', reachRetries: 2, reachDelayMs: 5, slowRetries, slowDelayMs: 5 });
  return { world, tunnel };
}

test('a quick-tunnel address that is published late is waited for, not thrown away', async () => {
  const { world, tunnel } = setup();
  const s = await tunnel.start();
  assert.equal(s.status, 'starting'); assert.match(s.note, /Waiting for Cloudflare/); assert.equal(tunnel.url(), null, 'not usable yet');
  await tunnel.start(); // a second press, or a publish, must not open a second tunnel
  assert.equal(world.spawned, 1); assert.equal(world.killed, 0);
  world.published = true;
  await waitFor(() => (tunnel.url() === URL_ ? true : null));
  assert.equal(tunnel.state.status, 'running'); assert.equal(tunnel.state.note, null); assert.equal(world.spawned, 1);
  await tunnel.stop();
});

test('stopping while waiting closes the tunnel, and a wait that never succeeds ends in an error', async () => {
  const a = setup();
  await a.tunnel.start(); await a.tunnel.stop();
  a.world.published = true; await new Promise((r) => setTimeout(r, 40));
  assert.equal(a.tunnel.state.status, 'stopped'); assert.equal(a.tunnel.url(), null); assert.equal(a.world.killed, 1);
  const b = setup({ slowRetries: 3 });
  await b.tunnel.start();
  await waitFor(() => (b.tunnel.state.status === 'error' ? true : null));
  assert.match(b.tunnel.state.error, /not reachable/); assert.equal(b.world.killed, 1);
});

test('a named Cloudflare tunnel is run for a fixed address, and a program that exits is an error', async () => {
  const runs = [];
  const make = (exits) => createTunnel({
    settings: { get: (k) => ({ tunnel_provider: 'manual', public_base_url: 'https://instazap.example.com/', cloudflare_tunnel_name: 'instazap' })[k] }, publicPort: 4788,
    spawnImpl: (bin, args) => { const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {}; runs.push(args); if (exits) setImmediate(() => p.emit('close', 1)); return p; },
    fetchImpl: async () => { if (exits) throw new Error('ENOTFOUND'); return new Response('ok'); }, findImpl: () => 'cloudflared', reachRetries: 50, reachDelayMs: 5,
  });
  const good = make(false);
  await good.start();
  assert.equal(good.url(), 'https://instazap.example.com');
  assert.deepEqual(runs[0], ['tunnel', '--no-autoupdate', 'run', '--url', 'http://127.0.0.1:4788', 'instazap']);
  await good.stop();
  const bad = make(true);
  const s = await bad.start();
  assert.equal(s.status, 'error'); assert.match(s.error, /exited/);
});
