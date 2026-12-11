import { Plus, Trash2 } from 'lucide-react';
import type { ComponentProps, MouseEvent, ReactNode, RefObject } from 'react';
import {
  type FieldArrayPath,
  type FieldError as RhfErr,
  type FieldValues,
  useFieldArray,
  type UseFormReturn,
} from 'react-hook-form';
import { z } from 'zod';

import type { DataColumn } from '../../components/data-table.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import * as Fd from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { fieldErrors } from '../../lib/form.js';
import { shortId } from '../../lib/format.js';

export const PRE_CLS =
  'max-h-60 max-w-full overflow-y-auto overscroll-contain rounded-lg bg-chip p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-fg';
export type BadgeTone = NonNullable<ComponentProps<typeof StatusBadge>['tone']>;

export const muted = (v: ReactNode) => <span className="text-muted-foreground">{v}</span>;
export const mono = (v: string, cls = 'text-muted-foreground') => (
  <code className={`font-mono text-xs ${cls}`} title={v}>
    {v}
  </code>
);
export const sb = (tone: BadgeTone, children: ReactNode) => <StatusBadge tone={tone}>{children}</StatusBadge>;
export const col = <T,>(
  id: string,
  header: string,
  width: string,
  cell: (row: T) => ReactNode,
  o?: Omit<DataColumn<T>, 'id' | 'header' | 'width' | 'cell'>,
): DataColumn<T> => ({ id, header, width, cell, ...o });
export const onlineBadge = (id: string | null) =>
  id ? <Badge variant="secondary">在线 {shortId(id)}</Badge> : <Badge variant="outline">未发布</Badge>;
export const focusOf = (ref: RefObject<HTMLElement | null>) => () => (ref.current?.isConnected ? ref.current : null);
export const pickTrigger =
  <T,>(ref: RefObject<HTMLElement | null>, set: (v: T) => void, v: T) =>
  (e: MouseEvent<HTMLElement>) => {
    ref.current = e.currentTarget;
    set(v);
  };
export const SmBtn = ({ variant = 'outline', ...p }: ComponentProps<typeof Button>) => (
  <Button variant={variant} size="sm" {...p} />
);

export type KvRow = { key: string; value: string };
type KvErr = { key?: RhfErr; value?: RhfErr } | undefined;
export type DupFn = (i: number, prev: number) => string;
export const kvRowSchema = z.array(z.object({ key: z.string(), value: z.string() }));
export const firstMsg = (issues: z.ZodIssue[], fb: string) =>
  issues[0] ? (Object.values(fieldErrors([issues[0]]))[0] ?? issues[0].message) : fb;

export function scanKv(rows: KvRow[], keyName: string, dup: DupFn) {
  const issues: Array<{ index: number; message: string }> = [];
  const seen = new Map<string, number>();
  const entries: Array<[string, string]> = [];
  for (const [i, { key, value }] of rows.entries()) {
    const k = key.trim();
    if (!k && !value) continue;
    if (!k) issues.push({ index: i, message: `第 ${i + 1} 行：请填写${keyName}` });
    else if (seen.has(k)) issues.push({ index: i, message: dup(i, seen.get(k) ?? 0) });
    else {
      seen.set(k, i);
      entries.push([k, value]);
    }
  }
  return { issues, record: Object.fromEntries(entries) as Record<string, string> };
}

export function refineKv(
  ctx: z.RefinementCtx,
  path: string,
  rows: KvRow[],
  keyName: string,
  dup: DupFn,
  emptyMsg: string | null,
  rec: { keyType: z.ZodType<string>; valueType: z.ZodType<string> },
  skipEmpty: boolean,
) {
  const { issues } = scanKv(rows, keyName, dup);
  for (const iss of issues) ctx.addIssue({ code: 'custom', path: [path, iss.index, 'key'], message: iss.message });
  if (!rows.some((r) => r.key.trim() || r.value)) {
    if (emptyMsg) ctx.addIssue({ code: 'custom', path: [path], message: emptyMsg });
    return;
  }
  if (issues.length > 0) return;
  for (const [i, row] of rows.entries()) {
    if (skipEmpty && !row.key.trim() && !row.value) continue;
    for (const [f, s] of [
      ['key', rec.keyType],
      ['value', rec.valueType],
    ] as const) {
      const p = s.safeParse(f === 'key' ? row.key.trim() : row.value);
      if (!p.success)
        ctx.addIssue({
          code: 'custom',
          path: [path, i, f],
          message: firstMsg(p.error.issues, '格式无效'),
        });
    }
  }
}

export function KeyValueRows<T extends FieldValues>(p: {
  form: UseFormReturn<T>;
  name: FieldArrayPath<T>;
  prefix: string;
  labels: readonly [string, string, string, string];
  disabled: boolean;
  secret?: boolean;
  extra?: ReactNode;
}) {
  const { fields, append, remove } = useFieldArray({ control: p.form.control, name: p.name });
  const [kLbl, vLbl, rmLbl, addLbl] = p.labels;
  const err = p.form.formState.errors[p.name as keyof T] as
    ({ root?: RhfErr; message?: string } & Record<number, KvErr>) | undefined;
  const rootErr = err?.root?.message ?? err?.message;
  const rootId = `${p.prefix}-err`;
  return (
    <>
      <div className="flex flex-col gap-2">
        {fields.map((row, i) => {
          const [ke, ve] = [err?.[i]?.key?.message, err?.[i]?.value?.message];
          const kd = ke ? `${p.prefix}-${i}-k` : i === 0 && rootErr ? rootId : undefined;
          const parts = [
            ['key', kLbl, 'w-40 shrink-0', ke, kd, false],
            ['value', vLbl, 'min-w-0 flex-1', ve, ve ? `${p.prefix}-${i}-v` : undefined, p.secret],
          ] as const;
          return (
            <div key={row.id} className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                {parts.map(([f, lbl, cls, msg, desc, sec]) => (
                  <Input
                    key={f}
                    {...p.form.register(`${p.name}.${i}.${f}` as never)}
                    aria-label={`第 ${i + 1} 项${lbl}`}
                    placeholder={f}
                    className={`${cls} font-mono text-xs`}
                    autoComplete="off"
                    disabled={p.disabled}
                    aria-invalid={Boolean(msg)}
                    aria-describedby={desc}
                    {...(sec ? { 'data-agent-secret': true } : {})}
                  />
                ))}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`移除第 ${i + 1} 项${rmLbl}`}
                  disabled={p.disabled}
                  onClick={() => remove(i)}
                >
                  <Trash2 />
                </Button>
              </div>
              <Fd.FieldError id={`${p.prefix}-${i}-k`}>{ke}</Fd.FieldError>
              <Fd.FieldError id={`${p.prefix}-${i}-v`}>{ve}</Fd.FieldError>
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <SmBtn
          type="button"
          disabled={p.disabled}
          aria-invalid={Boolean(rootErr)}
          aria-describedby={rootErr ? rootId : undefined}
          onClick={() => append({ key: '', value: '' } as never)}
        >
          <Plus data-icon="inline-start" /> {addLbl}
        </SmBtn>
        {p.extra}
      </div>
      <Fd.FieldError id={rootId}>{rootErr}</Fd.FieldError>
    </>
  );
}
