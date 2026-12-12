import { AGENT_PACKAGE_MAX_BYTES, MARKDOWN_FILE_MAX_BYTES } from '@agentport/shared';
import type { QueryClient } from '@tanstack/react-query';
import { z } from 'zod';

import { FormDialog, SelectField } from '../../components/form-dialog.js';
import { api } from '../../lib/api.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

const importSchema = z.object({ environmentId: z.string() });

export async function importAgentPackage(p: {
  file: File;
  runtimeEnvironmentId?: string;
  queryClient: QueryClient;
  onImported: (agentId: string, warnings: string[]) => void;
}) {
  const { file, runtimeEnvironmentId, queryClient, onImported } = p;
  const isMd = file.name.toLowerCase().endsWith('.md');
  if (file.size > (isMd ? MARKDOWN_FILE_MAX_BYTES : AGENT_PACKAGE_MAX_BYTES))
    return toastError(new Error(isMd ? 'agent.md 不能超过 128 KB，请精简后重试。' : '导入文件不能超过 1 MiB。'));
  const res = isMd
    ? await api.importAgentFile(await file.text())
    : await api.importAgent(file, undefined, runtimeEnvironmentId);
  await Promise.all(
    [Q.AGENTS_QUERY_KEY, Q.SERVERS_QUERY_KEY, Q.SKILLS_QUERY_KEY, Q.OVERVIEW_QUERY_KEY].map(([k]) =>
      queryClient.invalidateQueries({ queryKey: [k] }),
    ),
  );
  toastSuccess(`已导入「${res.agent.name}」${res.warnings.length ? `，${res.warnings.length} 条提示` : ''}`);
  onImported(res.agent.id, [...new Set(res.warnings)]);
}

export function AgentImportDialog(p: {
  file: File;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
  onSubmitImport: (file: File, runtimeEnvironmentId?: string) => Promise<void>;
}) {
  const runtimeEnvs = Q.useRuntimeEnvironments(true);
  Q.useDrainPages(runtimeEnvs, true);
  const envOpts = [
    { value: 'match', label: '按包中名称匹配' },
    ...(runtimeEnvs.data ?? []).map((e) => ({ value: e.id, label: e.name })),
  ];

  return (
    <FormDialog
      title="导入专家包"
      description={p.file.name}
      className="max-w-md sm:max-w-md"
      finalFocus={p.finalFocus}
      schema={importSchema}
      defaultValues={{ environmentId: 'match' }}
      submitLabel="导入"
      onClose={p.onClose}
      onSubmit={async ({ environmentId }) => {
        const f = p.file;
        p.onClose();
        await p.onSubmitImport(f, environmentId === 'match' ? undefined : environmentId);
      }}
    >
      {(form) => (
        <SelectField
          control={form.control}
          name="environmentId"
          label="目标运行环境"
          options={envOpts}
          description={runtimeEnvs.isError ? '运行环境列表没有加载出来，只能按包中名称匹配。' : undefined}
        />
      )}
    </FormDialog>
  );
}
