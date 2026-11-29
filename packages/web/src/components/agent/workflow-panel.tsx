import type { AgentWorkflow } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../lib/api.js';
import {
  agentWorkflowsQuery,
  useCreateAgentWorkflow,
  useDeleteAgentWorkflow,
  useUpdateAgentWorkflow,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { FormField } from '../form-fields.js';
import { SourceEditor } from '../source-editor.js';
import { ErrorState, LoadingState } from '../states.js';
import { FieldDescription, FieldGroup } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { InstructionFileLayout } from './instruction-editor-layout.js';

type WorkflowAction =
  | { type: 'open'; workflow: AgentWorkflow }
  | { type: 'create' }
  | { type: 'delete'; workflow: AgentWorkflow };

export function WorkflowsPanel({
  agentId,
  canWrite = true,
  onDirtyChange,
  onPendingChange,
}: {
  agentId: string;
  canWrite?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const workflows = useQuery(agentWorkflowsQuery(agentId));
  const create = useCreateAgentWorkflow();
  const update = useUpdateAgentWorkflow();
  const remove = useDeleteAgentWorkflow();
  const [selected, setSelected] = useState<string | null>(null);
  const autoSelected = useRef(false);
  const [creating, setCreating] = useState(false);
  const [slug, setSlug] = useState('');
  const [draft, setDraft] = useState('');
  const [baseline, setBaseline] = useState<{ content: string; updatedAt: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<WorkflowAction | null>(null);

  const current = workflows.data?.find((workflow) => workflow.id === selected) ?? null;
  const dirty = creating
    ? slug.trim() !== '' || draft !== ''
    : baseline !== null && draft !== baseline.content;
  const saving = create.isPending || update.isPending;
  const pending = saving || remove.isPending;
  const locked = pending || !canWrite;

  const open = (workflow: AgentWorkflow): void => {
    setSelected(workflow.id);
    setDraft(workflow.content);
    setBaseline({ content: workflow.content, updatedAt: workflow.updatedAt });
    setCreating(false);
    setSlug('');
    setSaveError(null);
  };

  const startCreate = (): void => {
    setCreating(true);
    setSelected(null);
    setSlug('');
    setDraft('');
    setBaseline(null);
    setSaveError(null);
  };

  const guard = (action: WorkflowAction): void => {
    if (pending || (action.type !== 'open' && !canWrite)) return;
    if (dirty || action.type === 'delete') setConfirming(action);
    else if (action.type === 'open') open(action.workflow);
    else startCreate();
  };

  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);

  useEffect(() => {
    if (autoSelected.current || workflows.data === undefined) return;
    autoSelected.current = true;
    const first = !selected && !creating ? workflows.data[0] : undefined;
    if (!first) return;
    setSelected(first.id);
    setDraft(first.content);
    setBaseline({ content: first.content, updatedAt: first.updatedAt });
    setCreating(false);
    setSlug('');
    setSaveError(null);
  }, [workflows.data, selected, creating]);

  const saved = (workflow: AgentWorkflow, created: boolean): void => {
    toastSuccess(created ? '工作流已创建' : '工作流已保存');
    open(workflow);
  };

  const submit = (): void => {
    if (locked) return;
    if (creating) {
      const target = slug.trim();
      if (!target || !draft.trim()) return;
      create.mutate(
        { agentId, slug: target, content: draft },
        {
          onSuccess: (workflow) => saved(workflow, true),
          onError: (error) => setSaveError(errorMessage(error)),
        },
      );
      return;
    }
    if (!current || !baseline) return;
    update.mutate(
      { agentId, workflowId: current.id, content: draft, expectedUpdatedAt: baseline.updatedAt },
      {
        onSuccess: (workflow) => saved(workflow, false),
        onError: (error) => setSaveError(errorMessage(error)),
      },
    );
  };

  if (workflows.isPending) return <LoadingState rows={2} />;
  if (workflows.data === undefined)
    return <ErrorState error={workflows.error} onRetry={() => void workflows.refetch()} />;

  return (
    <InstructionFileLayout
      items={workflows.data.map((workflow) => ({
        key: workflow.id,
        active: workflow.id === selected,
        title: workflow.name,
        subtitle: `workflows/${workflow.slug}.js`,
        description: workflow.description || undefined,
        onSelect: () => guard({ type: 'open', workflow }),
      }))}
      creating={creating}
      hasSelection={current !== null}
      canWrite={canWrite}
      pending={pending}
      saving={saving}
      createLabel="新建工作流"
      emptyTitle="编写工作流脚本"
      emptyDescription="工作流把脚本保存为 .claude/workflows/<slug>.js，专家可在运行时按需触发。"
      readOnlyFooter="当前账户只有只读权限，无法新建或编辑工作流。"
      idleTitle="选择左侧工作流查看或编辑"
      editorTitle={creating ? '新建工作流' : (current?.name ?? '')}
      editorSubtitle={creating || !current ? undefined : `workflows/${current.slug}.js`}
      editorDescription={!creating ? current?.description || undefined : undefined}
      saveLabel="保存工作流"
      saveDisabled={saving || !canWrite || !dirty || (creating && (!slug.trim() || !draft.trim()))}
      deleteAriaLabel={current ? `删除工作流 ${current.name}` : undefined}
      onStartCreate={() => guard({ type: 'create' })}
      onSave={submit}
      onRequestDelete={current ? () => guard({ type: 'delete', workflow: current }) : undefined}
      saveError={saveError}
      confirmDialog={{
        open: confirming !== null,
        onClose: () => !pending && setConfirming(null),
        title:
          confirming?.type === 'delete'
            ? dirty
              ? '放弃修改并删除？'
              : '删除工作流？'
            : '放弃未保存的修改？',
        description:
          confirming?.type === 'delete'
            ? dirty
              ? `「${current?.name ?? ''}」还有未保存的内容，继续会放弃这些修改并删除该工作流，此操作不可撤销。`
              : `将删除「${confirming.workflow.name}」，此操作不可撤销。`
            : `「${current?.name ?? '新建工作流'}」还有未保存的内容，继续后会丢失。`,
        confirmLabel:
          confirming?.type === 'delete' ? (dirty ? '放弃并删除' : '删除') : '放弃并继续',
        onConfirm: async () => {
          if (!canWrite) return;
          const action = confirming;
          if (action?.type === 'delete') {
            await remove.mutateAsync({ agentId, workflowId: action.workflow.id });
            toastSuccess('工作流已删除');
            if (selected === action.workflow.id) {
              setSelected(null);
              setBaseline(null);
            }
            setConfirming(null);
          } else {
            setConfirming(null);
            if (action?.type === 'open') open(action.workflow);
            else if (action?.type === 'create') startCreate();
          }
        },
      }}
    >
      <FieldGroup>
        <FormField
          label="文件名 slug"
          htmlFor="workflow-slug"
          disabled={locked}
          description={creating ? undefined : '创建后不可修改'}
          className="gap-1.5"
        >
          <Input
            id="workflow-slug"
            value={creating ? slug : (current?.slug ?? '')}
            placeholder="release-notes"
            className="font-mono"
            disabled={!creating || locked}
            onChange={(event) => setSlug(event.target.value)}
          />
        </FormField>
        <FormField
          label="脚本内容（JavaScript）"
          htmlFor="workflow-content"
          disabled={locked}
          className="gap-1.5"
        >
          <SourceEditor
            id="workflow-content"
            value={draft}
            language="text"
            aria-label="工作流脚本内容"
            aria-describedby="workflow-content-hint"
            disabled={locked}
            onChange={(value) => {
              setDraft(value);
              setSaveError(null);
            }}
            className="min-h-72"
          />
          <FieldDescription id="workflow-content-hint">
            首条语句须为{' '}
            <code className="font-mono">export const meta = {'{ name, description, ... }'}</code>
            ；name/description 必填，可加 phases 等字面量字段。
          </FieldDescription>
        </FormField>
      </FieldGroup>
    </InstructionFileLayout>
  );
}
