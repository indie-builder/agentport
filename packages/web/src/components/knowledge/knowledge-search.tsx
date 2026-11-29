import { Filter, Search } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { KnowledgeContentKind } from '../../lib/api.js';
import { useKnowledgeFolders, useKnowledgeSearch, useKnowledgeTags } from '../../lib/queries.js';
import { FormField, NumberField } from '../form-fields.js';
import { ListStateBoundary } from '../list-scaffold.js';
import { SearchInput } from '../search-input.js';
import { EmptyState } from '../states.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';
import { Switch } from '../ui/switch.js';
import { KnowledgeSearchResults } from './knowledge-search-results.js';
import { contentKindLabel } from './knowledge-shared.js';

interface KnowledgeSearchState {
  q?: string | undefined;
  folders?: string[] | undefined;
  tags?: string[] | undefined;
  kinds?: KnowledgeContentKind[] | undefined;
  rerank?: boolean | undefined;
  minVectorScore?: number | undefined;
  diagnostics?: boolean | undefined;
  onlyRecommended?: boolean | undefined;
  faqPriority?: boolean | undefined;
  faqDirectAnswerThreshold?: number | undefined;
}

interface FaqRetrievalOptions {
  onlyRecommended?: boolean | undefined;
  faqPriority?: boolean | undefined;
  faqDirectAnswerThreshold?: number | undefined;
}

export function FaqRetrievalControls({
  idPrefix,
  value,
  onChange,
}: {
  idPrefix: string;
  value: FaqRetrievalOptions;
  onChange: (patch: FaqRetrievalOptions) => void;
}) {
  return (
    <>
      <span className="flex items-center gap-2 text-sm text-muted-foreground">
        <Switch
          checked={value.onlyRecommended ?? false}
          onCheckedChange={(checked) => onChange({ onlyRecommended: checked ? true : undefined })}
          aria-label="只返回推荐 FAQ"
        />
        只推荐 FAQ
      </span>
      <span className="flex items-center gap-2 text-sm text-muted-foreground">
        <Switch
          checked={value.faqPriority ?? false}
          onCheckedChange={(checked) => onChange({ faqPriority: checked ? true : undefined })}
          aria-label="FAQ 优先"
        />
        FAQ 优先
      </span>
      <FormField
        label="直接答案门槛"
        htmlFor={`${idPrefix}-direct-threshold`}
        className="w-32 gap-1"
      >
        <NumberField
          id={`${idPrefix}-direct-threshold`}
          min={-1}
          max={1}
          step={0.05}
          value={value.faqDirectAnswerThreshold ?? 0.9}
          onValueChange={(next) =>
            onChange({ faqDirectAnswerThreshold: next === null ? undefined : next })
          }
        />
      </FormField>
    </>
  );
}

const ALL_KINDS: KnowledgeContentKind[] = ['document', 'faq', 'wiki'];

function toggleValue<T>(values: T[] | undefined, value: T, fallback: T[]): T[] {
  const current = values ?? fallback;
  return current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
}

function MultiFilter({
  label,
  options,
  selected,
  onChange,
}: {
  label: string;
  options: Array<{ value: string; label: string }>;
  selected: string[] | undefined;
  onChange: (next: string[] | undefined) => void;
}) {
  const idPrefix = useId();
  const active = selected ?? [];
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button variant="outline" size="sm" aria-label={label}>
            <Filter data-icon="inline-start" aria-hidden="true" />
            {label}
            {active.length === 0 ? null : (
              <span className="ml-1 rounded-full bg-selected px-1.5 text-xs">{active.length}</span>
            )}
          </Button>
        }
      />
      <PopoverContent align="start" className="w-64">
        {options.length === 0 ? (
          <p className="text-xs text-muted-foreground">没有可选项</p>
        ) : (
          options.map((option, index) => {
            const checkboxId = `${idPrefix}-${index}`;
            return (
              <label
                key={option.value}
                htmlFor={checkboxId}
                className="flex cursor-pointer items-center gap-2 rounded-item px-1 py-1 text-sm text-fg transition-colors duration-150 ease-out-soft hover:bg-hover"
              >
                <Checkbox
                  id={checkboxId}
                  aria-label={option.label}
                  checked={active.includes(option.value)}
                  onCheckedChange={() => {
                    const next = toggleValue(selected, option.value, []);
                    onChange(next.length === 0 ? undefined : next);
                  }}
                />
                <span className="truncate">{option.label}</span>
              </label>
            );
          })
        )}
        {active.length > 0 ? (
          <Button
            variant="link"
            size="xs"
            className="self-start"
            onClick={() => onChange(undefined)}
          >
            清除
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function KindFilter({
  selected,
  onChange,
}: {
  selected: KnowledgeContentKind[] | undefined;
  onChange: (next: KnowledgeContentKind[] | undefined) => void;
}) {
  const idPrefix = useId();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button variant="outline" size="sm" aria-label="按类型筛选">
            {selected === undefined
              ? '全部类型'
              : selected.map((kind) => contentKindLabel[kind]).join(' / ')}
          </Button>
        }
      />
      <PopoverContent align="start" className="w-48">
        {ALL_KINDS.map((kind) => {
          const active = selected === undefined || selected.includes(kind);
          const checkboxId = `${idPrefix}-${kind}`;
          return (
            <label
              key={kind}
              htmlFor={checkboxId}
              className="flex cursor-pointer items-center gap-2 rounded-item px-1 py-1 text-xs text-fg transition-colors duration-150 ease-out-soft hover:bg-hover"
            >
              <Checkbox
                id={checkboxId}
                aria-label={contentKindLabel[kind]}
                checked={active}
                onCheckedChange={() => {
                  const current = selected ?? ALL_KINDS;
                  if (active && current.length === 1) return;
                  const next = current.includes(kind)
                    ? current.filter((item) => item !== kind)
                    : [...current, kind];
                  onChange(next.length === ALL_KINDS.length ? undefined : next);
                }}
              />
              <span>{contentKindLabel[kind]}</span>
            </label>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

export function SearchTab({
  baseId,
  canExecute,
  state,
  onChange,
}: {
  baseId: string;
  canExecute: boolean;
  state: KnowledgeSearchState;
  onChange: (patch: Partial<KnowledgeSearchState>, replace?: boolean) => void;
}) {
  const [draft, setDraft] = useState(state.q ?? '');
  useEffect(() => setDraft(state.q ?? ''), [state.q]);
  const folders = useKnowledgeFolders(baseId);
  const tags = useKnowledgeTags(baseId);
  const terms = state.q ?? '';
  const result = useKnowledgeSearch(baseId, {
    q: terms,
    ...(state.folders === undefined ? {} : { folders: state.folders }),
    ...(state.tags === undefined ? {} : { tags: state.tags }),
    ...(state.kinds === undefined ? {} : { kinds: state.kinds }),
    ...(state.rerank === undefined ? {} : { rerank: state.rerank }),
    ...(state.minVectorScore === undefined ? {} : { minVectorScore: state.minVectorScore }),
    ...(state.onlyRecommended === undefined ? {} : { onlyRecommended: state.onlyRecommended }),
    ...(state.faqPriority === undefined ? {} : { faqPriority: state.faqPriority }),
    ...(state.faqDirectAnswerThreshold === undefined
      ? {}
      : { faqDirectAnswerThreshold: state.faqDirectAnswerThreshold }),
    ...(state.diagnostics === undefined ? {} : { diagnostics: state.diagnostics }),
  });

  if (!canExecute) {
    return (
      <EmptyState
        variant="permission"
        scale="section"
        title="没有检索与处理权限"
        description="当前账号仅可查看内容，检索需要 knowledge.execute 权限。"
      />
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <form
        className="flex min-w-0 flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const next = draft.trim();
          if (next === terms) {
            if (next !== '') void result.refetch();
            return;
          }
          onChange({ q: next === '' ? undefined : next }, true);
        }}
      >
        <SearchInput
          label="检索知识库"
          placeholder="输入问题或关键词…"
          value={draft}
          onChange={setDraft}
          className="min-w-48 flex-1 sm:max-w-md"
          inputId="knowledge-search"
        />
        <Button type="submit" disabled={draft.trim() === ''}>
          <Search data-icon="inline-start" aria-hidden="true" /> 检索
        </Button>
      </form>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <MultiFilter
          label="目录"
          options={(folders.data ?? []).map((folder) => ({
            value: folder.id,
            label: folder.name,
          }))}
          selected={state.folders}
          onChange={(next) => onChange({ folders: next })}
        />
        <MultiFilter
          label="标签"
          options={(tags.data ?? []).map((tag) => ({ value: tag.name, label: tag.name }))}
          selected={state.tags}
          onChange={(next) => onChange({ tags: next })}
        />
        <KindFilter selected={state.kinds} onChange={(next) => onChange({ kinds: next })} />
        <span className="flex items-center gap-2 text-sm text-muted-foreground">
          <Switch
            checked={state.rerank ?? true}
            onCheckedChange={(checked) => onChange({ rerank: checked ? undefined : false })}
            aria-label="启用重排"
          />
          重排
        </span>
        <FormField label="向量门槛" htmlFor="knowledge-min-vector" className="w-32 gap-1">
          <NumberField
            id="knowledge-min-vector"
            min={-1}
            max={1}
            step={0.05}
            value={state.minVectorScore ?? 0.3}
            onValueChange={(next) => onChange({ minVectorScore: next === null ? undefined : next })}
          />
        </FormField>
        <FaqRetrievalControls
          idPrefix="knowledge-search"
          value={state}
          onChange={(patch) => onChange(patch)}
        />
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox
            checked={state.diagnostics === true}
            onCheckedChange={(checked) => onChange({ diagnostics: checked ? true : undefined })}
            aria-label="显示诊断"
          />
          诊断
        </span>
      </div>

      {terms === '' ? (
        <EmptyState
          variant="idle"
          scale="section"
          icon={<Search aria-hidden="true" />}
          title="输入问题测试知识库召回"
          description="将按当前分块与向量配置返回匹配片段与得分。"
        />
      ) : (
        <ListStateBoundary
          isLoading={result.isPending}
          error={result.error}
          onRetry={() => void result.refetch()}
          loadingRows={3}
          isEmpty={false}
        >
          {result.data ? (
            <KnowledgeSearchResults result={result.data} emptyTitle="没有匹配的分块" />
          ) : null}
        </ListStateBoundary>
      )}
    </div>
  );
}
