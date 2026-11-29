import { type ConnectorCatalogItem, type Server, serverInputSchema } from '@agentport/shared';
import { useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { Button } from '../../components/ui/button.js';
import { FieldError, FieldLegend, FieldSet } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { applyProblemToForm } from '../../lib/form.js';
import { useCreateServer, useUpdateServer } from '../../lib/queries.js';
import { parsePairs } from '../../lib/resource-form.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  buildServerInput,
  catalogToForm,
  emptyServerForm,
  serverFormSchema,
  serverToForm,
} from './server-form-schema.js';
import { kindMeta } from './shared.js';

const creatableKinds = ['stdio', 'http', 'generated'] as const;

export function ServerFormDialog({
  server,
  initial = null,
  onClose,
  onSaved,
  getReturnFocus,
  readOnly = false,
}: {
  server: Server | null;
  initial?: ConnectorCatalogItem | null;
  onClose: () => void;
  onSaved: (server: Server, created: boolean) => void;
  getReturnFocus: () => HTMLElement | null;
  readOnly?: boolean | undefined;
}) {
  const creating = server === null;
  const viewOnly = readOnly && !creating;
  const prefill = creating && initial ? catalogToForm(initial) : null;
  const create = useCreateServer();
  const update = useUpdateServer();
  const form = useZodForm(serverFormSchema, {
    defaultValues: server ? serverToForm(server) : (prefill ?? emptyServerForm),
  });
  const { register, handleSubmit, reset, setValue, clearErrors, watch, formState } = form;
  const { errors, isDirty } = formState;
  const kind = watch('kind');
  const watched = watch();
  const [baseline, setBaseline] = useState(server);
  const [conflict, setConflict] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const pending = create.isPending || update.isPending || reloading;

  const reload = async (): Promise<void> => {
    if (!baseline || pending) return;
    setReloading(true);
    try {
      const latest = await api.server(baseline.id);
      if (!latest) throw new Error('该连接器已不存在，请关闭配置并刷新列表');
      setBaseline(latest);
      reset(serverToForm(latest));
      setConflict(false);
      setConfirmReload(false);
      setReloadError(null);
    } finally {
      setReloading(false);
    }
  };

  const submit = handleSubmit((values) => {
    if (!values.kind || pending || viewOnly) return;
    const pairs = parsePairs(values.pairs, values.kind === 'stdio' ? 'env' : 'headers');
    const parsed = serverInputSchema.safeParse(buildServerInput(values, pairs));
    if (!parsed.success) return;
    if (baseline) {
      update.mutate(
        { id: baseline.id, input: parsed.data, expectedUpdatedAt: baseline.updatedAt },
        {
          onSuccess: (saved) => {
            reset(values);
            toastSuccess('Server 已更新');
            onSaved(saved, false);
          },
          onError: (error) => {
            applyProblemToForm(form, error);
            if (error instanceof ApiError && error.status === 409) {
              setConflict(true);
              toastError(new Error('配置已被修改；当前草稿已保留，请加载最新配置后重新编辑。'));
              return;
            }
            toastError(error);
          },
        },
      );
    } else {
      create.mutate(parsed.data, {
        onSuccess: (saved) => {
          reset(values);
          toastSuccess('Server 已创建');
          onSaved(saved, true);
        },
        onError: (error) => {
          applyProblemToForm(form, error);
          toastError(error);
        },
      });
    }
  });

  const isStdio = kind === 'stdio';
  const urlLabel = kind === 'http' ? 'URL' : 'Base URL';
  const urlError = errors.url?.message ?? errors.baseUrl?.message;
  const pairsId = isStdio ? 'server-env' : 'server-headers';
  const pairsHintId = `${pairsId}-hint`;
  const pairsErrorId = `${pairsId}-error`;
  const secretHint = viewOnly
    ? '密钥只以 •••• 显示。'
    : '保存后密钥只以 •••• 返回；保持 •••• 不动即沿用原值。';

  return (
    <FormDialog
      open
      onClose={onClose}
      title={
        creating ? '新建连接器' : viewOnly ? `查看「${server.name}」` : `编辑「${server.name}」`
      }
      {...(!creating
        ? { description: viewOnly ? '只读查看，不能修改或保存。' : '来源类型不可修改。' }
        : {})}
      formId="server-form"
      finalFocus={getReturnFocus}
      isDirty={isDirty}
      isSubmitting={pending}
      readOnly={viewOnly}
      submitLabel={creating ? '创建' : '保存更改'}
      submitDisabled={kind === null || (!creating && !isDirty)}
      onSubmit={submit}
      confirmDiscard={{
        closeDraft: '这个 Server 的修改会丢失，密钥需要重新填写。',
        draft: '连接器配置的修改会丢失。',
      }}
    >
      {conflict ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          <p>配置已被修改，当前草稿已保留。加载最新配置会放弃此草稿。</p>
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => {
              setConfirmReload(true);
              setReloadError(null);
            }}
          >
            加载最新配置
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirmReload}
        onClose={() => {
          if (!pending) {
            setConfirmReload(false);
            setReloadError(null);
          }
        }}
        title="放弃草稿并加载最新配置？"
        description="当前未保存的更改会丢失。加载失败时会保留当前草稿。"
        confirmLabel="放弃并加载"
        confirmDisabled={pending}
        onConfirm={reload}
        onError={(error) => setReloadError(errorMessage(error))}
      >
        {reloadError ? <FieldError>{reloadError}</FieldError> : null}
      </ConfirmDialog>
      {creating ? (
        <FieldSet className="gap-2.5" disabled={pending} data-disabled={pending}>
          <FieldLegend variant="label" tone="muted" className="mb-2.5">
            来源类型
          </FieldLegend>
          <ToggleGroup
            disabled={pending}
            aria-label="来源类型"
            variant="outline"
            value={kind ? [kind] : []}
            onValueChange={(values) => {
              const next = values[0];
              if (next === 'stdio' || next === 'http' || next === 'generated') {
                setValue('kind', next, { shouldDirty: true });
                clearErrors();
              }
            }}
            className="grid w-full grid-cols-1 sm:grid-cols-3"
          >
            {creatableKinds.map((value) => (
              <ToggleGroupItem key={value} value={value} size="tile">
                <span>{kindMeta[value].label}</span>
                <span className="text-sm font-normal text-muted-foreground">
                  {kindMeta[value].newHint}
                </span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </FieldSet>
      ) : null}

      {kind === null ? null : (
        <>
          <FormField
            label="名称"
            htmlFor="server-name"
            required
            disabled={pending}
            error={errors.name?.message}
            description={errors.name ? undefined : '小写字母、数字、- 和 _。'}
            descriptionId="server-name-hint"
            errorId="server-name-error"
            className="gap-1.5"
          >
            <Input
              {...register('name')}
              value={watched.name}
              disabled={pending}
              readOnly={viewOnly}
              id="server-name"
              placeholder="filesystem"
              aria-required
              aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? 'server-name-error' : 'server-name-hint'}
            />
          </FormField>

          <FormField
            label="描述"
            htmlFor="server-desc"
            disabled={pending}
            error={errors.description?.message}
            errorId="server-desc-error"
            className="gap-1.5"
          >
            <Input
              {...register('description')}
              value={watched.description}
              disabled={pending}
              readOnly={viewOnly}
              id="server-desc"
              aria-invalid={Boolean(errors.description)}
              aria-describedby={errors.description ? 'server-desc-error' : undefined}
              placeholder="一句话说明它提供什么能力"
            />
          </FormField>

          {isStdio ? (
            <>
              <FormField
                label="命令"
                htmlFor="server-command"
                required
                disabled={pending}
                error={errors.command?.message}
                errorId="server-command-error"
                className="gap-1.5"
              >
                <Input
                  {...register('command')}
                  value={watched.command}
                  disabled={pending}
                  readOnly={viewOnly}
                  id="server-command"
                  placeholder="npx"
                  className="font-mono"
                  aria-required
                  aria-invalid={Boolean(errors.command)}
                  aria-describedby={errors.command ? 'server-command-error' : undefined}
                />
              </FormField>
              <FormField
                label="参数（每行一个）"
                htmlFor="server-args"
                disabled={pending}
                className="gap-1.5"
              >
                <Textarea
                  {...register('args')}
                  value={watched.args}
                  disabled={pending}
                  readOnly={viewOnly}
                  id="server-args"
                  rows={2}
                  className="font-mono text-xs"
                  placeholder={'-y\n@modelcontextprotocol/server-filesystem\n/tmp'}
                />
              </FormField>
            </>
          ) : (
            <FormField
              label={urlLabel}
              htmlFor="server-url"
              required
              disabled={pending}
              error={urlError}
              description={
                urlError
                  ? undefined
                  : kind === 'http'
                    ? 'MCP 端点地址，平台直接与它通信。'
                    : '上游 API 的根地址；工具路径会拼在它后面。'
              }
              descriptionId="server-url-hint"
              errorId="server-url-error"
              className="gap-1.5"
            >
              <Input
                {...register(kind === 'http' ? 'url' : 'baseUrl')}
                value={kind === 'http' ? watched.url : watched.baseUrl}
                disabled={pending}
                readOnly={viewOnly}
                id="server-url"
                placeholder={
                  kind === 'http' ? 'https://example.com/mcp' : 'https://api.example.com/v1'
                }
                className="font-mono text-xs"
                aria-required
                aria-invalid={Boolean(urlError)}
                aria-describedby={urlError ? 'server-url-error' : 'server-url-hint'}
              />
            </FormField>
          )}

          <FormField
            label={isStdio ? '环境变量（每行 KEY=value）' : 'Headers（每行 KEY=value）'}
            htmlFor={pairsId}
            disabled={pending}
            error={errors.pairs?.message}
            description={secretHint}
            descriptionId={pairsHintId}
            errorId={pairsErrorId}
            className="gap-1.5"
          >
            <Textarea
              {...register('pairs')}
              value={watched.pairs}
              disabled={pending}
              readOnly={viewOnly}
              id={pairsId}
              data-agent-secret
              aria-invalid={Boolean(errors.pairs)}
              aria-describedby={errors.pairs ? pairsErrorId : pairsHintId}
              rows={2}
              className="font-mono text-xs"
              placeholder={isStdio ? 'TOKEN=…' : 'Authorization=Bearer …'}
            />
          </FormField>

          {kind === 'generated' && !viewOnly ? (
            <p className="rounded-item bg-chip p-3 text-sm text-muted-foreground">
              保存后会直接打开工具编辑，把上游 HTTP API 的端点声明成 MCP 工具。
            </p>
          ) : null}
        </>
      )}
    </FormDialog>
  );
}
