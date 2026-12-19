/// <reference types="bun" />
import { describe, expect, mock, test } from 'bun:test';

import { useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

await mock.module('virtual:orpc-routes', () => ({
  errorCodes: [],
  orpcRoutes: {},
  statusErrorCodes: {},
}));

const { useSelection } = await import('../src/components/knowledge/knowledge-common.js');

function FreshArrayHarness({ seed, onRender }: { seed: readonly { id: string }[]; onRender: () => void }) {
  onRender();
  const [tick, setTick] = useState(0);
  // Fresh derived array every render (mirrors documents.data?.pages.flatMap(...) ?? []).
  const items = seed.map((it) => ({ ...it }));
  const sel = useSelection(items);
  if (tick === 0) setTick(1);
  return <div>{`${tick}:${sel.selected.length}:${sel.all ? 'all' : 'none'}`}</div>;
}

function PruneHarness({ onRender }: { onRender: () => void }) {
  onRender();
  const [phase, setPhase] = useState<'init' | 'selected' | 'pruned'>('init');
  const items = phase === 'pruned' ? [{ id: 'doc-1' }] : [{ id: 'doc-1' }, { id: 'doc-2' }];
  const sel = useSelection(items);
  if (phase === 'init') {
    sel.setAll(true);
    setPhase('selected');
  } else if (phase === 'selected') {
    setPhase('pruned');
  }
  return <div>{`${phase}:${sel.selected.map((x) => x.id).join(',')}:${sel.ids.size}:${sel.all}`}</div>;
}

describe('useSelection', () => {
  test('does not infinite-loop when callers pass a fresh array reference on every render', () => {
    let renders = 0;
    const html = renderToStaticMarkup(
      <FreshArrayHarness
        seed={[{ id: 'doc-1' }, { id: 'doc-2' }]}
        onRender={() => {
          renders += 1;
        }}
      />,
    );
    expect(html).toBe('<div>1:0:none</div>');
    expect(renders).toBe(2);
  });

  test('prunes stale selected IDs cleanly when items disappear without re-render loops', () => {
    let renders = 0;
    const html = renderToStaticMarkup(
      <PruneHarness
        onRender={() => {
          renders += 1;
        }}
      />,
    );
    expect(html).toBe('<div>pruned:doc-1:1:true</div>');
    expect(renders).toBeLessThanOrEqual(5);
  });
});
