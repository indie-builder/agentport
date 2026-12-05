import * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { CrudCollection } from '../../components/crud-collection.js';
import type { DataColumn } from '../../components/data-table.js';
import { FormDialog } from '../../components/form-dialog.js';
import { RequiredMark } from '../../components/required-mark.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { can } from '../../lib/access.js';
import { formatRelative, shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';

const envSchema = z.object({
  name: z.string().trim().min(1, '不能为空，请填写后再创建'),
  dockerfile: z.string(),
});
const defaultBadge = (e: S.RuntimeEnvironment) =>
  e.isDefault && e.name !== S.DEFAULT_RUNTIME_ENVIRONMENT_NAME ? (
    <Badge variant="secondary">默认</Badge>
  ) : null;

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
    void navigate({
      to: '/runtime-environments',
      search: (cur) => ({ ...cur, ...p }),
      replace: true,
    });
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

  const envLink = (e: S.RuntimeEnvironment) => (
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

  const columns: DataColumn<S.RuntimeEnvironment>[] = [
    {
      id: 'name',
      header: '名称',
      locked: true,
      width: 'minmax(220px,2fr)',
      sortValue: (e) => e.name,
      cell: (e) => (
        <div className="flex min-w-0 items-center gap-2">
          {envLink(e)}
          {defaultBadge(e)}
        </div>
      ),
    },
    {
      id: 'onlineVersion',
      header: '线上版本',
      width: 'minmax(140px,1fr)',
      sortValue: (e) => e.onlineVersionId,
      cell: (e) =>
        e.onlineVersionId ? (
          <code className="font-mono text-xs text-muted-foreground">
            {shortId(e.onlineVersionId)}
          </code>
        ) : (
          <span className="text-muted-foreground">未发布</span>
        ),
    },
    {
      id: 'updatedAt',
      header: '更新时间',
      width: 'minmax(120px,1fr)',
      sortValue: (e) => Date.parse(e.updatedAt),
      cell: (e) => <span className="text-muted-foreground">{formatRelative(e.updatedAt)}</span>,
    },
  ];

  const createBtn = canCreate ? (
    <Button ref={createRef} onClick={() => setCreating(true)}>
      <Plus data-icon="inline-start" aria-hidden="true" /> 新建环境
    </Button>
  ) : undefined;

  return (
    <CrudCollection
      title="运行环境"
      headerActions={envs.data?.length === 0 ? undefined : createBtn}
      rows={shown}
      rowKey={(e) => e.id}
      rowLabel={(e) => e.name}
      columns={columns}
      tableLabel="运行环境列表"
      storageKey="pace.runtime-environments.columns"
      onRowClick={(e) => openEnv(e.id)}
      view={search.view ?? 'cards'}
      onViewChange={(view) => patch({ view })}
      cardGridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] pt-2"
      card={{ title: envLink, badge: defaultBadge }}
      search={q}
      onSearchChange={(v) => patch({ q: v || undefined })}
      searchPlaceholder="搜索运行环境"
      filterChips={
        q.trim() ? [{ key: 'q', label: '关键词', value: q.trim(), onRemove: clearQ }] : undefined
      }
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
        action: createBtn,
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
            defaultValues={{ name: '', dockerfile: S.DEFAULT_RUNTIME_DOCKERFILE }}
            onClose={() => setCreating(false)}
            onSubmit={async (values) => {
              const env = await create.mutateAsync(values);
              toastSuccess(`已创建「${env.name}」`);
              openEnv(env.id, true);
            }}
          >
            {(f, { pending }) => {
              const err = f.formState.errors.name?.message;
              return (
                <>
                  <Field data-invalid={Boolean(err)}>
                    <FieldLabel htmlFor="runtime-environment-name">
                      名称
                      <RequiredMark />
                    </FieldLabel>
                    <Input
                      id="runtime-environment-name"
                      {...f.register('name')}
                      maxLength={64}
                      autoComplete="off"
                      disabled={pending}
                      aria-required="true"
                      aria-invalid={Boolean(err)}
                      aria-describedby={err ? 'runtime-environment-name-error' : undefined}
                    />
                    <FieldError id="runtime-environment-name-error">{err}</FieldError>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="runtime-environment-dockerfile">Dockerfile</FieldLabel>
                    <Textarea
                      id="runtime-environment-dockerfile"
                      {...f.register('dockerfile')}
                      rows={14}
                      spellCheck={false}
                      disabled={pending}
                      className="font-mono text-xs leading-5"
                    />
                  </Field>
                </>
              );
            }}
          </FormDialog>
        )
      }
    />
  );
}
