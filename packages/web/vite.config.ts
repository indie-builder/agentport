import { extname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants } from 'node:zlib';

import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import * as Bun from 'bun';
import { cn } from 'cn/vite';
import { defineConfig, type Plugin } from 'vite';

const VIRTUAL_ORPC_ID = 'virtual:orpc-routes';
const RESOLVED_ORPC_ID = `\0${VIRTUAL_ORPC_ID}`;
const VIRTUAL_ENUMS_ID = 'virtual:shared-enums';
const RESOLVED_ENUMS_ID = `\0${VIRTUAL_ENUMS_ID}`;

interface RouteNode {
  '~orpc'?: {
    meta?: {
      '~openapi'?: {
        method?: string;
        path?: string;
        inputStructure?: string;
        outputStructure?: string;
      };
    };
  };
}

function serializeRoutes(node: unknown): string {
  if (typeof node === 'object' && node !== null && '~orpc' in node) {
    const r = (node as RouteNode)['~orpc']?.meta?.['~openapi'];
    const args: (string | undefined)[] = [r?.method, r?.path, r?.inputStructure, r?.outputStructure];
    while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
    return `p(${args.map((a) => (a === undefined ? 'void 0' : JSON.stringify(a))).join(',')})`;
  }
  if (typeof node === 'object' && node !== null) {
    const entries = Object.entries(node as Record<string, unknown>).map(
      ([k, v]) => `${JSON.stringify(k)}:${serializeRoutes(v)}`,
    );
    return `{${entries.join(',')}}`;
  }
  return 'void 0';
}

function orpcManifestPlugin(): Plugin {
  return {
    name: 'agentport-orpc-manifest',
    resolveId(id) {
      if (id === VIRTUAL_ORPC_ID) return RESOLVED_ORPC_ID;
      if (id === VIRTUAL_ENUMS_ID) return RESOLVED_ENUMS_ID;
      return null;
    },
    async load(id) {
      if (id === RESOLVED_ORPC_ID) {
        const [{ apiContract }, { errorCodeForStatus }, { ERROR_META }] = await Promise.all([
          import('@agentport/contract'),
          import('@agentport/contract/errors'),
          import('@agentport/shared'),
        ]);
        const errorCodes = Object.keys(ERROR_META);
        const statusMap: Record<number, string> = {};
        for (const meta of Object.values(ERROR_META) as { status: number }[]) {
          if (!(meta.status in statusMap)) statusMap[meta.status] = errorCodeForStatus(meta.status);
        }
        return [
          `const p=(m,a,i,o)=>({"~orpc":{errorMap:{},meta:{"~openapi":{...(m?{method:m}:{}),...(a?{path:a}:{}),...(i?{inputStructure:i}:{}),...(o?{outputStructure:o}:{})}}}});`,
          `export const orpcRoutes=${serializeRoutes(apiContract)};`,
          `export const errorCodes=${JSON.stringify(errorCodes)};`,
          `export const statusErrorCodes=${JSON.stringify(statusMap)};`,
        ].join('\n');
      }
      if (id === RESOLVED_ENUMS_ID) {
        const S = await import('@agentport/shared');
        const enums = {
          AGENT_ROLES: S.AGENT_ROLES,
          AUDIT_STATUSES: S.auditStatusSchema.options,
          AUDIT_ACTOR_KINDS: S.auditActorKindSchema.options,
          RUN_STATUSES: S.runStatusSchema.options,
          RUN_TRIGGERS: S.runTriggerSchema.options,
          RESOURCE_KINDS: S.resourceKindSchema.options,
          POLICY_APPROVAL_STATUSES: S.policyApprovalStatusSchema.options,
          CONTENT_POLICY_ACTIONS: S.contentPolicyActionSchema.options,
          POLICY_SOURCE_KINDS: S.policySourceKindSchema.options,
          VIOLATION_CASE_STATUSES: S.violationCaseStatusSchema.options,
          KNOWLEDGE_BASE_STATUSES: S.knowledgeBaseStatusSchema.options,
          RUNTIME_ENV_VERSION_STATUSES: S.runtimeEnvironmentVersionStatusSchema.options,
          DATA_DOMAIN_QUERY_LOG_STATUSES: S.dataDomainQueryLogStatusSchema.options,
          KNOWLEDGE_DOCUMENT_STATUSES: S.knowledgeDocumentStatusSchema.options,
          KNOWLEDGE_CONTENT_KINDS: S.knowledgeContentKindSchema.options,
        };
        return Object.entries(enums)
          .map(([k, v]) => `export const ${k}=${JSON.stringify(v)};`)
          .join('\n');
      }
      return null;
    },
  };
}

const apiTarget = process.env.VITE_API_TARGET ?? 'http://localhost:3000';
const brotli = promisify(brotliCompress);
const PRECOMPRESS_EXTS = new Set(['.js', '.css', '.svg', '.json', '.html']);
const PRECOMPRESS_MIN_BYTES = 1024;
const PRECOMPRESS_CONCURRENCY = 8;

async function collectCompressibleFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for await (const full of new Bun.Glob('**/*').scan({ cwd: dir, absolute: true, onlyFiles: true })) {
    if (PRECOMPRESS_EXTS.has(extname(full).toLowerCase()) && Bun.file(full).size > PRECOMPRESS_MIN_BYTES) {
      files.push(full);
    }
  }
  return files;
}

function precompressPlugin(): Plugin {
  let rootDir = process.cwd();
  let outDir = 'dist';
  return {
    name: 'agentport-precompress',
    apply: 'build',
    configResolved(config) {
      rootDir = config.root;
      outDir = config.build.outDir;
    },
    async closeBundle() {
      const targetDir = resolve(rootDir, outDir);
      const files = await collectCompressibleFiles(targetDir);
      if (!files.length) return;
      let cursor = 0;
      const worker = async () => {
        while (cursor < files.length) {
          const filePath = files[cursor++];
          if (!filePath) continue;
          const raw = await Bun.file(filePath).bytes();
          if (raw.byteLength <= PRECOMPRESS_MIN_BYTES) continue;
          const brPromise = brotli(raw, {
            params: {
              [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
              [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
            },
          });
          const zstPromise = Bun.zstdCompress(raw, { level: 19 });
          const gz = Bun.gzipSync(raw, { level: 6 });
          const [br, zst] = await Promise.all([brPromise, zstPromise]);
          const writes: Promise<number>[] = [];
          if (br.byteLength < raw.byteLength) writes.push(Bun.write(`${filePath}.br`, br));
          if (zst.byteLength < raw.byteLength) writes.push(Bun.write(`${filePath}.zst`, zst));
          if (gz.byteLength < raw.byteLength) writes.push(Bun.write(`${filePath}.gz`, gz));
          if (writes.length) await Promise.all(writes);
        }
      };
      await Promise.all(Array.from({ length: Math.min(PRECOMPRESS_CONCURRENCY, files.length) }, worker));
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [
    orpcManifestPlugin(),
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react({ compiler: true }),
    tailwindcss(),
    cn({ content: ['src/**/*.{ts,tsx}'], css: 'src/styles.css', out: 'src/lib/cn-tables.ts' }),
    ...(mode === 'production' ? [precompressPlugin()] : []),
  ],
  resolve: {
    alias: { '@': Bun.fileURLToPath(new URL('./src', import.meta.url)) },
  },
  worker: {
    format: 'es',
  },
  build: {
    reportCompressedSize: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          minSize: 16384,
          groups: [
            {
              name: 'vendor-react',
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 50,
            },
            {
              name: 'vendor-tanstack',
              test: /[\\/]node_modules[\\/]@tanstack[\\/](?:react-router|router-core|react-query|query-core|react-store|store|history)[\\/]/,
              priority: 40,
            },
            {
              name: 'vendor-markdown',
              test: /[\\/]node_modules[\\/](?:streamdown|parse5|marked|micromark|mdast|hast|rehype|remark|unified|remend|entities|property-information|unist-util-|vfile|trough|zwitch|stringify-entities|character-entities-|comma-separated-tokens|space-separated-tokens|web-namespaces|html-void-elements|ccount|escape-string-regexp|markdown-table|longest-streak|estree-util-|inline-style-parser|style-to-object|trim-lines|bail|extend|is-plain-obj|devlop|decode-named-character-reference|html-url-attributes|@ungap[\\/]structured-clone|tailwind-merge)/,
              priority: 20,
              includeDependenciesRecursively: false,
            },
            {
              name: 'vendor-orpc',
              test: /[\\/]node_modules[\\/]@orpc[\\/]/,
              priority: 15,
              includeDependenciesRecursively: false,
            },
            {
              name: 'vendor-schema',
              test: /[\\/]node_modules[\\/]zod[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true },
      '/health': { target: apiTarget, changeOrigin: true },
    },
  },
}));
