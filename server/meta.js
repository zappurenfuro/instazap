// Thin client for the official Instagram Graph API. Auth is always an Authorization header (never the URL).
import { redact, redactDeep } from './redact.js';

const ALLOWED_HOSTS = new Set(['graph.facebook.com', 'graph.instagram.com']);
export const GRADUATIONS = ['MANUAL', 'SS_PERFORMANCE'];

export class MetaError extends Error {
  constructor({ message, code, subcode, type, status, fbtrace, kind, transient, path }) {
    super(redact(message));
    this.name = 'MetaError';
    Object.assign(this, { code, subcode, type, status, fbtrace, kind, transient: !!transient, path });
  }
  toJSON() {
    const { message, code, subcode, type, status, fbtrace, kind, transient, path } = this;
    return { message, code, subcode, type, status, fbtrace, kind, transient, path };
  }
}

/** Map Graph error codes onto the handful of behaviours the app cares about. */
export function classify({ code, subcode, status, isTransient }) {
  if (code === 190 || status === 401) return 'auth';
  if (subcode === 2207042) return 'quota';
  if (subcode === 2207078) return 'trial_quota'; // Meta's separate, undocumented Trial Reel cap
  if ([4, 17, 32, 613, 80002].includes(code)) return 'rate_limit';
  if (code === 10 || (code >= 200 && code <= 299)) return 'permission';
  if ([2207050, 2207051].includes(subcode)) return 'restricted';
  if ([2207008, 2207020].includes(subcode)) return 'expired';
  if ([2207026].includes(subcode)) return 'format';
  if ([2207052, 2207003].includes(subcode)) return 'media_fetch';
  if (subcode === 2207027) return 'not_ready';
  if (isTransient || code === 1 || code === 2 || [2207001, 2207032].includes(subcode) || status >= 500) return 'transient';
  return 'unknown';
}
const RETRYABLE = new Set(['transient', 'rate_limit', 'network', 'not_ready']);
export const isRetryable = (e) => e instanceof MetaError && RETRYABLE.has(e.kind);

export async function withRetry(fn, { tries = 4, baseMs = 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!isRetryable(e) || i >= tries - 1) throw e;
      await sleep(baseMs * 2 ** i + Math.random() * baseMs * 0.25);
    }
  }
}

/**
 * Build the container-creation request. Pure: this is the single place that decides whether a request
 * is a Trial Reel, so a trial can never degrade into a regular reel without the caller noticing.
 */
export function buildContainerRequest({ igUserId, kind, caption, videoUrl, coverUrl, graduation, shareToFeed, allowHttp = false }) {
  if (!igUserId) throw new Error('Instagram user id is not configured');
  if (!(allowHttp ? /^https?:\/\// : /^https:\/\//).test(videoUrl || '')) throw new Error('video_url must be a public https URL');
  const body = { media_type: 'REELS', video_url: videoUrl };
  if (caption) body.caption = caption;
  if (coverUrl) body.cover_url = coverUrl;
  if (kind === 'trial') {
    if (!GRADUATIONS.includes(graduation)) throw new Error(`graduation_strategy must be one of ${GRADUATIONS.join(', ')}`);
    body.trial_params = { graduation_strategy: graduation };
  } else if (kind === 'reel') {
    body.share_to_feed = !!shareToFeed;
  } else {
    throw new Error(`Unknown post kind "${kind}"`);
  }
  return { path: `${igUserId}/media`, body };
}

export function detectAuthHost(token) {
  return /^IG/.test(token || '') ? 'graph.instagram.com' : 'graph.facebook.com';
}

/**
 * @param {{token:string, version:string, host:string, igUserId?:string}} cfg
 * @param {{fetchImpl?:typeof fetch, baseUrl?:string, onCall?:Function, timeoutMs?:number}} [opts]
 *   baseUrl is for the local mock server only; production hosts are allow-listed.
 */
export function createMeta(cfg, { fetchImpl = fetch, baseUrl, onCall, timeoutMs = 30000 } = {}) {
  if (!baseUrl && !ALLOWED_HOSTS.has(cfg.host)) throw new Error(`Refusing to send credentials to non-Meta host "${cfg.host}"`);
  const root = baseUrl || `https://${cfg.host}`;

  async function call(method, path, { query, body, token = cfg.token } = {}) {
    const url = new URL(`${root}/${cfg.version}/${path.replace(/^\//, '')}`);
    for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, String(v));
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    const t0 = Date.now();
    let res, json;
    try {
      res = await fetchImpl(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 500) }; }
    } catch (e) {
      const err = new MetaError({ message: `Network error talking to Meta: ${e.cause?.code || e.message}`, kind: 'network', transient: true, path });
      onCall?.({ method, path, query, request: body, error: err.message, ms: Date.now() - t0 });
      throw err;
    }
    onCall?.({ method, path, query, request: body, status: res.status, response: json, ms: Date.now() - t0 });
    if (!res.ok || json.error) {
      const e = json.error || {};
      throw new MetaError({
        message: e.error_user_msg || e.message || `HTTP ${res.status}`,
        code: e.code, subcode: e.error_subcode, type: e.type, status: res.status, fbtrace: e.fbtrace_id, path,
        transient: e.is_transient,
        kind: classify({ code: e.code, subcode: e.error_subcode, status: res.status, isTransient: e.is_transient }),
      });
    }
    return json;
  }

  const id = () => {
    if (!cfg.igUserId) throw new Error('No Instagram account selected');
    return cfg.igUserId;
  };

  return {
    cfg,
    call,
    account: (accountId = id()) => call('GET', accountId, { query: { fields: 'id,username,name,profile_picture_url' } }),
    followers: () => call('GET', id(), { query: { fields: 'followers_count,profile_picture_url' } }),
    me: () => call('GET', 'me', { query: { fields: 'id,name' } }),
    debugToken: () => call('GET', 'debug_token', { query: { input_token: cfg.token } }),
    pageAccounts: () => call('GET', 'me/accounts', { query: { fields: 'id,name,instagram_business_account{id,username,profile_picture_url}', limit: 50 } }),
    async quota() {
      const { data } = await call('GET', `${id()}/content_publishing_limit`, { query: { fields: 'quota_usage,config' } });
      const q = data?.[0] || {};
      return { used: q.quota_usage ?? 0, total: q.config?.quota_total ?? null, windowSec: q.config?.quota_duration ?? null };
    },
    createContainer: (req) => call('POST', req.path, { body: req.body }),
    containerStatus: (cid) => call('GET', cid, { query: { fields: 'status_code,status' } }),
    publish: (creationId) => call('POST', `${id()}/media_publish`, { query: { creation_id: creationId } }),
    mediaInfo: (mid) => call('GET', mid, { query: { fields: 'id,permalink,media_product_type,media_type,timestamp,caption,is_shared_to_feed,thumbnail_url' } }),
    recentMedia: (limit = 15) => call('GET', `${id()}/media`, { query: { fields: 'id,caption,timestamp,permalink,media_product_type', limit } }),
    media: ({ limit = 50, after } = {}) => call('GET', `${id()}/media`, { query: { fields: 'id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp', limit, after } }),
    insight: (mid, metric) => call('GET', `${mid}/insights`, { query: { metric } }),
    replyToComment: (commentId, message) => call('POST', `${commentId}/replies`, { body: { message } }),
    privateReply: (commentId, text) => call('POST', `${id()}/messages`, { body: { recipient: { comment_id: commentId }, message: { text } } }),
  };
}

/** Human-actionable text for an error, safe to show in the UI. */
export function explain(e) {
  if (!(e instanceof MetaError)) return redact(e?.message || String(e));
  const tail = e.code != null ? ` (code ${e.code}${e.subcode ? `/${e.subcode}` : ''})` : '';
  const hint = {
    auth: 'The access token is invalid or expired. Replace it in Settings.',
    permission: 'The token lacks a required permission. Regenerate the token with that permission in Meta Business Settings.',
    quota: 'The 24-hour publishing quota is used up. Wait for the window to roll over.',
    trial_quota: 'Meta caps Trial Reels published through the API per 24 hours. Retry once an earlier Trial Reel is more than 24 hours old (Overview shows when).',
    rate_limit: 'Meta is rate limiting this app. It will be retried with backoff.',
    restricted: 'Instagram has restricted this account for publishing.',
    expired: 'The media container expired; a fresh one is needed.',
    format: 'Instagram rejected the video format.',
    media_fetch: 'Instagram could not download the video from the temporary public URL.',
  }[e.kind];
  return `${e.message}${tail}${hint ? ` — ${hint}` : ''}`;
}

export { redactDeep };
