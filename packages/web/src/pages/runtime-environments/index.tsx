import {
  DEFAULT_RUNTIME_DOCKERFILE,
  DEFAULT_RUNTIME_ENVIRONMENT_NAME,
  type RuntimeEnvironment,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { z } from 'zod';

import { col, CrudCollection, mkChip } from '../../components/crud-collection.js';
import { FormDialog, FormField, TextareaField } from '../../components/form-dialog.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { can } from '../../lib/access.js';
import { formatRelative, shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';

const envSchema = z.object({ name: z.string().trim().min(1), dockerfile: z.string() });
const defaultBadge = (e: RuntimeEnvironment) =>
  e.isDefault && e.name !== DEFAULT_RUNTIME_ENVIRONMENT_NAME ? <Badge variant="secondary">默认</Badge> : null;

export function RuntimeEnvironmentsPage() {
  const envs = Q.useRuntimeEnvironments();
  const create = Q.useCreateRuntimeEnvironment();
  const navigate = useNavigate({ from: '/runtime-environments/' });
  const location = useLocation();
  const search = useSearch({ from: '/_shell/runtime-environments/' });
  const canCreate = can(useQuery(Q.meQuery).data, 'runtime_environments.create');
  const [creating, setCreating] = useState(false);
  const createRef = useRef<HTMLButtonElement>(null);
  const q = search.q ?? '';
  const patch = (p: Partial<typeof search>) =>
    void navigate({ to: '/runtime-environments', search: (cur) => ({ ...cur, ...p }), replace: true });
  const clearQ = () => patch({ q: undefined });
  const openEnv = (environmentId: string, ignoreBlocker = false) =>
    void navigate({
      to: '/runtime-environments/$environmentId',
      params: { environmentId },
      search: { backTo: location.href },
      ignoreBlocker,
    });

  const shown = useMemo(() => {
    const needle = q.trim().toLocaleLowerCase();
    return (envs.data ?? [])
      .filter((e) => e.name.toLocaleLowerCase().includes(needle))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }, [envs.data, q]);

  const envLink = (e: RuntimeEnvironment) => (
    <Link
      to="/runtime-environments/$environmentId"
      params={{ environmentId: e.id }}
      search={{ backTo: location.href }}
      className="min-w-0 truncate font-medium text-fg hover:underline"
      title={e.name}
    >
      {e.name}
    </Link>
  );

  const columns = [
    col<RuntimeEnvironment>(
      'name',
      '名称',
      (e) => (
        <div className="flex min-w-0 items-center gap-2">
          {envLink(e)}
          {defaultBadge(e)}
        </div>
      ),
      { locked: true, width: 'minmax(220px,2fr)', sortValue: (e) => e.name },
    ),
    col<RuntimeEnvironment>(
      'onlineVersion',
      '线上版本',
      (e) =>
        e.onlineVersionId ? (
          <code className="font-mono text-xs text-muted-foreground">{shortId(e.onlineVersionId)}</code>
        ) : (
          <span className="text-muted-foreground">未发布</span>
        ),
      { width: 'minmax(140px,1fr)', sortValue: (e) => e.onlineVersionId },
    ),
    col<RuntimeEnvironment>(
      'updatedAt',
      '更新时间',
      (e) => <span className="text-muted-foreground">{formatRelative(e.updatedAt)}</span>,
      { width: 'minmax(120px,1fr)', sortValue: (e) => Date.parse(e.updatedAt) },
    ),
  ];

  const createBtn = canCreate ? (
    <Button ref={createRef} onClick={() => setCreating(true)}>
      <Plus data-icon="inline-start" aria-hidden="true" /> 新建环境
    </Button>
  ) : undefined;

  return (
    <CrudCollection
      title="运行环境"
      headerActions={createBtn}
      rows={shown}
      rowKey={(e) => e.id}
      rowLabel={(e) => e.name}
      columns={columns}
      tableLabel="运行环境列表"
      storageKey="pace.runtime-environments.columns"
      onRowClick={(e) => openEnv(e.id)}
      view={search.view ?? 'cards'}
      onViewChange={(view) => patch({ view })}
      card={{ title: envLink, badge: defaultBadge, hover: 'lift' }}
      search={q}
      onSearchChange={(v) => patch({ q: v || undefined })}
      searchPlaceholder="搜索运行环境"
      filterChips={mkChip('q', '关键词', q.trim(), clearQ)}
      onClearFilters={clearQ}
      status={envs.isPending ? 'pending' : envs.isError ? 'error' : 'success'}
      error={envs.error}
      onRetry={() => void envs.refetch()}
      count={shown.length}
      countLabel="个运行环境"
      countPartial={!(envs.data !== undefined && !envs.hasNextPage)}
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'environments',
        title: '定义沙盒运行环境',
        description: canCreate
          ? '自定义依赖与系统工具，为专家代码执行提供隔离镜像。'
          : '当前账户没有创建运行环境的权限。',
        action: canCreate ? (
          <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
            <Plus data-icon="inline-start" aria-hidden="true" /> 新建环境
          </Button>
        ) : undefined,
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '没有匹配的运行环境',
        action: (
          <Button variant="outline" size="sm" onClick={clearQ}>
            清除全部筛选
          </Button>
        ),
      }}
      cursorFooter={{ query: envs, errorTitle: '列表没有加载完' }}
      extra={
        creating && (
          <FormDialog
            title="新建运行环境"
            submitLabel="创建"
            pendingLabel="创建中…"
            draft="填写的内容会丢失。"
            triggerRef={createRef}
            schema={envSchema}
            defaultValues={{ name: '', dockerfile: DEFAULT_RUNTIME_DOCKERFILE }}
            onClose={() => setCreating(false)}
            onSubmit={async (values) => {
              const env = await create.mutateAsync(values);
              toastSuccess(`已创建「${env.name}」`);
              openEnv(env.id, true);
            }}
          >
            {(f, { pending }) => (
              <>
                <FormField control={f.control} name="name" label="名称" required disabled={pending} />
                <TextareaField
                  control={f.control}
                  name="dockerfile"
                  label="Dockerfile"
                  rows={14}
                  mono
                  disabled={pending}
                />
              </>
            )}
          </FormDialog>
        )
      }
    />
  );
}
