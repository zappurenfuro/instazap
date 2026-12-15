// A local fake of the parts of the Graph API this app uses. Used by the automated tests and by
// `npm run start:mock`, so the whole workflow can be exercised without publishing anything real.
import crypto from 'node:crypto';
import http from 'node:http';

export function createMockMeta({ token = 'EAAmocktokenmocktokenmocktoken', igId = '17841000000000001', username = 'mock.account' } = {}) {
  const s = {
    token, igId, username, requests: [], containers: new Map(), media: [],
    processPolls: 1, rejectTrial: null, publishMode: 'ok', insightsPermission: true, fetchVideo: true, lostPublishes: 0, containerErrors: 0,
    quotaTotal: 100, scopes: ['instagram_basic', 'instagram_content_publish', 'instagram_manage_comments', 'instagram_manage_messages'],
  };

  const err = (res, status, e) => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e })); };
  const ok = (res, body) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

  async function fetchable(url) {
    if (!s.fetchVideo) return true;
    try { const r = await fetch(url, { method: 'HEAD' }); return r.ok; } catch { return false; }
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const u = new URL(req.url, 'http://x');
    const parts = u.pathname.split('/').filter(Boolean); // [version, ...path]
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') : null;
    s.requests.push({ method: req.method, path: parts.slice(1).join('/'), query: Object.fromEntries(u.searchParams), body, auth: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${s.token}`) return err(res, 400, { message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190, fbtrace_id: 'mock' });
    const [, a, b] = parts;

    if (req.method === 'GET' && a === 'me' && !b) return ok(res, { id: '999', name: 'Mock System User' });
    if (a === 'me' && b === 'accounts') return ok(res, { data: [] });
    if (a === 'debug_token' && s.noDiscovery) return err(res, 400, { message: '(#100) Unsupported for this token', type: 'OAuthException', code: 100, fbtrace_id: 'mock' });
    if (a === 'debug_token') return ok(res, { data: { is_valid: true, type: 'SYSTEM_USER', expires_at: 0, data_access_expires_at: 0, scopes: s.scopes, granular_scopes: [{ scope: 'instagram_basic', target_ids: [s.igId] }] } });
    if (req.method === 'GET' && a === s.igId && !b) return ok(res, { id: s.igId, username: s.username, name: 'Mock', profile_picture_url: s.picture || '', followers_count: s.followers ?? 1000 });
    if (a === s.igId && b === 'content_publishing_limit') return ok(res, { data: [{ quota_usage: s.media.length, config: { quota_total: s.quotaTotal, quota_duration: 86400 } }] });
    if (a === s.igId && b === 'media' && req.method === 'GET') return ok(res, { data: [...s.media].reverse().map(({ id, caption, timestamp, permalink, media_type = 'VIDEO', product = 'REELS', thumbnail_url }) => ({ id, caption, timestamp, permalink, media_type, media_product_type: product, thumbnail_url })) });

    if (a === s.igId && b === 'media' && req.method === 'POST') {
      if (body.media_type !== 'REELS' || !body.video_url) return err(res, 400, { message: 'Invalid parameter', type: 'OAuthException', code: 100, fbtrace_id: 'mock' });
      if (body.trial_params && s.rejectTrial) return err(res, 400, { message: s.rejectTrial, type: 'OAuthException', code: 100, error_subcode: 2207023, fbtrace_id: 'mock' });
      if (!(await fetchable(body.video_url))) return err(res, 400, { message: 'The media could not be fetched from this uri', type: 'OAuthException', code: 9004, error_subcode: 2207052, fbtrace_id: 'mock' });
      const id = `c${crypto.randomUUID().slice(0, 8)}`;
      s.containers.set(id, { id, body, polls: 0, published: false, error: s.containerErrors-- > 0 });
      return ok(res, { id });
    }
    if (a === s.igId && b === 'media_publish' && req.method === 'POST') {
      const c = s.containers.get(u.searchParams.get('creation_id'));
      if (!c) return err(res, 400, { message: 'Media ID is not available', code: 24, error_subcode: 2207008, fbtrace_id: 'mock' });
      if (c.polls <= s.processPolls) return err(res, 400, { message: 'The media is not ready for publishing, please wait for a moment', code: 9007, error_subcode: 2207027, fbtrace_id: 'mock' });
      if (s.publishMode === 'trial-limit') return err(res, 400, { message: 'User is performing too many actions', code: 9, type: 'OAuthException', error_subcode: 2207078, error_user_title: 'Trial reel publish limit exceeded', error_user_msg: "You've reached maximum number of trial reels that is allowed to be published by Content Publishing API.", fbtrace_id: 'mock' });
      if (s.publishMode === 'error') return err(res, 400, { message: 'Application does not have permission for this action', code: 10, type: 'OAuthException', fbtrace_id: 'mock' });
      if (c.published) return err(res, 400, { message: 'Media already published', code: 100, fbtrace_id: 'mock' });
      const first = s.lostPublishes++ === 0;
      if (first && s.publishMode === 'ambiguous-landed') { doPublish(c); return err(res, 500, { message: 'An unknown error occurred', code: 2, is_transient: true, fbtrace_id: 'mock' }); }
      if (first && s.publishMode === 'ambiguous-lost') return err(res, 500, { message: 'An unknown error occurred', code: 2, is_transient: true, fbtrace_id: 'mock' });
      return ok(res, { id: doPublish(c).id });
    }
    if (req.method === 'GET' && s.containers.has(a)) {
      const c = s.containers.get(a);
      c.polls++;
      return ok(res, { id: a, status_code: c.error ? 'ERROR' : c.published ? 'PUBLISHED' : c.polls > s.processPolls ? 'FINISHED' : 'IN_PROGRESS' });
    }
    if (req.method === 'GET' && s.gone?.has(a)) return err(res, 400, { message: `Unsupported get request. Object with ID '${a}' does not exist, cannot be loaded due to missing permissions, or does not support this operation`, type: 'GraphMethodException', code: 100, error_subcode: 33, fbtrace_id: 'mock' });
    const m = s.media.find((x) => x.id === a);
    if (req.method === 'GET' && m && !b) return ok(res, { id: m.id, permalink: m.permalink, media_product_type: 'REELS', media_type: 'VIDEO', timestamp: m.timestamp, caption: m.caption });
    if (m && b === 'insights') {
      if (!s.insightsPermission) return err(res, 403, { message: '(#10) Application does not have permission for this action', type: 'OAuthException', code: 10, fbtrace_id: 'mock' });
      const metric = u.searchParams.get('metric');
      return ok(res, { data: [{ name: metric, values: [{ value: s.insights?.[a]?.[metric] ?? 42 }] }] }); // tests can set s.insights[mediaId][metric]
    }
    if (req.method === 'POST' && b === 'replies') return ok(res, { id: `r${Date.now()}` });
    if (req.method === 'POST' && a === s.igId && b === 'messages') return ok(res, { recipient_id: '1', message_id: 'm1' });
    return err(res, 404, { message: `Mock: unsupported ${req.method} ${u.pathname}`, code: 100, fbtrace_id: 'mock' });
  });

  function doPublish(c) {
    c.published = true;
    const id = `m${crypto.randomUUID().slice(0, 10)}`;
    const m = { id, caption: c.body.caption || '', timestamp: new Date().toISOString(), permalink: `https://www.instagram.com/reel/${id}/`, trial: !!c.body.trial_params };
    s.media.push(m);
    return m;
  }

  return {
    state: s,
    listen: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}
