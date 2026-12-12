import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';

import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { cn } from 'cn/vite';
import { defineConfig, type Plugin } from 'vite';

const VIRTUAL_ORPC_ID = 'virtual:orpc-routes';
const RESOLVED_ORPC_ID = `\0${VIRTUAL_ORPC_ID}`;
const VIRTUAL_ENUMS_ID = 'virtual:shared-enums';
const RESOLVED_ENUMS_ID = `\0${VIRTUAL_ENUMS_ID}`;

interface RouteNode {
  '~orpc'?: {
    route?: {
      method?: string;
      path?: string;
      inputStructure?: string;
      outputStructure?: string;
    };
  };
}

function serializeRoutes(node: unknown): string {
  if (typeof node === 'object' && node !== null && '~orpc' in node) {
    const r = (node as RouteNode)['~orpc']?.route;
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
          `const p=(m,a,i,o)=>({"~orpc":{route:{...(m?{method:m}:{}),...(a?{path:a}:{}),...(i?{inputStructure:i}:{}),...(o?{outputStructure:o}:{})},errorMap:{},meta:{}}});`,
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
const gzipAsync = promisify(gzip);
const PRECOMPRESS_EXTS = new Set(['.js', '.css', '.svg', '.json', '.html']);
const PRECOMPRESS_MIN_BYTES = 1024;
const PRECOMPRESS_CONCURRENCY = 8;

async function collectCompressibleFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectCompressibleFiles(full)));
    } else if (entry.isFile() && PRECOMPRESS_EXTS.has(extname(entry.name).toLowerCase())) {
      const info = await stat(full);
      if (info.size > PRECOMPRESS_MIN_BYTES) files.push(full);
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
          const raw = await readFile(filePath);
          if (raw.byteLength <= PRECOMPRESS_MIN_BYTES) continue;
          const [br, gz] = await Promise.all([
            brotli(raw, {
              params: {
                [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
                [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
              },
            }),
            gzipAsync(raw, { level: 6 }),
          ]);
          const writes: Promise<void>[] = [];
          if (br.byteLength < raw.byteLength) writes.push(writeFile(`${filePath}.br`, br));
          if (gz.byteLength < raw.byteLength) writes.push(writeFile(`${filePath}.gz`, gz));
          if (writes.length) await Promise.all(writes);
        }
      };
      await Promise.all(Array.from({ length: Math.min(PRECOMPRESS_CONCURRENCY, files.length) }, worker));
    },
  };
}

export default defineConfig(({ mode }) => ({
  define: {
    'process.env.NODE_ENV': JSON.stringify(mode === 'production' ? 'production' : 'development'),
  },
  plugins: [
    orpcManifestPlugin(),
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react(),
    tailwindcss(),
    cn({ content: ['src/**/*.{ts,tsx}'], css: 'src/styles.css', out: 'src/lib/cn-tables.ts' }),
    ...(mode === 'production' ? [precompressPlugin()] : []),
  ],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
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
              name: 'vendor-ui-sdk',
              test: /[\\/]node_modules[\\/]@ui-sdk[\\/](?:core[\\/]dist[\\/](?:foundation[\\/](?:kernel|popups|focus|motion|platform|shortcuts|disclosure|preferences|storage|direct-manipulation|text|forms)[\\/]|page[\\/](?:overlays|shortcuts|observe)[\\/]|components[\\/](?:button|drawer|popover|separator|toast|tooltip)[\\/])|react[\\/]dist[\\/](?:button|drawer|popover|separator|toast|toast-parts|tooltip|shortcuts|primitive|render-element|use-primitive|part-attributes|children|controller-target|overlays|popup|observe|preferences|gesture)\.js)/,
              priority: 30,
              includeDependenciesRecursively: false,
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
          experimentalInlineCommonChunks: { maxSize: 5120 },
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
