import type { AgentWorkflow } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { FileCode } from 'lucide-react';
import { z } from 'zod';
import {
  agentWorkflowsQuery,
  useCreateAgentWorkflow,
  useDeleteAgentWorkflow,
  useUpdateAgentWorkflow,
} from '../../lib/queries.js';
import { FormField } from '../form-dialog.js';
import { MarkdownFileCrudPanel, type MarkdownFileItem } from '../markdown-file-crud-panel.js';

type WorkflowItem = MarkdownFileItem & { workflow: AgentWorkflow };
const schema = z.object({
  slug: z.string().trim().min(1, '请填写文件名 slug'),
  content: z.string().min(1, '请填写脚本内容'),
});
const EMPTY = { slug: '', content: '' };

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
  const items: WorkflowItem[] | undefined = workflows.data?.map((w) => ({
    id: w.id,
    key: w.id,
    label: w.name,
    badge: `${w.slug}.js`,
    workflow: w,
  }));

  return (
    <MarkdownFileCrudPanel
      items={items}
      isPending={workflows.isPending}
      isError={workflows.isError}
      error={workflows.error}
      onRetry={() => void workflows.refetch()}
      canWrite={canWrite}
      onDirtyChange={onDirtyChange}
      onPendingChange={onPendingChange}
      entityLabel="工作流"
      createLabel="新建工作流"
      saveLabel="保存工作流"
      contentLabel="脚本内容（JavaScript）"
      contentField="content"
      schema={schema}
      emptyValues={EMPTY}
      toFormValues={(it) => ({ slug: it.workflow.slug, content: it.workflow.content })}
      onSave={async (values, { creating, current }) => {
        const w =
          creating || !current
            ? await create.mutateAsync({ agentId, slug: values.slug, content: values.content })
            : await update.mutateAsync({
                agentId,
                workflowId: current.workflow.id,
                content: values.content,
                expectedUpdatedAt: current.workflow.updatedAt,
              });
        return { id: w.id, key: w.id, label: w.name, badge: `${w.slug}.js`, workflow: w };
      }}
      onDelete={(it) => remove.mutateAsync({ agentId, workflowId: it.workflow.id })}
      deleteConfirm={(it) => ({
        title: '删除工作流？',
        description: `将删除「${it.workflow.name}」，此操作不可撤销。`,
      })}
      renderFields={(form, { creating, disabled, current }) => (
        <>
          {!creating && current?.workflow.description && (
            <p className="text-sm text-muted-foreground">{current.workflow.description}</p>
          )}
          <FormField
            control={form.control}
            name="slug"
            label="文件名 slug"
            placeholder="release-notes"
            mono
            disabled={!creating || disabled}
            description={creating ? undefined : '创建后不可修改'}
          />
          <p className="text-xs text-muted-foreground">
            首条语句须为{' '}
            <code className="font-mono">export const meta = {'{ name, description, ... }'}</code>
            ；name/description 必填，可加 phases 等字面量字段。
          </p>
        </>
      )}
      emptyState={{
        variant: 'stage',
        scale: 'section',
        icon: <FileCode className="size-5" aria-hidden="true" />,
        title: '编写工作流脚本',
        description: '工作流把脚本保存为 .claude/workflows/<slug>.js，专家可在运行时按需触发。',
        footer: !canWrite ? '当前账户只有只读权限，无法新建或编辑工作流。' : undefined,
      }}
    />
  );
}
