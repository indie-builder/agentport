import type { OpenAPI } from '@orpc/openapi';

type PathItem = NonNullable<OpenAPI.PathsObject[string]>;
type Resp = Exclude<
  NonNullable<NonNullable<PathItem['get']>['responses']>[string],
  OpenAPI.ReferenceObject
>;
type Schema = NonNullable<NonNullable<NonNullable<Resp['content']>[string]>['schema']>;

const obj = (properties: Record<string, Schema>): Schema => ({
  type: 'object',
  required: Object.keys(properties),
  properties,
});
const nullable = (schema: Schema): Schema => ({
  anyOf: [schema, { enum: [null] }],
});
const jsonResp = (description: string, schema: Schema): Resp => ({
  description,
  content: { 'application/json': { schema } },
});

const queueCounts = nullable(
  obj({
    waiting: { type: 'integer' },
    active: { type: 'integer' },
    completed: { type: 'integer' },
    failed: { type: 'integer' },
    delayed: { type: 'integer' },
    oldestWaitingMs: nullable({ type: 'integer' }),
  }),
);
const readiness = obj({
  status: { type: 'string', enum: ['ok', 'degraded'] },
  db: { type: 'string', enum: ['ok', 'error'] },
  redis: { type: 'string', enum: ['ok', 'error'] },
});

export const healthOpenAPIPaths: OpenAPI.PathsObject = {
  '/health/live': {
    servers: [{ url: '/' }],
    get: {
      operationId: 'healthLive',
      responses: { 200: jsonResp('进程存活', obj({ status: { type: 'string', const: 'ok' } })) },
    },
  },
  '/health/ready': {
    servers: [{ url: '/' }],
    get: {
      operationId: 'healthReady',
      responses: {
        200: jsonResp('PostgreSQL 与 Redis 可用', readiness),
        503: jsonResp('PostgreSQL 或 Redis 不可用', readiness),
      },
    },
  },
  '/health/metrics': {
    servers: [{ url: '/' }],
    get: {
      operationId: 'healthMetrics',
      description: '需要 operations.read 权限。',
      responses: {
        200: jsonResp(
          '进程、队列与数据库连通指标',
          obj({
            process: obj({
              uptimeSeconds: { type: 'number' },
              memoryRssBytes: { type: 'number' },
              bunVersion: { type: 'string' },
            }),
            queue: queueCounts,
            knowledgeQueue: queueCounts,
            db: obj({
              connected: { type: 'boolean' },
              pingMs: nullable({ type: 'number' }),
              maxConnections: nullable({ type: 'integer' }),
            }),
            redis: nullable(obj({ pingMs: { type: 'number' } })),
          }),
        ),
      },
    },
  },
};
