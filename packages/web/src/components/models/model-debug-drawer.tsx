import type { ModelProvider } from '@agentport/shared';
import { useMutation } from '@tanstack/react-query';
import { CircleAlert, Play } from 'lucide-react';
import { useState } from 'react';

import { errorMessage } from '../../lib/api.js';
import { formatDuration, formatTokens } from '../../lib/format.js';
import { isImeComposing } from '../../lib/ime.js';
import { rpc } from '../../lib/orpc.js';
import { CopyButton } from '../copy-button.js';
import { InspectorSheet } from '../inspector-sheet.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../ui/number-input.js';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Textarea } from '../ui/textarea.js';

const CUSTOM_MODEL = '__custom__';

export function ModelDebugDrawer({
  provider,
  onClose,
  finalFocus,
}: {
  provider: ModelProvider | null;
  onClose: () => void;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const models = provider?.models ?? [];
  const [selectedModel, setSelectedModel] = useState<string>(models[0] ?? '');
  const [customModel, setCustomModel] = useState('');
  const [maxTokens, setMaxTokens] = useState<number>(512);
  const [prompt, setPrompt] = useState('请用一句话介绍你当前运行的模型与能力。');
  const [prevProviderId, setPrevProviderId] = useState<string | null>(provider?.id ?? null);

  if ((provider?.id ?? null) !== prevProviderId) {
    setPrevProviderId(provider?.id ?? null);
    setSelectedModel(provider?.models[0] ?? CUSTOM_MODEL);
    setCustomModel('');
  }

  const debugMutation = useMutation({
    mutationFn: (vars: { id: string; prompt: string; model?: string; maxTokens?: number }) =>
      rpc.modelProviders.debug({
        params: { id: vars.id },
        body: {
          prompt: vars.prompt,
          ...(vars.model ? { model: vars.model } : {}),
          ...(vars.maxTokens ? { maxTokens: vars.maxTokens } : {}),
        },
      }),
  });

  const resolvedModel =
    selectedModel === CUSTOM_MODEL ? customModel.trim() : selectedModel || models[0] || customModel.trim();

  const runDebug = () => {
    if (!provider || !prompt.trim()) return;
    debugMutation.mutate({
      id: provider.id,
      prompt: prompt.trim(),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      maxTokens,
    });
  };

  const selectItems = [...models.map((m) => ({ value: m, label: m })), { value: CUSTOM_MODEL, label: '自定义模型 ID' }];

  const result = debugMutation.data;

  return (
    <InspectorSheet
      open={provider !== null}
      onOpenChange={(open) => {
        if (!open) {
          debugMutation.reset();
          onClose();
        }
      }}
      title={provider ? `调试供应商 · ${provider.name}` : '模型调试'}
      description={provider ? `${provider.baseUrl} · ${provider.protocol}` : undefined}
      size="md"
      closeDisabled={debugMutation.isPending}
      finalFocus={finalFocus}
      footer={
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">按 ⌘/Ctrl + Enter 快速发送</span>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={debugMutation.isPending} onClick={onClose}>
              关闭
            </Button>
            <Button
              size="sm"
              disabled={!provider || !prompt.trim() || debugMutation.isPending}
              aria-busy={debugMutation.isPending}
              onClick={runDebug}
            >
              <Play data-icon="inline-start" aria-hidden="true" />
              {debugMutation.isPending ? '请求中…' : '发送调试'}
            </Button>
          </div>
        </div>
      }
    >
      {provider && (
        <div className="flex flex-col gap-4">
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <Field className="gap-1.5 sm:col-span-2">
              <FieldLabel htmlFor="model-debug-select">目标模型</FieldLabel>
              {models.length > 0 && (
                <Select
                  value={selectedModel || CUSTOM_MODEL}
                  items={selectItems}
                  disabled={debugMutation.isPending}
                  onValueChange={(v) => v !== null && setSelectedModel(v)}
                >
                  <SelectTrigger id="model-debug-select" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {selectItems.map((it) => (
                        <SelectItem key={it.value} value={it.value}>
                          {it.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}
              {(selectedModel === CUSTOM_MODEL || models.length === 0) && (
                <Input
                  value={customModel}
                  disabled={debugMutation.isPending}
                  placeholder="输入模型 ID，例如 claude-sonnet-4-5"
                  className="font-mono text-xs"
                  onChange={(e) => setCustomModel(e.target.value)}
                />
              )}
            </Field>
            <Field className="gap-1.5">
              <FieldLabel htmlFor="model-debug-max-tokens">Max Tokens</FieldLabel>
              <NumberInput
                value={maxTokens}
                min={1}
                max={8192}
                step={64}
                disabled={debugMutation.isPending}
                onValueChange={(n) => setMaxTokens(n && n >= 1 && n <= 8192 ? Math.round(n) : 512)}
              >
                <NumberInputGroup>
                  <NumberInputDecrement />
                  <NumberInputControl id="model-debug-max-tokens" inputMode="numeric" />
                  <NumberInputIncrement />
                </NumberInputGroup>
              </NumberInput>
            </Field>
          </FieldGroup>

          <Field className="gap-1.5">
            <FieldLabel htmlFor="model-debug-prompt">测试 Prompt</FieldLabel>
            <Textarea
              id="model-debug-prompt"
              value={prompt}
              rows={5}
              maxLength={16000}
              disabled={debugMutation.isPending}
              placeholder="输入测试提示词…"
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  runDebug();
                }
              }}
            />
            <FieldDescription>直接调用该供应商端点验证密钥、模型路由与响应耗时。</FieldDescription>
          </Field>

          {debugMutation.isError && (
            <div role="alert" className="flex items-start gap-2.5 rounded-item border border-line bg-danger-soft p-3">
              <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-fg">调试请求失败</div>
                <p className="mt-1 break-words text-xs text-muted-foreground">{errorMessage(debugMutation.error)}</p>
              </div>
            </div>
          )}

          {result && (
            <div className="flex flex-col gap-2 rounded-item border border-line bg-surface p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <StatusBadge tone="success">成功</StatusBadge>
                  <StatusBadge tone="mono">{result.model}</StatusBadge>
                  <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                    {formatDuration(result.latencyMs)}
                  </span>
                  {(result.inputTokens !== undefined || result.outputTokens !== undefined) && (
                    <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                      {result.inputTokens !== undefined ? `${formatTokens(result.inputTokens)} in` : ''}
                      {result.inputTokens !== undefined && result.outputTokens !== undefined ? ' / ' : ''}
                      {result.outputTokens !== undefined ? `${formatTokens(result.outputTokens)} out` : ''}
                    </span>
                  )}
                </div>
                <CopyButton value={result.text} label="复制返回结果" />
              </div>
              <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-fg">
                {result.text || '（空响应）'}
              </pre>
            </div>
          )}
        </div>
      )}
    </InspectorSheet>
  );
}
