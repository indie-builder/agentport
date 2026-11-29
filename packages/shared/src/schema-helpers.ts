import { z } from 'zod';
import { DEFAULT_JOB_RETENTION } from './run-stream.js';
import { hasEmbeddedCredentials, parseUrl } from './url.js';
import { utf8Bytes } from './utf8.js';

export const reqStr = z.string().min(1);
export const nullStr = z.string().nullable();
export const optStr = z.string().optional();
export const strList = z.array(z.string());
export const int = z.number().int();
export const nonNegInt = z.number().int().nonnegative();
export const posInt = z.number().int().positive();
export const nonNegSafeInt = z.number().int().nonnegative().safe();
export const isoTimestamp = z.iso.datetime();
export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
export const jsonRecord = z.record(z.string(), z.unknown());
export const stringMap = z.record(z.string(), z.string());
export const decisionSchema = z.enum(['approve', 'reject']);
export const httpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export const timestamps = { createdAt: z.string(), updatedAt: z.string() };
export const entityMeta = { id: z.string(), ...timestamps };

export const trimmedStr = (max: number) => z.string().trim().min(1).max(max);

export const nonBlankStr = (max: number, message = '不能为空') =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0, { message });

export const noNewlineStr = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !/[\r\n]/.test(value), '显示名不能包含换行');

export const relativePathSchema = (max: number, message: string) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/, message);

export const maxUtf8Bytes =
  (limit: number) =>
  (value: string): boolean =>
    utf8Bytes(value) <= limit;

export function hasNoUrlCredentials(value: string): boolean {
  const url = parseUrl(value);
  return url !== null && !hasEmbeddedCredentials(url);
}

type UnwrapDefault<T extends z.core.SomeType> = T extends z.ZodDefault<infer Inner> ? Inner : T;
type OptionalPatchField<T extends z.core.SomeType> =
  UnwrapDefault<T> extends z.ZodOptional<infer _>
    ? UnwrapDefault<T>
    : z.ZodOptional<UnwrapDefault<T>>;
type PatchShape<Shape extends z.ZodRawShape> = {
  [K in keyof Shape]: OptionalPatchField<Shape[K]>;
};

export function patchSchema<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  const shape = Object.fromEntries(
    Object.entries(schema.shape).map(([key, field]) => {
      const unwrapped = field instanceof z.ZodDefault ? field.unwrap() : field;
      return [key, unwrapped instanceof z.ZodOptional ? unwrapped : z.optional(unwrapped)];
    }),
  ) as PatchShape<Shape>;
  return z.object(shape);
}

export function jobEnqueueOptions(jobId: string, attempts = 1, backoffDelay?: number) {
  return {
    jobId,
    attempts,
    ...(backoffDelay !== undefined
      ? { backoff: { type: 'exponential' as const, delay: backoffDelay } }
      : {}),
    ...DEFAULT_JOB_RETENTION,
  };
}
