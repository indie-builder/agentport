FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS bun
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS base
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /repo

FROM base AS manifests
COPY package.json bun.lock .npmrc ./
COPY packages/api/package.json packages/api/
COPY packages/cli/package.json packages/cli/
COPY packages/contract/package.json packages/contract/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/sandbox/package.json packages/sandbox/
COPY packages/sdk/package.json packages/sdk/
COPY packages/shared/package.json packages/shared/
COPY packages/web/package.json packages/web/
COPY packages/worker/package.json packages/worker/

FROM bun AS build-backend
WORKDIR /repo
COPY scripts/emit-backend-dist.ts scripts/check-dist-fresh.ts ./scripts/
COPY packages/shared ./packages/shared
COPY packages/contract ./packages/contract
COPY packages/core ./packages/core
COPY packages/db ./packages/db
COPY packages/api ./packages/api
COPY packages/worker ./packages/worker
RUN bun scripts/emit-backend-dist.ts --packages=shared,contract,core,db,api,worker

FROM manifests AS build-web
RUN --mount=type=cache,id=bun-cache,target=/root/.bun/install/cache bun install --frozen-lockfile --filter @agentport/web
COPY tsconfig.base.json ./
COPY --from=build-backend /repo/packages/shared/dist packages/shared/dist
COPY --from=build-backend /repo/packages/contract/dist packages/contract/dist
COPY --from=build-backend /repo/packages/core/dist packages/core/dist
COPY packages/web ./packages/web
RUN bun run --filter @agentport/web build

FROM bun AS build-sandbox
WORKDIR /repo
COPY scripts/emit-backend-dist.ts scripts/check-dist-fresh.ts ./scripts/
COPY packages/shared ./packages/shared
COPY packages/sandbox ./packages/sandbox
RUN bun scripts/emit-backend-dist.ts --packages=shared,sandbox

FROM manifests AS production-api-deps
RUN --mount=type=cache,id=bun-cache,target=/root/.bun/install/cache bun install --production --frozen-lockfile --filter @agentport/api --filter @agentport/db

FROM production-api-deps AS production-api
COPY --from=build-backend /repo/packages/api/dist packages/api/dist
COPY --from=build-backend /repo/packages/contract/dist packages/contract/dist
COPY --from=build-backend /repo/packages/core/dist packages/core/dist
COPY --from=build-backend /repo/packages/db/dist packages/db/dist
COPY --from=build-backend /repo/packages/db/scripts packages/db/scripts
COPY --from=build-backend /repo/packages/db/migrations packages/db/migrations
COPY --from=build-backend /repo/packages/shared/dist packages/shared/dist

FROM manifests AS production-worker-deps
RUN --mount=type=cache,id=bun-cache,target=/root/.bun/install/cache bun install --production --frozen-lockfile --filter @agentport/worker

FROM production-worker-deps AS production-worker
COPY --from=build-backend /repo/packages/core/dist packages/core/dist
COPY --from=build-backend /repo/packages/db/dist packages/db/dist
COPY --from=build-backend /repo/packages/shared/dist packages/shared/dist
COPY --from=build-backend /repo/packages/worker/dist packages/worker/dist

FROM manifests AS production-sandbox
RUN --mount=type=cache,id=bun-cache,target=/root/.bun/install/cache bun install --production --frozen-lockfile --filter @agentport/sandbox
COPY --from=build-sandbox /repo/packages/sandbox/dist packages/sandbox/dist
COPY --from=build-sandbox /repo/packages/shared/dist packages/shared/dist

FROM base AS sandbox
RUN apk add --no-cache git poppler-utils bash \
 && command -v bash \
 && bash --version | grep -q 'GNU bash' \
 && command -v pdftoppm \
 && command -v pdfinfo
ENV NODE_ENV=production
WORKDIR /app
COPY --from=production-sandbox --chown=node:node /repo ./
RUN ln -s packages/sandbox/dist dist \
 && test -f dist/runner.js \
 && test -f dist/session-supervisor.js \
 && bun -e "const {createRequire}=require('node:module');const base=createRequire('/app/packages/sandbox/package.json');const sdk=createRequire(base.resolve('@anthropic-ai/claude-agent-sdk'));const cli=sdk.resolve('@anthropic-ai/claude-agent-sdk-linux-'+process.arch+'-musl/claude');if(!(require('node:fs').statSync(cli).mode&0o111))throw new Error('SDK native CLI is not executable: '+cli)"
RUN mkdir -p /home/node/.claude && chown node:node /home/node/.claude
ENV CLAUDE_CONFIG_DIR=/home/node/.claude
USER node
ENTRYPOINT ["bun", "dist/runner.js"]

FROM bun AS runtime-api
RUN rm -rf /usr/local/bun-node-fallback-bin \
 && test ! -e /usr/local/bun-node-fallback-bin/node \
 && bun --version
ENV NODE_ENV=production
WORKDIR /app
COPY --from=production-api --chown=1000:1000 /repo ./
COPY --from=build-web --chown=1000:1000 /repo/packages/web/dist ./web
USER bun
EXPOSE 3000
CMD ["bun", "packages/api/dist/index.js"]

FROM bun AS runtime-worker
RUN apk add --no-cache docker-cli docker-cli-buildx \
 && rm -rf /usr/local/bun-node-fallback-bin \
 && test ! -e /usr/local/bun-node-fallback-bin/node \
 && bun --version
ENV NODE_ENV=production
WORKDIR /app
COPY --from=production-worker --chown=1000:1000 /repo ./
USER bun
CMD ["bun", "packages/worker/dist/index.js"]
