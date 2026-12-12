// Timezone helpers on top of Intl only. All stored timestamps are UTC epoch milliseconds.
const dtfCache = new Map();
function dtf(tz) {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

export function isValidTimezone(tz) {
  try { dtf(tz); return true; } catch { return false; }
}

const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Wall-clock fields of an instant in `tz`. */
export function utcToZoned(ms, tz) {
  const p = Object.fromEntries(dtf(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second, dow: DOW[p.weekday] };
}

function offsetMs(tz, ms) {
  const z = utcToZoned(ms, tz);
  return Date.UTC(z.y, z.m - 1, z.d, z.h, z.mi, z.s) - Math.floor(ms / 1000) * 1000;
}

/** Wall-clock time in `tz` -> UTC ms. Ambiguous (fall-back) times take the first occurrence; nonexistent (gap) times move forward. */
export function zonedToUtc({ y, m, d, h = 0, mi = 0 }, tz) {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const cands = [...new Set([guess - offsetMs(tz, guess - 864e5), guess - offsetMs(tz, guess + 864e5)])];
  const valid = cands.filter((c) => { const z = utcToZoned(c, tz); return Date.UTC(z.y, z.m - 1, z.d, z.h, z.mi) === guess; });
  return valid.length ? Math.min(...valid) : Math.max(...cands);
}

const pad = (n) => String(n).padStart(2, '0');
export function formatZoned(ms, tz) {
  const z = utcToZoned(ms, tz);
  return `${z.y}-${pad(z.m)}-${pad(z.d)} ${pad(z.h)}:${pad(z.mi)}`;
}
/** `YYYY-MM-DDTHH:mm` as used by <input type=datetime-local>. */
export function toLocalInput(ms, tz) {
  return formatZoned(ms, tz).replace(' ', 'T');
}
export function fromLocalInput(str, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(str || '');
  if (!m) throw Object.assign(new Error(`Invalid date/time "${str}"`), { userFacing: true }); // the caller typed it, so it is a 400, not a crash
  return zonedToUtc({ y: +m[1], m: +m[2], d: +m[3], h: +m[4], mi: +m[5] }, tz);
}

/**
 * Spread `count` posts over time.
 *  - times mode:    `times` = ['09:00','18:00'] -> fills each day's slots in order, then the next day.
 *  - interval mode: every `intervalMin` minutes from startDate + times[0].
 * `now` + `minLeadMin` drops slots that are already in the past by pushing the start forward.
 */
export function distribute({ count, startDate, times, intervalMin, tz, now = Date.now(), minLeadMin = 5 }) {
  const [y, m, d] = startDate.split('-').map(Number);
  const slots = [...times].sort();
  if (!slots.length || !/^\d{2}:\d{2}$/.test(slots[0])) throw Object.assign(new Error('At least one HH:mm time is required'), { userFacing: true });
  const earliest = now + minLeadMin * 60000;
  const out = [];
  if (intervalMin) {
    const [h, mi] = slots[0].split(':').map(Number);
    let t = Math.max(zonedToUtc({ y, m, d, h, mi }, tz), earliest);
    for (let i = 0; i < count; i++, t += intervalMin * 60000) out.push(t);
    return out;
  }
  for (let day = 0; out.length < count && day < 3650; day++) {
    for (const hhmm of slots) {
      const [h, mi] = hhmm.split(':').map(Number);
      // Date.UTC normalises day overflow, which is exactly the calendar arithmetic we need.
      const base = new Date(Date.UTC(y, m - 1, d + day));
      const t = zonedToUtc({ y: base.getUTCFullYear(), m: base.getUTCMonth() + 1, d: base.getUTCDate(), h, mi }, tz);
      if (t >= earliest && out.length < count) out.push(t);
    }
  }
  return out;
}
