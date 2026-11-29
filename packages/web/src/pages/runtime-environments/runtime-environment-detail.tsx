import type { RuntimeEnvironmentVersionStatus } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { EllipsisVertical, Hammer, Trash2 } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { BackLink } from '../../components/back-link.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormField } from '../../components/form-fields.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { SourceEditor } from '../../components/source-editor.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { Input } from '../../components/ui/input.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { can } from '../../lib/access.js';
import { useFormBlocker } from '../../lib/form.js';
import { shortId } from '../../lib/format.js';
import {
  meQuery,
  useBuildRuntimeEnvironment,
  useDeleteRuntimeEnvironment,
  useRuntimeEnvironment,
  useRuntimeEnvironmentVersions,
  useUpdateRuntimeEnvironment,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { EnvironmentVersionsTab } from './environment-versions-tab.js';

type DetailTab = 'versions' | 'dockerfile';

const runtimeEnvironmentFormSchema = z.object({
  name: z.string().superRefine((value, ctx) => {
    if (value.trim() === '') ctx.addIssue({ code: 'custom', message: '不能为空，请填写后再保存' });
  }),
  dockerfile: z.string(),
});
type RuntimeEnvironmentFormValues = z.infer<typeof runtimeEnvironmentFormSchema>;

export function RuntimeEnvironmentDetailPage() {
  const { environmentId } = useParams({ from: '/_shell/runtime-environments/$environmentId' });
  const search = useSearch({ from: '/_shell/runtime-environments/$environmentId' });
  const navigate = useNavigate();
  const me = useQuery(meQuery);
  const canUpdate = can(me.data, 'runtime_environments.update');
  const canBuild = can(me.data, 'runtime_environments.build');
  const canPublish = can(me.data, 'runtime_environments.publish');
  const canDelete = can(me.data, 'runtime_environments.delete');
  const backTo = search.backTo ?? '/runtime-environments';
  const activeTab: DetailTab = search.tab ?? 'versions';
  const environment = useRuntimeEnvironment(environmentId);
  const versions = useRuntimeEnvironmentVersions(environmentId);
  const update = useUpdateRuntimeEnvironment();
  const build = useBuildRuntimeEnvironment();
  const remove = useDeleteRuntimeEnvironment();
  const form = useZodForm(runtimeEnvironmentFormSchema, {
    defaultValues: { name: '', dockerfile: '' },
  });
  const { control, register, reset, handleSubmit, formState } = form;
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);
  const baselineIdRef = useRef<string | null>(null);
  const readIsDirty = useEffectEvent(() => form.formState.isDirty);

  useEffect(() => {
    const data = environment.data;
    if (!data) return;
    if (baselineIdRef.current === data.id && readIsDirty()) return;
    reset({ name: data.name, dockerfile: data.dockerfile });
    baselineIdRef.current = data.id;
  }, [environment.data, reset]);

  const updateSearch = (patch: {
    status?: RuntimeEnvironmentVersionStatus | undefined;
    version?: string | undefined;
    tab?: DetailTab | undefined;
  }): void => {
    void navigate({
      from: '/runtime-environments/$environmentId',
      to: '/runtime-environments/$environmentId',
      params: { environmentId },
      search: (prev) => ({ ...prev, ...patch }),
      replace: true,
    });
  };

  const dirty = !leaving && formState.isDirty;
  const pending = update.isPending || remove.isPending;
  const blocker = useFormBlocker(dirty, pending, { ignoreSamePath: true });
  const blockerRef = useRef(blocker);
  useEffect(() => {
    blockerRef.current = blocker;
  }, [blocker]);

  if (environment.data === undefined) {
    return (
      <Page>
        <PageTopbar>
          <PageHeader title="运行环境" />
        </PageTopbar>
        <PageBody>
          <ListStateBoundary
            isLoading={environment.isPending}
            error={environment.error}
            onRetry={() => void environment.refetch()}
            loadingRows={4}
            isEmpty={false}
          >
            {null}
          </ListStateBoundary>
        </PageBody>
      </Page>
    );
  }

  const current = environment.data;

  const save = handleSubmit(async (values: RuntimeEnvironmentFormValues) => {
    if (!canUpdate) return;
    try {
      const saved = await update.mutateAsync({
        id: current.id,
        patch: { name: values.name.trim(), dockerfile: values.dockerfile },
      });
      reset({ name: saved.name, dockerfile: saved.dockerfile });
      baselineIdRef.current = saved.id;
      toastSuccess('已保存');
    } catch (error) {
      toastError(error);
    }
  });

  const startBuild = (): void => {
    if (dirty) {
      toastError(new Error('请先保存配置，再构建新版本。'));
      return;
    }
    build.mutate(current.id, {
      onSuccess: () => toastSuccess('已提交构建'),
      onError: toastError,
    });
  };

  const deleteEnvironment = async (): Promise<void> => {
    await remove.mutateAsync(current.id);
    blockerRef.current.reset?.();
    setLeaving(true);
    toastSuccess('已删除运行环境');
    void navigate({ href: backTo, ignoreBlocker: true });
  };

  return (
    <Page>
      <Tabs
        value={activeTab}
        onValueChange={(next, details) => {
          details.cancel();
          if (next === activeTab || (next !== 'versions' && next !== 'dockerfile')) return;
          updateSearch({ tab: next });
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <PageTopbar>
          <PageHeader
            title={current.name}
            eyebrow={
              <div className="flex flex-wrap items-center gap-1.5">
                {current.isDefault ? <Badge variant="secondary">默认</Badge> : null}
                {current.onlineVersionId ? (
                  <Badge variant="mono">线上 {shortId(current.onlineVersionId)}</Badge>
                ) : (
                  <Badge variant="outline">未发布线上版本</Badge>
                )}
              </div>
            }
            leading={
              <BackLink to={backTo} label={search.backTo ? '返回来源' : '返回运行环境列表'} />
            }
            actions={
              canBuild || canDelete ? (
                <>
                  {canBuild ? (
                    <Button onClick={startBuild} disabled={build.isPending}>
                      <Hammer data-icon="inline-start" />
                      {build.isPending ? '提交中…' : '构建新版本'}
                    </Button>
                  ) : null}
                  {canDelete ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            ref={deleteTriggerRef}
                            variant="ghost"
                            size="icon"
                            aria-label="运行环境操作"
                          >
                            <EllipsisVertical />
                          </Button>
                        }
                      />
                      <DropdownMenuContent align="end">
                        <DropdownMenuGroup>
                          <DropdownMenuItem
                            variant="destructive"
                            disabled={current.isDefault}
                            title={current.isDefault ? '默认运行环境不能删除' : undefined}
                            onSelect={() => setConfirmingDelete(true)}
                          >
                            <Trash2 aria-hidden="true" /> 删除
                          </DropdownMenuItem>
                        </DropdownMenuGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </>
              ) : undefined
            }
          />
          <div className="border-b border-line">
            <TabsList variant="line" aria-label="运行环境分区">
              <TabsTrigger value="versions">
                版本与构建
                {versions.data !== undefined ? (
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {versions.data.length}
                  </span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger value="dockerfile">
                Dockerfile 配置
                {dirty ? (
                  <>
                    <span
                      className="size-1.5 rounded-full bg-fg"
                      title="有未保存更改"
                      aria-hidden="true"
                    />
                    <span className="sr-only">（有未保存更改）</span>
                  </>
                ) : null}
              </TabsTrigger>
            </TabsList>
          </div>
        </PageTopbar>

        <PageBody>
          <TabsContent value="versions" className="flex min-w-0 flex-col gap-4">
            {activeTab === 'versions' ? (
              <EnvironmentVersionsTab
                environmentId={current.id}
                onlineVersionId={current.onlineVersionId}
                statusFilter={search.status}
                selectedVersionId={search.version}
                canBuild={canBuild}
                canPublish={canPublish}
                buildPending={build.isPending}
                onStartBuild={startBuild}
                onUpdateSearch={updateSearch}
              />
            ) : null}
          </TabsContent>

          <TabsContent value="dockerfile" className="flex min-h-0 flex-1 flex-col">
            {activeTab === 'dockerfile' ? (
              <form className="flex min-h-0 flex-1 flex-col gap-4" onSubmit={save}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <FormField
                    label="名称"
                    htmlFor="runtime-environment-name"
                    orientation="horizontal"
                    disabled={update.isPending}
                    error={formState.errors.name?.message}
                    errorId="runtime-environment-name-error"
                    className="w-auto items-start gap-3"
                  >
                    <Input
                      {...register('name')}
                      id="runtime-environment-name"
                      maxLength={64}
                      autoComplete="off"
                      readOnly={!canUpdate}
                      disabled={update.isPending}
                      aria-required="true"
                      aria-invalid={Boolean(formState.errors.name)}
                      aria-describedby={
                        formState.errors.name ? 'runtime-environment-name-error' : undefined
                      }
                      className="w-64"
                    />
                  </FormField>
                  {canUpdate ? (
                    <div className="flex items-center gap-3">
                      {dirty ? (
                        <span className="text-xs text-muted-foreground">有未保存更改</span>
                      ) : null}
                      <Button type="submit" disabled={!dirty || update.isPending}>
                        {update.isPending ? '保存中…' : '保存更改'}
                      </Button>
                    </div>
                  ) : null}
                </div>
                <FormField
                  label="Dockerfile"
                  htmlFor="runtime-environment-dockerfile"
                  disabled={update.isPending}
                  className="flex min-h-0 flex-1 flex-col"
                >
                  <Controller
                    control={control}
                    name="dockerfile"
                    render={({ field }) => (
                      <SourceEditor
                        id="runtime-environment-dockerfile"
                        language="text"
                        aria-label="Dockerfile"
                        value={field.value}
                        onChange={field.onChange}
                        onBlur={field.onBlur}
                        readOnly={!canUpdate}
                        disabled={update.isPending}
                        className="min-h-[360px] flex-1"
                      />
                    )}
                  />
                </FormField>
              </form>
            ) : null}
          </TabsContent>
        </PageBody>
      </Tabs>

      {confirmingDelete ? (
        <ConfirmDialog
          open
          title="删除运行环境"
          description={`删除「${current.name}」及其全部构建版本记录，此操作不可撤销。`}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={deleteEnvironment}
          finalFocus={() =>
            deleteTriggerRef.current?.isConnected ? deleteTriggerRef.current : null
          }
        />
      ) : null}
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的更改？"
        description={
          update.isPending
            ? '正在保存，请等待请求完成。'
            : remove.isPending
              ? '正在删除，请等待请求完成。'
              : '离开后运行环境配置的修改会丢失。'
        }
        confirmLabel="放弃并离开"
        confirmDisabled={pending}
        onConfirm={async () => blocker.proceed()}
      />
    </Page>
  );
}
