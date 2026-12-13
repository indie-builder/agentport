import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';

import {
  declaredOpenUiTools,
  extractToolResult,
  openuiSystemPrompt,
  resolveOpenUiResponseDetailed,
} from '../src/openui.js';

describe('openui lazy initialization', () => {
  test('does not eagerly load @openuidev/lang-core or openui.spec.json on module import', async () => {
    const entry = resolve(import.meta.dir, '../src/index.ts');
    const script = `
      const mod = await import(${JSON.stringify(entry)});
      const loadedBefore = Object.keys(require.cache).filter(
        (k) => k.includes('@openuidev/lang-core') || k.includes('openui.spec.json'),
      );
      const prompt = mod.openuiSystemPrompt();
      const loadedAfter = Object.keys(require.cache).filter(
        (k) => k.includes('@openuidev/lang-core') || k.includes('openui.spec.json'),
      );
      console.log(JSON.stringify({ loadedBefore, loadedAfterCount: loadedAfter.length, promptLen: prompt.length }));
    `;
    const proc = Bun.spawn([process.execPath, '-e', script], {
      cwd: resolve(import.meta.dir, '..'),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(stderr).toBe('');
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout.trim()) as {
      loadedBefore: string[];
      loadedAfterCount: number;
      promptLen: number;
    };
    expect(parsed.loadedBefore).toEqual([]);
    expect(parsed.loadedAfterCount).toBeGreaterThanOrEqual(2);
    expect(parsed.promptLen).toBeGreaterThan(100);
  });

  test('preserves synchronous signatures for prompt, tool extraction, patch resolution, and extractToolResult', () => {
    const prompt = openuiSystemPrompt([
      { name: 'mcp__demo__list', description: 'List items', inputSchema: { type: 'object', properties: {} } },
    ]);
    expect(prompt).toContain('mcp__demo__list');

    const program = 'q = Query("mcp__demo__list", {})\nroot = Card([TextContent("ok")])';
    expect([...declaredOpenUiTools(program)]).toEqual(['mcp__demo__list']);
    expect([...declaredOpenUiTools('   ')]).toEqual([]);

    const resolved = resolveOpenUiResponseDetailed(
      '```openui-lang\nroot = Card([h])\nh = CardHeader("Before")\n```',
      '```openui-lang\nh = CardHeader("After")\n```',
    );
    expect(resolved.usable).toBe(true);
    expect(resolved.diagnostics).toEqual([]);
    expect(resolved.text).toContain('CardHeader("After")');

    const extracted = extractToolResult({
      content: [{ type: 'text', text: '{"ok":true}' }],
    });
    expect(extracted).toEqual({ ok: true });
  });
});
