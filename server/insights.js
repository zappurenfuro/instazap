// Reel analytics via GET /{media-id}/insights. Each metric is requested on its own because one unsupported
// metric fails a combined request. Failures are stored per metric, never faked as zero.
import { MetaError, explain } from './meta.js';

export const METRICS = [
  ['views', 'Views'], ['reach', 'Reach'], ['likes', 'Likes'], ['comments', 'Comments'], ['shares', 'Shares'],
  ['saved', 'Saves'], ['reposts', 'Reposts'], ['total_interactions', 'Interactions'],
  ['ig_reels_avg_watch_time', 'Avg watch time'], ['ig_reels_video_view_total_time', 'Total watch time'],
  ['reels_skip_rate', 'Skip rate'], // share of views that left in the first 3 s; Meta marks it estimated and in development
];

export const PERMISSION_HELP = {
  needed: 'instagram_manage_insights',
  steps: [
    'Open Meta Business Suite > Settings > Users > System users and select your system user.',
    'Choose Generate token, pick your app, and tick instagram_manage_insights together with your existing permissions.',
    'Paste the new token in Settings > Replace token and press Test connection.',
    'In the Meta app dashboard, make sure instagram_manage_insights is added under App Review > Permissions (Standard access works for your own accounts).',
  ],
};

export async function refreshInsights({ db, meta, mediaId, now = Date.now }) {
  const put = db.prepare('INSERT INTO insights(media_id,metric,value,error,fetched_at) VALUES(?,?,?,?,?) ON CONFLICT(media_id,metric) DO UPDATE SET value=excluded.value,error=excluded.error,fetched_at=excluded.fetched_at');
  let permissionDenied = false, halted = null, haltKind = null;
  for (const [metric] of METRICS) {
    if (halted) { put.run(mediaId, metric, null, halted, now()); continue; }
    try {
      const r = await meta.insight(mediaId, metric);
      const d = r.data?.[0];
      const value = d?.values?.[0]?.value ?? d?.total_value?.value;
      put.run(mediaId, metric, typeof value === 'number' ? value : null, typeof value === 'number' ? null : 'No data returned yet', now());
    } catch (e) {
      const text = e instanceof MetaError && e.kind === 'permission' ? 'permission' : explain(e).slice(0, 300);
      if (e instanceof MetaError && e.kind === 'permission') permissionDenied = true;
      if (e instanceof MetaError && ['permission', 'auth', 'rate_limit'].includes(e.kind)) { halted = text; haltKind = e.kind; } // no point asking for the other metrics
      put.run(mediaId, metric, null, text, now());
    }
  }
  return { permissionDenied, haltKind };
}

export function readInsights(db, mediaId) {
  const rows = db.prepare('SELECT metric,value,error,fetched_at FROM insights WHERE media_id=?').all(mediaId);
  return Object.fromEntries(rows.map((r) => [r.metric, { value: r.value, error: r.error, at: r.fetched_at }]));
}
