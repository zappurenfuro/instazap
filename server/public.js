// The ONLY server exposed through the tunnel. It serves unguessable, expiring media links and,
// when the optional auto-reply module is on, the Meta webhook. Nothing else is routed here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { log } from './redact.js';

const TOKEN_RE = /^\/v\/([A-Za-z0-9_-]{43})(?:\.(?:mp4|jpg))?$/;
const MAX_WEBHOOK_BODY = 1024 * 1024;

export function createLink(db, { path, mime, postId = null, ttlMs = 6 * 3600e3, now = Date.now() }) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO media_links(token,path,mime,post_id,expires_at) VALUES(?,?,?,?,?)').run(token, path, mime, postId, now + ttlMs);
  return token;
}
export const revokeLinks = (db, postId) => db.prepare('UPDATE media_links SET revoked=1 WHERE post_id=?').run(postId);

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  return start > end || start >= size ? 'bad' : { start, end };
}

/** Range-aware file response (GET/HEAD) with an exact Content-Length; never chunked. */
export function sendFile(req, res, file, mime, extra = {}) {
  let st;
  try { st = fs.statSync(file); } catch { res.writeHead(404).end(); return false; }
  const range = parseRange(req.headers.range, st.size);
  if (range === 'bad') { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end(); return false; }
  const base = { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra };
  const [start, end] = range ? [range.start, range.end] : [0, st.size - 1];
  res.writeHead(range ? 206 : 200, { ...base, 'Content-Length': end - start + 1, ...(range && { 'Content-Range': `bytes ${start}-${end}/${st.size}` }) });
  if (req.method === 'HEAD' || st.size === 0) { res.end(); return true; }
  fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  return true;
}

function serveLink(req, res, row, db) {
  if (sendFile(req, res, row.path, row.mime, { 'X-Robots-Tag': 'noindex' }) && req.method === 'GET') db.prepare('UPDATE media_links SET hits=hits+1 WHERE token=?').run(row.token);
}

/** @param {{db:any, webhook?:()=>null|((req,res,raw:Buffer)=>void), now?:()=>number}} deps */
export function createPublicServer({ db, webhook = () => null, now = Date.now }) {
  const srv = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400).end(); return; }
    if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok'); return; }

    if (url.pathname === '/webhook') {
      const handler = webhook();
      if (!handler) { res.writeHead(404).end(); return; }
      const chunks = [];
      let n = 0;
      req.on('data', (c) => { n += c.length; if (n > MAX_WEBHOOK_BODY) req.destroy(); else chunks.push(c); });
      req.on('end', () => handler(req, res, Buffer.concat(chunks), url));
      return;
    }

    const m = TOKEN_RE.exec(url.pathname);
    if ((req.method === 'GET' || req.method === 'HEAD') && m) {
      const row = db.prepare('SELECT * FROM media_links WHERE token=? AND revoked=0 AND expires_at>?').get(m[1], now());
      if (row) { log('info', `media fetch ${m[1].slice(0, 6)}… ${req.method} ua=${(req.headers['user-agent'] || '').slice(0, 40)}`); serveLink(req, res, row, db); return; }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
  });
  srv.headersTimeout = 15000; srv.requestTimeout = 30000; // slow-loris on the tunnel-facing port
  return srv;
}
