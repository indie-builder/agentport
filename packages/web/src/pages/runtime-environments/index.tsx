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
import { FormDialog, RhfInput, RhfTextarea } from '../../components/form-fields.js';
import { EntityCard, DataView as ListDataView } from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { SearchInput } from '../../components/search-input.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { formatRelative, shortId } from '../../lib/format.js';
import { meQuery, useCreateRuntimeEnvironment, useRuntimeEnvironments } from '../../lib/queries.js';
import { buildFilterChips, patchSearch, type SearchPatch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const environmentFormSchema = z.object({
  name: z.string().trim().min(1, '不能为空，请填写后再创建'),
  dockerfile: z.string(),
});

export function RuntimeEnvironmentsPage() {
  const environments = useRuntimeEnvironments();
  const navigate = useNavigate({ from: '/runtime-environments/' });
  const location = useLocation();
  const search = useSearch({ from: '/_shell/runtime-environments/' });
  const [creating, setCreating] = useState(false);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const query = search.q ?? '';
  const fullyLoaded = environments.data !== undefined && !environments.hasNextPage;
  const me = useQuery(meQuery);
  const canCreate = can(me.data, 'runtime_environments.create');
  const view = search.view ?? 'cards';

  const setSearch = (patch: SearchPatch<{ q?: string; view?: 'cards' | 'table' }>) =>
    void navigate({
      to: '/runtime-environments',
      search: (c) => patchSearch(c, patch),
      replace: true,
    });

  const shown = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return (environments.data ?? [])
      .filter((env) => env.name.toLocaleLowerCase().includes(needle))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }, [environments.data, query]);

  const toDetail = (id: string) => ({
    to: '/runtime-environments/$environmentId' as const,
    params: { environmentId: id },
    search: { backTo: location.href },
  });

  const isCustomDefault = (env: RuntimeEnvironment) =>
    env.isDefault && env.name !== DEFAULT_RUNTIME_ENVIRONMENT_NAME;

  const clearSearch = () => setSearch({ q: undefined });

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="运行环境"
          actions={
            canCreate && !(environments.data && environments.data.length === 0) ? (
              <Button ref={createTriggerRef} onClick={() => setCreating(true)}>
                <Plus data-icon="inline-start" /> 新建环境
              </Button>
            ) : null
          }
        />
        <PageToolbar>
          <SearchInput
            className="w-56"
            label="搜索运行环境"
            placeholder="搜索运行环境"
            value={query}
            onChange={(next) => setSearch({ q: next || undefined })}
          />
          <div className="ml-auto flex flex-wrap items-center gap-3">
            <span role="status" className="text-xs text-muted-foreground">
              {environments.isPending
                ? '加载中…'
                : environments.isError
                  ? '数量不可用'
                  : `${fullyLoaded ? '共' : '已加载'} ${shown.length} 个运行环境`}
            </span>
            <ViewToggle value={view} onChange={(next) => setSearch({ view: next })} />
          </div>
        </PageToolbar>
      </PageTopbar>

      <PageBody>
        <ListDataView
          view={view}
          items={shown}
          itemKey={(env) => env.id}
          rowLabel={(env) => env.name}
          label="运行环境列表"
          storageKey="pace.runtime-environments.columns"
          hideRowCount
          isLoading={environments.isPending}
          error={environments.error}
          onRetry={() => void environments.refetch()}
          loadingRows={4}
          isEmpty={fullyLoaded && shown.length === 0}
          isFiltered={(environments.data?.length ?? 0) > 0}
          activeFilters={buildFilterChips([
            query.trim()
              ? { key: 'q', label: '关键词', value: query.trim(), onRemove: clearSearch }
              : null,
          ])}
          onClearFilters={clearSearch}
          filteredEmpty={{ title: '没有匹配的运行环境' }}
          empty={{
            scale: 'page',
            specimen: 'environments',
            title: '定义沙盒运行环境',
            description: canCreate
              ? '自定义依赖与系统工具，为专家代码执行提供隔离镜像。'
              : '当前账户没有创建运行环境的权限。',
            action: canCreate ? (
              <Button ref={createTriggerRef} onClick={() => setCreating(true)}>
                <Plus data-icon="inline-start" aria-hidden="true" /> 新建环境
              </Button>
            ) : undefined,
          }}
          columns={[
            {
              id: 'name',
              header: '名称',
              locked: true,
              width: 'minmax(220px,2fr)',
              sortValue: (env) => env.name,
              cell: (env) => (
                <div className="flex min-w-0 items-center gap-2">
                  <Link
                    {...toDetail(env.id)}
                    className="min-w-0 truncate font-medium text-fg hover:underline"
                  >
                    {env.name}
                  </Link>
                  {isCustomDefault(env) ? <Badge variant="secondary">默认</Badge> : null}
                </div>
              ),
            },
            col.mono<RuntimeEnvironment>('onlineVersion', '线上版本', (e) => e.onlineVersionId, {
              fallback: '未发布',
              format: shortId,
              width: 'minmax(140px,1fr)',
            }),
            col.date<RuntimeEnvironment>('updatedAt', '更新时间', (e) => e.updatedAt, {
              mode: 'relative',
              width: 'minmax(120px,1fr)',
            }),
          ]}
          onRowClick={(env) => void navigate(toDetail(env.id))}
          pagination={{ query: environments, errorTitle: '列表没有加载完' }}
          renderCard={(env) => (
            <EntityCard
              titleAttr={env.name}
              title={
                <Link
                  {...toDetail(env.id)}
                  className="min-w-0 truncate font-medium text-fg hover:underline"
                >
                  {env.name}
                </Link>
              }
              badge={isCustomDefault(env) ? <Badge variant="secondary">默认</Badge> : undefined}
            >
              <RecordRows
                rows={[
                  {
                    label: '线上版本',
                    value: env.onlineVersionId ? shortId(env.onlineVersionId) : '未发布',
                    mono: Boolean(env.onlineVersionId),
                  },
                  { label: '更新时间', value: formatRelative(env.updatedAt) },
                ]}
              />
            </EntityCard>
          )}
        />
      </PageBody>

      {creating ? (
        <CreateEnvironmentDialog
          getReturnFocus={() =>
            createTriggerRef.current?.isConnected ? createTriggerRef.current : null
          }
          onClose={() => setCreating(false)}
          onCreated={(env) => {
            setCreating(false);
            void navigate({ ...toDetail(env.id), ignoreBlocker: true });
          }}
        />
      ) : null}
    </Page>
  );
}

function CreateEnvironmentDialog(p: {
  onClose: () => void;
  onCreated: (environment: RuntimeEnvironment) => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const create = useCreateRuntimeEnvironment();
  const pending = create.isPending;
  const { control, handleSubmit, reset, watch, formState } = useZodForm(environmentFormSchema, {
    defaultValues: { name: '', dockerfile: DEFAULT_RUNTIME_DOCKERFILE },
  });

  const submit = handleSubmit(async (values) => {
    try {
      const env = await create.mutateAsync({ name: values.name, dockerfile: values.dockerfile });
      reset(values);
      toastSuccess(`已创建「${env.name}」`);
      p.onCreated(env);
    } catch (error) {
      toastError(error);
    }
  });

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title="新建运行环境"
      finalFocus={p.getReturnFocus}
      isDirty={formState.isDirty}
      isSubmitting={pending}
      submitLabel="创建"
      submittingLabel="创建中…"
      submitDisabled={!watch('name').trim()}
      onSubmit={submit}
      confirmDiscard={{ closeDraft: '填写的内容会丢失。', draft: '填写的内容会丢失。' }}
    >
      <RhfInput
        control={control}
        name="name"
        id="runtime-environment-name"
        label="名称"
        required
        disabled={pending}
        autoComplete="off"
      />
      <RhfTextarea
        control={control}
        name="dockerfile"
        id="runtime-environment-dockerfile"
        label="Dockerfile"
        rows={14}
        disabled={pending}
        inputClassName="font-mono text-xs leading-5"
      />
    </FormDialog>
  );
}
