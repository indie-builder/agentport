import type { AgentSummary } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Cpu, Gauge } from 'lucide-react';
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { can } from '../../../lib/access.js';
import { type ChatEffort, useChatStore } from '../../../lib/chat-store.js';
import { meQuery, useModelProviders } from '../../../lib/queries.js';
import * as Sel from '../../ui/select.js';

const DEFAULT_VALUE = '__default__';
const FALLBACK_MODELS = ['group/flash', 'auto/deepseek-v4.1-flash', 'workbuddy/kimi-k3-2'] as const;

const EFFORT_ITEMS: ReadonlyArray<{ value: string; label: string }> = [
  { value: DEFAULT_VALUE, label: '默认强度' },
  { value: 'low', label: '低 low' },
  { value: 'medium', label: '中 medium' },
  { value: 'high', label: '高 high' },
];

export function ComposerRuntimeControls(p: { agent?: AgentSummary | null | undefined; disabled?: boolean }) {
  const me = useQuery(meQuery);
  const canReadModels = can(me.data, 'models.read');
  const providers = useModelProviders(canReadModels);
  const { modelOverride, effortOverride, setModelOverride, setEffortOverride } = useChatStore(
    useShallow((s) => ({
      modelOverride: s.modelOverride,
      effortOverride: s.effortOverride,
      setModelOverride: s.setModelOverride,
      setEffortOverride: s.setEffortOverride,
    })),
  );

  const modelItems = useMemo(() => {
    const seen = new Set<string>();
    const available: string[] = [];
    const add = (m: string | null | undefined) => {
      const trimmed = m?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      available.push(trimmed);
    };
    for (const pr of providers.data ?? []) {
      if (!pr.enabled) continue;
      for (const m of pr.models) add(m);
    }
    if (available.length === 0) {
      for (const m of FALLBACK_MODELS) add(m);
    }
    add(p.agent?.model);
    add(modelOverride);

    return [{ value: DEFAULT_VALUE, label: '跟随专家' }, ...available.map((m) => ({ value: m, label: m }))];
  }, [providers.data, p.agent?.model, modelOverride]);

  const activeModel = modelOverride ?? DEFAULT_VALUE;
  const activeEffort = effortOverride ?? DEFAULT_VALUE;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <Sel.Select
        value={activeModel}
        disabled={Boolean(p.disabled)}
        items={modelItems}
        onValueChange={(next, d) => {
          if (next === null) return d.cancel();
          setModelOverride(next === DEFAULT_VALUE ? null : next);
        }}
      >
        <Sel.SelectTrigger
          size="sm"
          variant="bare"
          aria-label="模型覆写"
          title={modelOverride ? `模型覆写：${modelOverride}` : '模型覆写（默认跟随专家）'}
          className="max-w-44"
        >
          <Cpu className="size-3.5 shrink-0" aria-hidden="true" />
          <Sel.SelectValue className="truncate" />
        </Sel.SelectTrigger>
        <Sel.SelectContent className="min-w-48">
          <Sel.SelectGroup>
            <Sel.SelectGroupLabel>模型覆写</Sel.SelectGroupLabel>
            {modelItems.map((item) => (
              <Sel.SelectItem key={item.value} value={item.value}>
                <span className={item.value === DEFAULT_VALUE ? '' : 'font-mono text-xs'}>{item.label}</span>
              </Sel.SelectItem>
            ))}
          </Sel.SelectGroup>
        </Sel.SelectContent>
      </Sel.Select>

      <Sel.Select
        value={activeEffort}
        disabled={Boolean(p.disabled)}
        items={[...EFFORT_ITEMS]}
        onValueChange={(next, d) => {
          if (next === null) return d.cancel();
          setEffortOverride(next === DEFAULT_VALUE ? null : (next as ChatEffort));
        }}
      >
        <Sel.SelectTrigger size="sm" variant="bare" aria-label="推理强度" title="推理强度">
          <Gauge className="size-3.5 shrink-0" aria-hidden="true" />
          <Sel.SelectValue className="truncate" />
        </Sel.SelectTrigger>
        <Sel.SelectContent className="min-w-36">
          <Sel.SelectGroup>
            <Sel.SelectGroupLabel>推理强度</Sel.SelectGroupLabel>
            {EFFORT_ITEMS.map((item) => (
              <Sel.SelectItem key={item.value} value={item.value}>
                {item.label}
              </Sel.SelectItem>
            ))}
          </Sel.SelectGroup>
        </Sel.SelectContent>
      </Sel.Select>
    </div>
  );
}
