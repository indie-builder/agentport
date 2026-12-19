FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS bun

FROM bun AS manifests
WORKDIR /repo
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

FROM manifests AS build-web
RUN --mount=type=cache,id=bun-cache,target=/root/.bun/install/cache bun install --frozen-lockfile --filter @agentport/web
COPY tsconfig.base.json ./
COPY packages/shared/src packages/shared/src
COPY packages/contract/src packages/contract/src
COPY packages/core/src packages/core/src
COPY packages/web ./packages/web
RUN bun --bun run --filter @agentport/web build

FROM manifests AS production-api-deps
RUN --mount=type=cache,id=bun-cache,target=/root/.bun/install/cache bun install --production --frozen-lockfile --filter @agentport/api --filter @agentport/db

FROM production-api-deps AS production-api
COPY packages/api/src packages/api/src
COPY packages/contract/src packages/contract/src
COPY packages/core/src packages/core/src
COPY packages/db/src packages/db/src
COPY packages/db/scripts packages/db/scripts
COPY packages/db/migrations packages/db/migrations
COPY packages/shared/src packages/shared/src

FROM manifests AS production-worker-deps
RUN --mount=type=cache,id=bun-cache,target=/root/.bun/install/cache bun install --production --frozen-lockfile --filter @agentport/worker

FROM production-worker-deps AS production-worker
COPY packages/core/src packages/core/src
COPY packages/db/src packages/db/src
COPY packages/shared/src packages/shared/src
COPY packages/worker/src packages/worker/src

FROM manifests AS production-sandbox
RUN --mount=type=cache,id=bun-cache,target=/root/.bun/install/cache bun install --production --frozen-lockfile --filter @agentport/sandbox
COPY packages/sandbox/src packages/sandbox/src
COPY packages/shared/src packages/shared/src

FROM bun AS sandbox
RUN apk add --no-cache git poppler-utils bash \
 && rm -rf /usr/local/bun-node-fallback-bin \
 && test ! -e /usr/local/bun-node-fallback-bin/node \
 && command -v bash \
 && bash --version | grep -q 'GNU bash' \
 && command -v pdftoppm \
 && command -v pdfinfo
ENV NODE_ENV=production
WORKDIR /app
COPY --from=production-sandbox --chown=bun:bun /repo ./
RUN test -f packages/sandbox/src/session-supervisor.ts \
 && bun -e "const {createRequire}=require('node:module');const base=createRequire('/app/packages/sandbox/package.json');const sdk=createRequire(base.resolve('@anthropic-ai/claude-agent-sdk'));const cli=sdk.resolve('@anthropic-ai/claude-agent-sdk-linux-'+process.arch+'-musl/claude');if(!(require('node:fs').statSync(cli).mode&0o111))throw new Error('SDK native CLI is not executable: '+cli)"
RUN mkdir -p /home/bun/.claude && chown bun:bun /home/bun/.claude
ENV CLAUDE_CONFIG_DIR=/home/bun/.claude
USER bun
ENTRYPOINT ["bun", "packages/sandbox/src/session-supervisor.ts"]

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
CMD ["bun", "packages/api/src/index.ts"]

FROM bun AS runtime-worker
RUN apk add --no-cache docker-cli docker-cli-buildx \
 && rm -rf /usr/local/bun-node-fallback-bin \
 && test ! -e /usr/local/bun-node-fallback-bin/node \
 && bun --version
ENV NODE_ENV=production
WORKDIR /app
COPY --from=production-worker --chown=1000:1000 /repo ./
USER bun
CMD ["bun", "packages/worker/src/index.ts"]
