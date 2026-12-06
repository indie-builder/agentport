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
          groups: [
            {
              name: 'vendor-react',
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 50,
            },
            {
              name: 'vendor-tanstack',
              test: /[\\/]node_modules[\\/]@tanstack[\\/](?:react-router|router-core|react-query|query-core|react-table|table-core|react-store|store|history)[\\/]/,
              priority: 40,
            },
            {
              name: 'vendor-ui-sdk',
              test: /[\\/]node_modules[\\/]@ui-sdk[\\/](?:core|react)[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor-markdown',
              test: /[\\/]node_modules[\\/](?:@streamdown[\\/]|@shikijs[\\/](?!langs[\\/]|themes[\\/])|streamdown|shiki|parse5|marked|micromark|mdast|hast|rehype|remark|unified|oniguruma|remend|entities|property-information|unist-util-|vfile|trough|zwitch|stringify-entities|character-entities-|comma-separated-tokens|space-separated-tokens|web-namespaces|html-void-elements|ccount|escape-string-regexp|markdown-table|longest-streak|estree-util-|inline-style-parser|style-to-object|trim-lines|bail|extend|is-plain-obj|devlop|decode-named-character-reference|html-url-attributes|@ungap[\\/]structured-clone|regex|tailwind-merge)/,
              priority: 20,
              includeDependenciesRecursively: false,
            },
            {
              name: 'vendor-schema',
              test: /[\\/]node_modules[\\/](?:zod|@orpc)[\\/]/,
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
