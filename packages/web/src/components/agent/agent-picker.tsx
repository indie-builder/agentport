import { Bot } from 'lucide-react';
import { type FocusEventHandler, type Ref, useRef, useState } from 'react';
import { cn } from '../../lib/cn.js';
import { Button } from '../ui/button.js';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from '../ui/combobox.js';
import { defined } from '../ui/part-class.js';
import { AgentAvatar, type AgentDisplay } from './agent-avatar.js';

export function AgentPicker({
  agent,
  agentId,
  agentOptions,
  onSwitchAgent,
  triggerVariant = 'ghost',
  placeholder = '选择专家',
  triggerClassName,
  triggerAriaLabel,
  disabled,
  triggerId,
  triggerRef,
  onBlur,
  ariaInvalid,
  ariaDescribedby,
  truncated,
}: {
  agent: AgentDisplay | null;
  agentId?: string | null;
  agentOptions: Array<{ value: string; label: string; agent?: AgentDisplay }>;
  onSwitchAgent: (id: string) => void;
  triggerVariant?: 'ghost' | 'field';
  placeholder?: string;
  triggerClassName?: string;
  triggerAriaLabel?: string;
  disabled?: boolean;
  triggerId?: string;
  triggerRef?: Ref<HTMLButtonElement> | undefined;
  onBlur?: FocusEventHandler<HTMLButtonElement> | undefined;
  ariaInvalid?: boolean | undefined;
  ariaDescribedby?: string | undefined;
  truncated?: boolean | undefined;
}) {
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const [query, setQuery] = useState('');
  const restore = useRef(false);
  const items = agentOptions.map((o) => ({ value: o, label: o.label }));
  const selected = agentOptions.find((o) => o.value === agentId) ?? null;
  const labelText = agent?.name ?? selected?.label ?? placeholder;
  const shared = {
    ...defined({ ref: triggerRef, onBlur, disabled }),
    id: triggerId,
    'aria-invalid': ariaInvalid,
    'aria-describedby': ariaDescribedby,
  };
  const triggerBody = (
    <>
      {agent ? (
        <AgentAvatar agent={agent} className="size-5" />
      ) : (
        <Bot className="size-4 text-muted-foreground" aria-hidden="true" />
      )}
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-left',
          triggerVariant !== 'field' && 'text-sm font-normal text-fg',
        )}
      >
        {labelText}
      </span>
    </>
  );

  return (
    <Combobox
      disabled={disabled ?? false}
      items={items}
      value={selected}
      onValueChange={(next) => next && onSwitchAgent(next.value)}
      query={query}
      onQueryChange={setQuery}
      onOpenChange={(open, details) => {
        restore.current =
          !open && (details.reason === 'item-press' || details.reason === 'escape-key');
        if (open) setQuery('');
      }}
      onOpenChangeComplete={(open) => {
        if (!open && restore.current) button?.focus();
      }}
      itemToLabel={(o) => o.label}
      itemToValue={(o) => o.value}
      isItemEqualToValue={(a, b) => a.value === b.value}
      filter={({ value: o }, q) =>
        `${o.label} ${o.agent?.role ?? ''} ${o.agent?.slug ?? ''}`
          .toLowerCase()
          .includes(q.trim().toLowerCase())
      }
    >
      <ComboboxTrigger
        ref={setButton}
        {...(triggerVariant === 'field'
          ? { variant: 'field' as const, ...defined({ className: triggerClassName }) }
          : {})}
        render={
          triggerVariant === 'field' ? (
            <button type="button" {...shared} aria-label={triggerAriaLabel ?? placeholder} />
          ) : (
            <Button
              variant="ghost"
              size="nav"
              {...shared}
              aria-label={triggerAriaLabel ?? (agent ? `选择专家：${agent.name}` : placeholder)}
              title="切换专家"
              className={cn('w-full min-w-0 justify-start', triggerClassName)}
            />
          )
        }
      >
        {triggerBody}
      </ComboboxTrigger>
      <ComboboxContent anchor={button} className="min-w-64">
        <ComboboxInput
          autoFocus
          variant="surface"
          aria-label="搜索专家"
          placeholder="搜索名称、角色或 Slug…"
          className="m-1 mb-0 w-[calc(100%---spacing(2))]"
        />
        {truncated && (
          <p className="px-2 pb-1 text-xs text-muted-foreground">
            最多加载 500 个可访问专家，更多请到找专家页浏览
          </p>
        )}
        <ComboboxEmpty>没有匹配的专家</ComboboxEmpty>
        <ComboboxList>
          {(state) =>
            (state.items as typeof items).map(({ value: o, label }) => (
              <ComboboxItem key={o.value} value={o} label={label} size="lg">
                {o.agent ? (
                  <AgentAvatar agent={o.agent} className="size-6" />
                ) : (
                  <span
                    className="flex size-6 shrink-0 items-center justify-center"
                    aria-hidden="true"
                  >
                    <Bot className="size-4 text-muted-foreground" />
                  </span>
                )}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="min-w-0 break-words text-sm text-fg">{label}</span>
                  {o.agent && (
                    <span className="min-w-0 break-words text-xs text-muted-foreground">
                      {o.agent.role?.trim() || '通用助手'}
                    </span>
                  )}
                </span>
              </ComboboxItem>
            ))
          }
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
