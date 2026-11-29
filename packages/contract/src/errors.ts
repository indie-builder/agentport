import { ERROR_META, type ErrorCode, problemSchema } from '@agentport/shared';
import { z } from 'zod';

const errorFor = <const T extends ErrorCode>(code: T) => ({
  status: ERROR_META[code].status,
  data: problemSchema.extend({ code: z.literal(code) }),
});
type ContractError = ReturnType<typeof errorFor>;

export const domainErrors = <T extends readonly ErrorCode[]>(...codes: T) =>
  Object.fromEntries(codes.map((code) => [code, errorFor(code)])) as {
    [K in T[number]]: ContractError;
  };

const codesA = [
  'INVALID_INPUT',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
] as const;
const codesB = [
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'RESPONSE_INVALID',
] as const;
const contractCodes = [...codesA, ...codesB, 'SERVICE_UNAVAILABLE', 'UPSTREAM_FAILED'] as const;
export const contractErrors = domainErrors(...contractCodes) satisfies Record<
  string,
  ContractError
>;

export type DomainErrorCode =
  | 'INVALID_URL'
  | 'INVALID_REFERENCE'
  | 'AGENT_DISABLED'
  | 'AGENT_BUDGET_EXCEEDED'
  | 'BUDGET_EXCEEDED'
  | 'CONTENT_BLOCKED'
  | 'CONTENT_APPROVAL_REQUIRED'
  | 'EVAL_RUN_IN_PROGRESS'
  | 'BASE_MISMATCH'
  | 'BASE_DISABLED'
  | 'DOCUMENT_NOT_FOUND'
  | 'WIKI_NOT_FOUND'
  | 'VERSION_NOT_CURRENT'
  | 'CONFLICT'
  | 'CONFLICT_STALE';
type _ErrorsCoverage =
  Exclude<ErrorCode, keyof typeof contractErrors | DomainErrorCode> extends never ? true : never;

const statusCodes = new Map<number, ErrorCode>(
  [...contractCodes, 'CONFLICT' as const].map((code) => [ERROR_META[code].status, code]),
);

export const errorCodeForStatus = (status: number): ErrorCode =>
  statusCodes.get(status) ?? 'INTERNAL_ERROR';
