import * as S from '@agentport/shared';
import { LRUCache } from 'lru-cache';

import { canonicalJson, sha256Hex } from './runtime.js';

type PolicyRule = Omit<S.ContentPolicy, 'createdAt' | 'updatedAt' | 'description'>;
type Span = { start: number; end: number; replacement: string; priority: number };
export type ContentPolicyDecision = {
  action: 'allow' | 'redact' | 'block' | 'require_approval';
  text: string;
  policy: PolicyRule | null;
  matchDigest: string | null;
  snippet: string;
};
export const ACTION_RANK = { allow: 0, redact: 1, require_approval: 2, block: 3 } as const;
export const CONTENT_BLOCKED_MESSAGE = '内容命中安全策略，已阻止外发';

const SECRET_RULES = [
  { pattern: S.SECRET_PATTERNS.bearer, replacement: 'Bearer ***', priority: 0 },
  ...S.SECRET_PATTERNS.providerKeys.map((pattern) => ({ pattern, replacement: '[REDACTED]', priority: 1 })),
];
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PII_PATTERNS = [/(?<!\d)1[3-9]\d{9}(?!\d)/g, /(?<!\d)\d{17}[\dXx](?!\d)/g, /(?<!\d)\d{16,19}(?!\d)/g];
const UNSAFE_REGEX = { safe: false as const };
const regexCache = new LRUCache<string, RegExp | typeof UNSAFE_REGEX>({ max: 512 });

const MAX_REGEX_LENGTH = 1_000;
const MAX_REGEX_DEPTH = 8;
const MAX_REGEX_QUANTIFIER_BOUND = 100;
const MAX_REGEX_UNBOUNDED = 6;
const [B_DIGIT, B_ALPHA, B_SPACE, B_OTHER, B_ALL] = [1, 2, 4, 8, 15];

type AtomShape = { mask: number; literal?: string };

const charBucket = (ch: string): number => {
  if (ch >= '0' && ch <= '9') return B_DIGIT;
  if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') return B_ALPHA;
  if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') return B_SPACE;
  return B_OTHER;
};

const escapeMask = (next: string): number => {
  if (next === 'd') return B_DIGIT;
  if (next === 'D') return B_ALPHA | B_SPACE | B_OTHER;
  if (next === 'w') return B_DIGIT | B_ALPHA;
  if (next === 'W') return B_SPACE | B_OTHER;
  if (next === 's') return B_SPACE;
  if (next === 'S') return B_DIGIT | B_ALPHA | B_OTHER;
  if (next === 'p' || next === 'P') return B_ALL;
  if (next === 't' || next === 'r' || next === 'n' || next === 'f' || next === 'v') return B_SPACE;
  return charBucket(next);
};

function charClassMask(source: string, start: number, end: number): number {
  if (source[start + 1] === '^') return B_ALL;
  let mask = 0;
  for (let i = start + 1; i < end; i += 1) {
    const ch = source[i] ?? '';
    if (ch === '\\' && i + 1 < end) {
      i += 1;
      mask |= escapeMask(source[i] ?? '');
      continue;
    }
    if (i + 2 < end && source[i + 1] === '-') {
      const from = ch.charCodeAt(0);
      const to = (source[i + 2] ?? '').charCodeAt(0);
      if (from <= 0x39 && to >= 0x30) mask |= B_DIGIT;
      if ((from <= 0x5a && to >= 0x41) || (from <= 0x7a && to >= 0x61) || (from <= 0x5f && to >= 0x5f)) mask |= B_ALPHA;
      if (from <= 0x20 && to >= 0x09) mask |= B_SPACE;
      mask |= charBucket(ch) | charBucket(source[i + 2] ?? '');
      i += 2;
      continue;
    }
    mask |= charBucket(ch);
  }
  return mask || B_ALL;
}

const atomsOverlap = (a: AtomShape, b: AtomShape): boolean =>
  a.literal !== undefined && b.literal !== undefined ? a.literal === b.literal : (a.mask & b.mask) !== 0;

// 静态校验自定义正则复杂度，阻断嵌套量词、歧义交替量词（含 i 标志大小写折叠）、反向引用与相邻重叠无界量词等 ReDoS 模式。
function isSafeRegexPattern(source: string, caseInsensitive: boolean): boolean {
  if (!source || source.length > MAX_REGEX_LENGTH) return false;
  type GroupFrame = {
    hasQuantifier: boolean;
    hasAlt: boolean;
    ambiguousAlt: boolean;
    altFirsts: Set<string>;
    curFirst: string | null;
    atAltStart: boolean;
    isLookaround: boolean;
  };
  const makeFrame = (isLookaround: boolean): GroupFrame => ({
    hasQuantifier: false,
    hasAlt: false,
    ambiguousAlt: false,
    altFirsts: new Set(),
    curFirst: null,
    atAltStart: true,
    isLookaround,
  });
  const normLit = (s: string) => (caseInsensitive ? s.toLowerCase() : s);
  const stack: GroupFrame[] = [makeFrame(false)];
  let unboundedCount = 0;
  const seq = {
    lastGroup: null as GroupFrame | null,
    lastAtom: null as AtomShape | null,
    prevUnbounded: null as AtomShape | null,
    curUnbounded: null as AtomShape | null,
    hasAtom: false,
  };

  const advanceAtom = (atom: AtomShape | null, group: GroupFrame | null = null) => {
    seq.prevUnbounded = seq.curUnbounded;
    seq.curUnbounded = null;
    seq.lastAtom = atom;
    seq.lastGroup = group;
    seq.hasAtom = atom !== null;
  };
  const resetSequence = () => {
    seq.prevUnbounded = null;
    seq.curUnbounded = null;
    seq.lastAtom = null;
    seq.lastGroup = null;
    seq.hasAtom = false;
  };
  const recordAltFirst = (frame: GroupFrame, token: string) => {
    if (!frame.atAltStart) return;
    frame.atAltStart = false;
    frame.curFirst = token;
  };
  const closeBranch = (frame: GroupFrame) => {
    const key = frame.atAltStart || frame.curFirst === null ? '*' : frame.curFirst;
    if (key === '*' || frame.altFirsts.has(key)) frame.ambiguousAlt = true;
    else frame.altFirsts.add(key);
    frame.curFirst = null;
    frame.atAltStart = true;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? '';
    const top = stack.at(-1);
    if (!top) return false;

    if (ch === '\\') {
      const next = source[i + 1];
      if (next === undefined) return false;
      if ((next >= '1' && next <= '9') || next === 'k') return false;
      i += 1;
      if (next === 'b' || next === 'B') {
        resetSequence();
        continue;
      }
      const isClassEscape = 'dDwWsSpP'.includes(next);
      let literal: string | undefined;
      if (next === 'x') i += 2;
      else if (next === 'u') {
        if (source[i + 1] === '{') {
          const end = source.indexOf('}', i + 2);
          if (end < 0) return false;
          i = end;
        } else i += 4;
      } else if (next === 'p' || next === 'P') {
        if (source[i + 1] === '{') {
          const end = source.indexOf('}', i + 2);
          if (end < 0) return false;
          i = end;
        }
      } else if (next === 'c') i += 1;
      else if (!isClassEscape) literal = normLit(`\\${next}`);
      if (i >= source.length) return false;
      const mask = escapeMask(next);
      recordAltFirst(top, isClassEscape || literal === undefined ? '*' : literal);
      advanceAtom(literal !== undefined ? { mask, literal } : { mask });
      continue;
    }

    if (ch === '[') {
      const start = i;
      i += 1;
      if (source[i] === '^') i += 1;
      if (source[i] === ']') i += 1;
      while (i < source.length && source[i] !== ']') {
        if (source[i] === '\\') i += 1;
        i += 1;
      }
      if (i >= source.length) return false;
      recordAltFirst(top, '*');
      advanceAtom({ mask: charClassMask(source, start, i) });
      continue;
    }

    if (ch === '(') {
      if (stack.length >= MAX_REGEX_DEPTH + 1) return false;
      let isLookaround = false;
      if (source[i + 1] === '?') {
        const c2 = source[i + 2];
        const c3 = source[i + 3];
        if (c2 === '=' || c2 === '!') {
          isLookaround = true;
          i += 2;
        } else if (c2 === '<' && (c3 === '=' || c3 === '!')) {
          isLookaround = true;
          i += 3;
        } else if (c2 === ':') {
          i += 2;
        } else if (c2 === '<') {
          const end = source.indexOf('>', i + 3);
          if (end < 0) return false;
          i = end;
        }
      }
      stack.push(makeFrame(isLookaround));
      resetSequence();
      continue;
    }

    if (ch === '|') {
      top.hasAlt = true;
      closeBranch(top);
      resetSequence();
      continue;
    }

    if (ch === ')') {
      if (stack.length <= 1) return false;
      const frame = stack.pop();
      if (!frame) return false;
      if (frame.hasAlt) closeBranch(frame);
      const parent = stack.at(-1);
      if (!parent) return false;
      if (frame.hasQuantifier) parent.hasQuantifier = true;
      recordAltFirst(parent, frame.hasAlt || frame.curFirst === null ? '*' : frame.curFirst);
      advanceAtom({ mask: B_ALL }, frame);
      continue;
    }

    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      let min = 0;
      let max = Number.POSITIVE_INFINITY;
      let isQuantifier = true;
      if (ch === '+') min = 1;
      else if (ch === '?') max = 1;
      else if (ch === '{') {
        const m = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(i));
        if (!m) {
          isQuantifier = false;
        } else {
          min = Number(m[1]);
          max = m[2] === undefined ? min : m[2] === '' ? Number.POSITIVE_INFINITY : Number(m[2]);
          if (min > MAX_REGEX_QUANTIFIER_BOUND || (Number.isFinite(max) && max > MAX_REGEX_QUANTIFIER_BOUND))
            return false;
          if (Number.isFinite(max) && max < min) return false;
          i += m[0].length - 1;
        }
      }
      if (isQuantifier) {
        if (!seq.hasAtom) return false;
        if (source[i + 1] === '?') i += 1;
        const isRepeating = max > 1;
        const isUnbounded = !Number.isFinite(max);
        if (isUnbounded) {
          unboundedCount += 1;
          if (unboundedCount > MAX_REGEX_UNBOUNDED) return false;
        }
        if (
          seq.lastGroup &&
          isRepeating &&
          (seq.lastGroup.hasQuantifier || seq.lastGroup.isLookaround || seq.lastGroup.ambiguousAlt)
        )
          return false;
        if (isRepeating || min !== max) top.hasQuantifier = true;
        if (
          isUnbounded &&
          seq.prevUnbounded !== null &&
          seq.lastAtom !== null &&
          atomsOverlap(seq.prevUnbounded, seq.lastAtom)
        )
          return false;
        seq.curUnbounded = isUnbounded ? seq.lastAtom : null;
        seq.prevUnbounded = null;
        seq.lastGroup = null;
        seq.hasAtom = false;
        continue;
      }
    }

    if (ch === '^' || ch === '$') {
      resetSequence();
      continue;
    }

    if (ch === '.') {
      recordAltFirst(top, '*');
      advanceAtom({ mask: B_ALL });
    } else {
      const lit = normLit(ch);
      recordAltFirst(top, lit);
      advanceAtom({ mask: charBucket(ch), literal: lit });
    }
  }

  return stack.length === 1;
}

function cachedRegExp(source: string, flags: string): RegExp {
  const key = `${flags}\0${source}`;
  const hit = regexCache.get(key);
  if (hit instanceof RegExp) {
    hit.lastIndex = 0;
    return hit;
  }
  const compiled = new RegExp(source, flags);
  regexCache.set(key, compiled);
  compiled.lastIndex = 0;
  return compiled;
}

function safeCustomRegExp(source: string, flags: string): RegExp | null {
  const key = `custom\0${flags}\0${source}`;
  const hit = regexCache.get(key);
  if (hit !== undefined) {
    if (!(hit instanceof RegExp)) return null;
    hit.lastIndex = 0;
    return hit;
  }
  if (!isSafeRegexPattern(source, flags.includes('i'))) {
    regexCache.set(key, UNSAFE_REGEX);
    return null;
  }
  try {
    const compiled = new RegExp(source, flags);
    regexCache.set(key, compiled);
    compiled.lastIndex = 0;
    return compiled;
  } catch {
    regexCache.set(key, UNSAFE_REGEX);
    return null;
  }
}

function patternSpans(re: RegExp, text: string, replacement = '[REDACTED]', priority = 1): Span[] {
  const compiled = re.flags.includes('g') ? re : cachedRegExp(re.source, `${re.flags}g`);
  compiled.lastIndex = 0;
  return [...text.matchAll(compiled)].flatMap((m) =>
    m[0].length && m.index !== undefined ? [{ start: m.index, end: m.index + m[0].length, replacement, priority }] : [],
  );
}
function policySpans(p: PolicyRule, text: string): Span[] {
  const flags = p.caseSensitive ? 'g' : 'gi';
  if (p.matchType === 'keyword')
    return p.pattern ? patternSpans(cachedRegExp(S.escapeRegExp(p.pattern), flags), text) : [];
  if (p.matchType === 'regex') {
    const re = safeCustomRegExp(p.pattern, flags);
    return re ? patternSpans(re, text) : [];
  }
  if (p.matchType === 'secret')
    return SECRET_RULES.flatMap((r) => patternSpans(r.pattern, text, r.replacement, r.priority));
  return [
    ...PII_PATTERNS.flatMap((re) => patternSpans(re, text)),
    ...(text.includes('@') ? patternSpans(EMAIL_RE, text) : []),
  ];
}
function applySpans(text: string, spans: Span[]): string {
  const merged: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = merged.at(-1);
    if (last && s.start < last.end) {
      last.end = Math.max(last.end, s.end);
      if (s.priority >= last.priority) Object.assign(last, { replacement: s.replacement, priority: s.priority });
    } else merged.push({ ...s });
  }
  let pos = 0;
  const out = merged.map(({ start, end, replacement }) => {
    const p = text.slice(pos, start) + replacement;
    pos = end;
    return p;
  });
  return out.join('') + text.slice(pos);
}

export function evaluateContentPolicy(i: {
  text: string;
  policies: PolicyRule[];
  direction?: S.ContentPolicyDirection;
  agentId?: string | null;
}): ContentPolicyDecision {
  const matches = i.policies.flatMap((policy) => {
    if (
      !policy.enabled ||
      (i.direction !== undefined && policy.direction !== i.direction) ||
      (policy.agentId !== null && policy.agentId !== i.agentId)
    )
      return [];
    const spans = policySpans(policy, i.text);
    return spans.length ? [{ policy, spans }] : [];
  });
  if (!matches.length)
    return { action: 'allow', text: i.text, policy: null, matchDigest: null, snippet: i.text.slice(0, 160) };
  const top = matches.reduce((a, b) => (ACTION_RANK[b.policy.action] > ACTION_RANK[a.policy.action] ? b : a));
  const allSpans = matches.flatMap((m) => m.spans);
  const redacted = applySpans(i.text, allSpans);
  const redactOnly =
    top.policy.action === 'require_approval'
      ? matches.flatMap((m) => (m.policy.action === 'redact' ? m.spans : []))
      : null;
  const digestSrc = allSpans
    .map((s) => i.text.slice(s.start, s.end))
    .sort()
    .join('\n');
  return {
    action: top.policy.action,
    text: redactOnly ? applySpans(i.text, redactOnly) : redacted,
    policy: top.policy,
    matchDigest: sha256Hex(digestSrc).slice(0, 32),
    snippet: redacted.slice(0, 160),
  };
}

type ApprovalMode = 'allow' | 'ask' | 'deny';
const APPROVAL_RANK: Record<ApprovalMode, number> = { allow: 0, ask: 1, deny: 2 };
export const outboundAuthDigest = (material: Record<string, string> | string | null | undefined): string =>
  sha256Hex(material == null ? '' : typeof material === 'string' ? material : canonicalJson(material));

export function evaluateToolApproval(
  baseline: ApprovalMode,
  rules: readonly ({ id: string; version: number; approvalMode: ApprovalMode; enabled: boolean } & Record<
    'agentId' | 'serverId' | 'toolId' | 'role' | 'httpMethod' | 'pathTemplate',
    string | null
  >)[],
  ctx: Record<'serverId' | 'toolId' | 'method' | 'pathTemplate' | 'baseUrl' | 'paramsIn', string> & {
    agentId: string | null;
    authDigest?: string | null;
    globalPolicyVersion?: number;
    roles: readonly string[];
  },
) {
  const matchedRules = rules
    .filter(
      (r) =>
        r.enabled &&
        (['agentId', 'serverId', 'toolId', 'pathTemplate'] as const).every((k) => r[k] === null || r[k] === ctx[k]) &&
        (r.role === null || ctx.roles.includes(r.role)) &&
        (r.httpMethod === null || r.httpMethod === ctx.method),
    )
    .map(({ id, version, approvalMode }) => ({ id, version, approvalMode }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const effectiveMode = matchedRules.reduce<ApprovalMode>(
    (acc, r) => (APPROVAL_RANK[r.approvalMode] > APPROVAL_RANK[acc] ? r.approvalMode : acc),
    baseline,
  );
  const { serverId, toolId, method, pathTemplate, baseUrl, paramsIn, agentId } = ctx;
  const payload = {
    v: 2,
    globalPolicyVersion: ctx.globalPolicyVersion ?? 1,
    serverId,
    toolId,
    method,
    pathTemplate,
    baseUrl,
    paramsIn,
    authDigest: ctx.authDigest ?? null,
    agentId,
    roles: [...ctx.roles].sort(),
    baseline,
    effectiveMode,
    matched: matchedRules,
  };
  return { effectiveMode, baseline, matchedRules, decisionHash: sha256Hex(canonicalJson(payload)) };
}

export type EvalCaseSnapshot = Record<'id' | 'name' | 'prompt' | 'expectation', string> & {
  judgeMode: S.EvalJudgeMode;
  expectedTools?: string[] | null;
  forbiddenTools?: string[] | null;
};
export type EvalComparisonRow = S.EvalComparison['rows'][number];
export type EvalComparisonStatus = EvalComparisonRow['status'];
export type EvalResultRow = NonNullable<EvalComparisonRow['base']>;
export type StoredEvalResult = EvalResultRow & { id: string; caseSnapshot: EvalCaseSnapshot | null };
export const toPublicResult = ({ id: _id, caseSnapshot: _snap, ...rest }: StoredEvalResult): EvalResultRow => rest;

const snapKey = (s: EvalCaseSnapshot | null) =>
  s &&
  JSON.stringify({
    prompt: s.prompt,
    expectation: s.expectation,
    judgeMode: s.judgeMode ?? 'contains',
    expectedTools: [...new Set(s.expectedTools ?? [])].sort(),
    forbiddenTools: [...new Set(s.forbiddenTools ?? [])].sort(),
  });

export function compareResults(baseRows: StoredEvalResult[], headRows: StoredEvalResult[]): EvalComparisonRow[] {
  const group = (rows: StoredEvalResult[]) => {
    const [map, loose] = [new Map<string, StoredEvalResult[]>(), [] as StoredEvalResult[]];
    for (const r of rows) {
      const k = r.caseSnapshot?.id ?? r.caseId;
      if (k === null) loose.push(r);
      else (map.get(k) ?? map.set(k, []).get(k))?.push(r);
    }
    return { map, loose };
  };
  const [base, head] = [group(baseRows), group(headRows)];
  const out: EvalComparisonRow[] = [];
  const solo = (side: 'base' | 'head', r: StoredEvalResult, status: EvalComparisonStatus, key = `${side}:${r.id}`) =>
    out.push({
      key,
      status,
      base: side === 'base' ? toPublicResult(r) : null,
      head: side === 'head' ? toPublicResult(r) : null,
    });
  for (const r of base.loose) solo('base', r, 'unverified');
  for (const [k, bg] of base.map) {
    const hg = head.map.get(k) ?? [];
    if (bg.length > 1 || hg.length > 1) {
      for (const r of bg) solo('base', r, 'unverified');
      for (const r of hg) solo('head', r, 'unverified');
    } else if (bg[0]) {
      const [b, h] = [bg[0], hg[0]];
      if (!h) {
        solo('base', b, 'base_only', k);
        continue;
      }
      const [bi, hi] = [snapKey(b.caseSnapshot), snapKey(h.caseSnapshot)];
      const status: EvalComparisonStatus =
        !bi || !hi
          ? 'unverified'
          : bi !== hi
            ? 'changed_inputs'
            : b.passed === h.passed
              ? 'unchanged'
              : h.passed
                ? 'improved'
                : 'regressed';
      out.push({ key: k, status, base: toPublicResult(b), head: toPublicResult(h) });
    }
  }
  for (const r of head.loose) solo('head', r, 'unverified');
  for (const [k, hg] of head.map) {
    if (!base.map.has(k))
      for (const r of hg)
        solo('head', r, hg.length > 1 ? 'unverified' : 'head_only', hg.length > 1 ? `head:${r.id}` : k);
  }
  return out;
}
