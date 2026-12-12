import { type Agent, type AgentInput, effortSchema } from '@agentport/shared';
import type { ReactNode } from 'react';
import { type Control, Controller } from 'react-hook-form';

import { toOpts } from '../../components/filter-select.js';
import * as F from '../../components/ui/field.js';
import * as Num from '../../components/ui/number-input.js';
import { CompactSelect } from './create-agent-dialog.js';
import * as Sh from './shared.js';

export type DraftControl = Control<Sh.AgentDraft, unknown, Sh.AgentDraft>;
export type Opt = { value: string; label: string };

export type ConfigSectionProps = {
  section: Sh.SectionId;
  full: Agent;
  isSubAgent: boolean;
  control: DraftControl;
  getValues: () => Sh.AgentDraft;
  set: <K extends keyof Sh.AgentDraft>(key: K, value: Sh.AgentDraft[K]) => void;
  configDisabled: boolean;
  bindingsDisabled: boolean;
  canManageBindings: boolean;
};

export const EFFORT_OPTS: Opt[] = [
  { value: '', label: '默认' },
  ...effortSchema.options.map((v) => ({ value: v, label: v })),
];

export const PERMISSION_OPTS = toOpts({
  dontAsk: 'dontAsk — 拒绝未预批准',
  plan: 'plan — 只规划不执行',
  default: 'default — 标准权限',
  acceptEdits: 'acceptEdits — 自动接受编辑',
});

export const UI_FORMAT_OPTS = toOpts({ markdown: 'Markdown', openui: '生成式 UI' });

export const CONFIG_MSG = {
  pluginNote: 'hooks 与 MCP 默认关闭：插件启动的进程以沙盒内用户权限运行，不经过平台的审批与审计。',
  warn1:
    '内置工具在会话容器内运行；原生文件工具受细粒度边界限制，Bash 默认启用、可执行任意命令，但同样无法越过 Docker 挂载边界写入只读目录（如 /workspace）。启用内置工具会扩大攻击面。',
  warn2:
    '平台将绑定连接器的全部工具加入 SDK allowedTools 预批准；工具若将审批策略设为「需要审批」，仍须通过服务端审批，可挂起等待批准。请仅绑定可信连接器。',
  permDesc:
    'default 支持原生澄清问答，dontAsk 拒绝原生提问；其他未预批准的工具请求会被拒绝。连接器工具仍可能触发服务端审批。',
  allowDesc: '每行一个额外允许的工具名或模式，如 mcp__crm__*；不会限制已绑定连接器的工具。',
  subTools:
    '子智能体默认读写自身记忆目录内的 Markdown；关闭工具不会关闭 MEMORY.md 自动加载。自定义允许项不扩大文件范围，其他禁用规则仍生效；Bash 可访问同一容器的可写挂载。子级禁用规则带路径时也会禁用整个工具。',
  mainTools:
    '主会话可用原生文件工具读写记忆 Markdown 与本轮成果，并只读附件与技能参考；关闭某个工具不等于 Bash 无法读写文件，Bash 仍受 Docker 挂载边界约束。恢复保留已有规则；文件工具的自定义允许项不扩大平台范围，路径禁用规则由 SDK 判断；平台文件边界始终保留。',
};

export const ConfigSection = ({ id, title, children }: { id: Sh.SectionId; title: string; children: ReactNode }) => (
  <section id={`agent-${id}`} aria-labelledby={`agent-${id}-heading`} className="scroll-mt-24">
    <h2 id={`agent-${id}-heading`} className="text-md font-semibold tracking-heading text-fg">
      {title}
    </h2>
    <div className="mt-4 flex flex-col gap-4">{children}</div>
  </section>
);

export const HSelect = (p: {
  id: string;
  label: string;
  description?: string | undefined;
  value: string;
  options: readonly Opt[];
  onChange: (next: string) => void;
  disabled: boolean;
  cls?: string;
}) => (
  <F.Field data-disabled={p.disabled} orientation="horizontal" className="gap-3">
    <F.FieldContent>
      <F.FieldLabel htmlFor={p.id}>{p.label}</F.FieldLabel>
      {p.description && <F.FieldDescription id={`${p.id}-hint`}>{p.description}</F.FieldDescription>}
    </F.FieldContent>
    <CompactSelect
      id={p.id}
      value={p.value}
      options={p.options}
      disabled={p.disabled}
      className={p.cls ?? 'w-48'}
      onValueChange={p.onChange}
    />
  </F.Field>
);

export function HSelectField<K extends 'effort' | 'permissionMode' | 'uiFormat'>(p: {
  control: DraftControl;
  name: K;
  id: string;
  label: string;
  options: readonly Opt[];
  disabled: boolean;
  description?: string | undefined;
  cls?: string | undefined;
}) {
  return (
    <Controller
      control={p.control}
      name={p.name}
      render={({ field }) => (
        <HSelect
          id={p.id}
          label={p.label}
          options={p.options}
          disabled={p.disabled}
          value={String(field.value ?? '')}
          description={p.description}
          {...(p.cls ? { cls: p.cls } : {})}
          onChange={(v) => field.onChange(p.name === 'effort' && v === '' ? undefined : (v as AgentInput[K]))}
        />
      )}
    />
  );
}

export const NumberRow = ({
  control,
  spec: [name, id, label, step, inputMode, desc, nullable = false, scale = 1],
  disabled,
}: {
  control: DraftControl;
  spec: Sh.LimitSpec;
  disabled: boolean;
}) => (
  <Controller
    control={control}
    name={name}
    render={({ field, fieldState }) => {
      const raw = field.value;
      const shown =
        raw !== null && typeof raw === 'number' && Number.isFinite(raw)
          ? scale === 1
            ? raw
            : Number((raw * scale).toPrecision(12))
          : null;
      return (
        <F.Field
          data-disabled={disabled}
          orientation="horizontal"
          className="gap-3"
          data-invalid={Boolean(fieldState.error)}
        >
          <F.FieldContent>
            <F.FieldLabel htmlFor={id}>{label}</F.FieldLabel>
            {desc && <F.FieldDescription id={`${id}-hint`}>{desc}</F.FieldDescription>}
            <F.FieldError id={`${id}-error`}>{fieldState.error?.message}</F.FieldError>
          </F.FieldContent>
          <Num.NumberInput
            name={field.name}
            value={shown}
            step={step}
            disabled={disabled}
            className="w-40"
            onValueChange={(next, d) =>
              d?.reason === 'input-commit'
                ? d.cancel()
                : field.onChange(nullable ? next : next === null ? Number.NaN : next / scale)
            }
          >
            <Num.NumberInputGroup>
              <Num.NumberInputDecrement />
              <Num.NumberInputControl
                ref={field.ref}
                id={id}
                inputMode={inputMode}
                onBlur={field.onBlur}
                aria-invalid={Boolean(fieldState.error)}
              />
              <Num.NumberInputIncrement />
            </Num.NumberInputGroup>
          </Num.NumberInput>
        </F.Field>
      );
    }}
  />
);
