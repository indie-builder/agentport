import { type ShouldBlockFn, useBlocker } from '@tanstack/react-router';
import type { FieldValues, Path, UseFormReturn } from 'react-hook-form';
import { z } from 'zod';

import { ApiError } from './orpc.js';

type ZodErrorMap = NonNullable<NonNullable<Parameters<typeof z.config>[0]>['customError']>;
type ZodIssueLike = Parameters<ZodErrorMap>[0];

function formatZodIssue(i: ZodIssueLike): string | undefined {
  if (i.code === 'too_small') {
    if (i.origin === 'string')
      return typeof i.minimum === 'number' && i.minimum > 1
        ? `至少需要 ${i.minimum} 个字符，请补充后再保存`
        : '不能为空，请填写后再保存';
    if (i.origin === 'array') return `至少需要 ${String(i.minimum)} 项，请补充后再保存`;
    if (['number', 'int', 'bigint'].includes(i.origin))
      return `必须${i.inclusive ? '大于或等于' : '大于'} ${String(i.minimum)}，请调整后再保存`;
  } else if (i.code === 'too_big') {
    if (i.origin === 'string') return `最多 ${String(i.maximum)} 个字符，请精简后再保存`;
    if (i.origin === 'array') return `最多 ${String(i.maximum)} 项，请减少后再保存`;
    if (['number', 'int', 'bigint'].includes(i.origin))
      return `必须${i.inclusive ? '小于或等于' : '小于'} ${String(i.maximum)}，请调整后再保存`;
  } else if (i.code === 'invalid_format') {
    return i.format === 'url' ? '请填写完整地址，例如 https://example.com' : '格式不正确，请检查后重新填写';
  } else if (i.code === 'invalid_type') return '请填写有效内容';
  return undefined;
}

const zhZodErrorMap: ZodErrorMap = (issue) => formatZodIssue(issue);

let zodConfigured = false;
export function installZodChineseErrors(): void {
  if (zodConfigured) return;
  zodConfigured = true;
  z.config({ ...z.locales.zhCN(), customError: zhZodErrorMap });
}
installZodChineseErrors();

export function useFormBlocker(
  dirty: boolean,
  pending: boolean,
  o?: {
    ignoreSamePath?: boolean;
    allowNavigation?: (args: Parameters<ShouldBlockFn>[0]) => boolean;
  },
) {
  const blocker = useBlocker({
    shouldBlockFn: (args) => {
      if (args && (o?.allowNavigation?.(args) || (o?.ignoreSamePath && args.current.pathname === args.next.pathname)))
        return false;
      return dirty || pending;
    },
    withResolver: true,
    enableBeforeUnload: dirty || pending,
  });
  return { ...blocker, proceed: () => !pending && blocker.proceed?.() };
}

type FieldMsgs = {
  tooSmall?: string | undefined;
  tooBig?: string | undefined;
  invalidFormat?: string | undefined;
  invalidType?: string | undefined;
};
const MSG_MAP: Record<string, keyof FieldMsgs> = {
  too_small: 'tooSmall',
  too_big: 'tooBig',
  invalid_format: 'invalidFormat',
  invalid_type: 'invalidType',
};

export const withFieldMessages = <TIn, TOut = TIn>(
  base: z.ZodType<TOut, TIn>,
  schema: z.ZodType,
  messages: FieldMsgs,
  o?: { allowEmpty?: boolean | undefined },
) =>
  base.superRefine((value, ctx) => {
    if (o?.allowEmpty && value === '') return;
    const p = schema.safeParse(value);
    if (p.success) return;
    for (const i of p.error.issues) {
      const k = MSG_MAP[i.code];
      ctx.addIssue({ code: 'custom', message: (k ? messages[k] : undefined) ?? i.message });
    }
  });

const WRAPPERS = new Set(['body', 'query', 'params']);
function fieldPath(ptr: string): string {
  const segs = ptr.split('/');
  if (segs[0] === '') segs.shift();
  if (WRAPPERS.has(segs[0] ?? '')) segs.shift();
  return segs.map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~')).join('.');
}

export function applyProblemToForm<TValues extends FieldValues>(
  form: Pick<UseFormReturn<TValues>, 'setError'>,
  error: unknown,
): boolean {
  if (!(error instanceof ApiError)) return false;
  const raw = error.errors?.length ? error.errors : error.path ? [{ path: error.path, message: error.message }] : [];
  const targets = raw.map((i) => ({ name: fieldPath(i.path), message: i.message })).filter((i) => i.name !== '');
  if (!targets.length) return false;
  const el = document.activeElement;
  const typing = el instanceof HTMLElement && (el.matches('input, textarea, select') || el.isContentEditable);
  for (const [idx, t] of targets.entries()) {
    form.setError(
      t.name as Path<TValues>,
      { type: 'server', message: t.message },
      { shouldFocus: idx === 0 && !typing },
    );
  }
  return true;
}

export function fieldErrors(issues: z.ZodIssue[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of issues) {
    const msg = i.code === 'custom' ? i.message : (formatZodIssue(i as ZodIssueLike) ?? '请检查这项内容后重试');
    out[i.path.map(String).join('.') || 'form'] ??= msg;
  }
  return out;
}
