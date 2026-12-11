// Secret redaction for logs, API responses and stored error payloads.
const known = new Set();

const PATTERNS = [
  /\bEAA[A-Za-z0-9]{20,}/g, // Facebook / system-user tokens
  /\bIG[A-Z]{1,3}[A-Za-z0-9_-]{30,}/g, // Instagram-login tokens
  /(access_token|client_secret|app_secret|input_token)=[^&\s"']+/gi,
  /\b(Bearer|OAuth)\s+[A-Za-z0-9_.\-|]{16,}/g,
];

/** Register an exact secret value so it is scrubbed wherever it appears. */
export function registerSecret(value) {
  if (typeof value === 'string' && value.length >= 8) known.add(value);
}
export function forgetSecret(value) {
  known.delete(value);
}

const LINK_RE = /\/v\/[A-Za-z0-9_-]{43}/g; // temporary media-link capability tokens
export function redact(input) {
  let s = typeof input === 'string' ? input : String(input ?? '');
  for (const secret of known) s = s.split(secret).join('[redacted]');
  for (const re of PATTERNS) s = s.replace(re, (m, k) => (k && /=/.test(m) ? `${k}=[redacted]` : '[redacted]'));
  return s.replace(LINK_RE, '/v/[link]');
}

/** Deep-redact any JSON-serialisable value. */
export function redactDeep(value) {
  if (value == null) return value;
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /token|secret|authorization|password/i.test(k) && typeof v === 'string' ? '[redacted]' : redactDeep(v);
    }
    return out;
  }
  return value;
}

export function log(level, ...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack || a.message : JSON.stringify(a))).join(' ');
  (level === 'error' ? console.error : console.log)(`${new Date().toISOString()} ${level.toUpperCase()} ${redact(line)}`);
}
