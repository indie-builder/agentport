const SENSITIVE_KEY =
  /token|secret|password|passwd|passphrase|pwd|credentials?|authorization|cookie|signature|dsn|connection[-_]?string|api[-_]?key|access[-_]?key|private[-_]?key|(?<![a-z0-9])auth(?![a-z0-9])|(?<![a-z0-9])key(?![a-z0-9])/i;
const CRED_VAL =
  /\bbearer\s+\S+|(?<![a-z0-9])sk-[a-z0-9_-]+|(?<![a-z0-9])gh[pousr]_[a-z0-9_]+|(?<![a-z0-9])akia[0-9a-z]{16}(?![a-z0-9])|[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]+:[^/\s@]+@|-----BEGIN[^-]{0,64}PRIVATE KEY-----|(?<![a-z0-9])xox[abpsr]-[a-z0-9-]+|(?<![a-z0-9])eyj[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+/i;
const [MAX_SCAN, MAX_DEPTH, MAX_ITEMS, MAX_STR, MAX_JSON, RESERVE] = [4096, 3, 8, 200, 2048, 24];
const [REDACTED, OMITTED] = ['[已脱敏]', '[已省略]'];
type Budget = { rem: number; stop: boolean };
function take(b: Budget, n: number) {
  if (b.stop || b.rem - n < RESERVE) {
    b.stop = true;
    return false;
  }
  b.rem -= n;
  return true;
}
const takeJson = (b: Budget, v: unknown, ex = 1) => take(b, JSON.stringify(v).length + ex);
const more = (b: Budget, left: number) => (b.stop ? OMITTED : `[还有 ${left} 项]`);
function sumVal(v: unknown, d: number, b: Budget): unknown {
  if (typeof v === 'string') {
    const s = CRED_VAL.test(v.length > MAX_SCAN ? v.slice(0, MAX_SCAN) : v)
      ? REDACTED
      : v.length > MAX_STR
        ? `${v.slice(0, MAX_STR)}…`
        : v;
    return takeJson(b, s) ? s : OMITTED;
  }
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
    const s = typeof v === 'number' && !Number.isFinite(v) ? null : v;
    return take(b, String(s).length + 1) ? s : OMITTED;
  }
  if (typeof v !== 'object') return null;
  if (!Array.isArray(v)) return sumRec(v as Record<string, unknown>, d, b);
  if (d > MAX_DEPTH) return takeJson(b, OMITTED, 2) ? [OMITTED] : [];
  const out: unknown[] = [];
  for (let i = 0; i < Math.min(v.length, MAX_ITEMS) && take(b, 2); i += 1)
    out.push(sumVal(v[i], d + 1, b));
  if (out.length < v.length) {
    const m = more(b, v.length - out.length);
    if (takeJson(b, m, 2)) out.push(m);
  }
  return out;
}
function sumRec(v: Record<string, unknown>, d: number, b: Budget): Record<string, unknown> {
  if (d > MAX_DEPTH) return takeJson(b, OMITTED, 7) ? { '…': OMITTED } : {};
  const out: Record<string, unknown> = {};
  const entries = Object.entries(v);
  let n = 0;
  for (const [k, item] of entries) {
    if (n >= MAX_ITEMS || !take(b, k.length + 6)) break;
    if (SENSITIVE_KEY.test(k)) {
      take(b, REDACTED.length + 2);
      out[k] = REDACTED;
    } else out[k] = sumVal(item, d + 1, b);
    n += 1;
  }
  if (n < entries.length) {
    const m = more(b, entries.length - n);
    if (takeJson(b, m, 7)) out['…'] = m;
  }
  return out;
}
export const summarizeToolArguments = (args: Record<string, unknown>) =>
  Object.keys(args).length === 0 ? null : sumRec(args, 1, { rem: MAX_JSON, stop: false });
