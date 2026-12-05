import * as S from '@agentport/shared';
import * as I from 'lucide-react';
import { useState } from 'react';
import { CodeBlock, JsonBlock } from '../../components/code-block.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import * as ST from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import * as F from '../../components/ui/field.js';
import { FileInput, FileInputTrigger } from '../../components/ui/file-input.js';
import * as Tb from '../../components/ui/table.js';
import { Textarea } from '../../components/ui/textarea.js';
import {
  formatDateTime,
  formatDuration,
  runtimeEnvironmentOptions,
  shortId,
} from '../../lib/format.js';
import { errorMessage } from '../../lib/orpc.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { type LastTest, ModalBox, SimpleSelect } from './server-dialogs.js';

const OPENAPI_HEADS: [string, string?][] = [['名称'], ['方法', 'w-20'], ['路径'], ['描述']];

export const toggleSet = (prev: Set<string>, key: string, on: boolean) => {
  const next = new Set(prev);
  if (on) next.add(key);
  else next.delete(key);
  return next;
};

export function ToolCatalogDialog(p: {
  server: S.Server;
  lastTest: LastTest | null;
  pending: boolean;
  testing: boolean;
  canTest: boolean;
  onRetest: (trigger: HTMLElement) => void;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const res = p.lastTest?.result ?? null;
  const tools = res?.ok ? res.tools : [];
  const env = res
    ? (res.runtimeEnvironment ?? null)
    : (p.server.lastTestRuntimeEnvironment ?? null);
  const testedAt = p.lastTest?.at ?? p.server.lastTestedAt ?? null;
  const ok = res ? res.ok : p.server.lastTestOk === true;
  const keyed = (() => {
    const seen = new Map<string, number>();
    return tools.map((t) => {
      const n = seen.get(t.name) ?? 0;
      seen.set(t.name, n + 1);
      return { key: `${t.name}#${n}`, tool: t };
    });
  })();
  return (
    <ModalBox
      title={`工具与试连「${p.server.name}」`}
      {...(testedAt || res ? { description: '最近一次试连结果，只代表这一个环境版本。' } : {})}
      finalFocus={p.getReturnFocus}
      className="max-w-2xl sm:max-w-2xl"
      onClose={p.onClose}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
          {env && (
            <span
              className="font-mono"
              title={`${env.environmentName} · ${env.versionId} · ${env.imageId}`}
            >
              环境 {env.environmentName} · {shortId(env.versionId)}
            </span>
          )}
          {res?.serverInfo && (
            <span className="font-mono">
              {res.serverInfo.name} {res.serverInfo.version}
            </span>
          )}
          {testedAt && (
            <span className="font-mono tabular-nums">
              {formatDateTime(testedAt)}
              {res ? ` · ${formatDuration(res.durationMs)}` : ''}
            </span>
          )}
          {p.canTest && (
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              disabled={p.pending}
              aria-busy={p.testing}
              onClick={(e) => p.onRetest(e.currentTarget)}
            >
              <I.RefreshCw data-icon="inline-start" />
              {p.testing ? '测试中…' : testedAt || res ? '重新测试' : '测试连接'}
            </Button>
          )}
        </div>
        {res && !res.ok && (
          <F.Field className="gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">失败原因</span>
            <p className="break-words rounded-item bg-danger-soft p-3 font-mono text-xs leading-relaxed text-danger">
              {res.error ?? '服务没有返回原因。'}
            </p>
          </F.Field>
        )}
        {!res && (
          <ST.EmptyState
            variant="idle"
            scale="inline"
            icon={<I.PlugZap />}
            title={
              p.testing
                ? '正在测试连接…'
                : !testedAt
                  ? '尚未测试连通性'
                  : ok
                    ? '重新测试后查看工具目录'
                    : '重新测试后查看失败原因'
            }
            action={
              p.canTest && !p.testing ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={p.pending}
                  onClick={(e) => p.onRetest(e.currentTarget)}
                >
                  {testedAt ? '重新测试' : '立即测试连接'}
                </Button>
              ) : undefined
            }
          />
        )}
        {tools.length === 0 && res?.ok && (
          <ST.EmptyState
            variant="idle"
            scale="inline"
            icon={<I.Wrench />}
            title="连接成功，但服务未返回可用工具"
          />
        )}
        {keyed.length > 0 && (
          <ul aria-label="工具目录" className="flex flex-col divide-y border-y">
            {keyed.map(({ key, tool: t }) => (
              <li key={key} className="flex flex-col gap-2 py-3">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-mono text-xs text-fg">{t.name}</span>
                  {t.title && t.title !== t.name && (
                    <span className="text-xs text-muted-foreground">{t.title}</span>
                  )}
                </div>
                {t.description && <p className="text-sm text-muted-foreground">{t.description}</p>}
                {t.inputSchema && <JsonBlock value={t.inputSchema} maxHeight="12rem" />}
              </li>
            ))}
          </ul>
        )}
      </div>
    </ModalBox>
  );
}

export function TestEnvironmentDialog(p: {
  server: S.Server;
  lastTest: LastTest | null;
  environments: S.RuntimeEnvironment[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  getReturnFocus: () => HTMLElement | null;
  onClose: () => void;
  onConfirm: (id: string) => void;
}) {
  const options = runtimeEnvironmentOptions(p.environments);
  const lastId =
    (p.lastTest ? p.lastTest.result.runtimeEnvironment : p.server.lastTestRuntimeEnvironment)
      ?.environmentId ?? null;
  const missing = lastId !== null && !p.environments.some((e) => e.id === lastId);
  const initId =
    lastId !== null && p.environments.some((e) => e.id === lastId && !e.isDefault)
      ? lastId
      : 'default';
  const [picked, setPicked] = useState<string | null>(null);
  const envId = picked ?? initId;
  return (
    <ModalBox
      title={`测试 ${p.server.name}`}
      finalFocus={p.getReturnFocus}
      className="max-w-md sm:max-w-md"
      onClose={p.onClose}
      footer={(close, finish) => (
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={close}>
            取消
          </Button>
          <Button
            disabled={p.loading || p.error !== null}
            onClick={() => finish(() => p.onConfirm(envId))}
          >
            开始测试
          </Button>
        </div>
      )}
    >
      <F.Field>
        <F.FieldLabel htmlFor="server-test-environment">运行环境</F.FieldLabel>
        {p.loading ? (
          <F.FieldDescription role="status">正在加载运行环境…</F.FieldDescription>
        ) : p.error !== null ? (
          <ST.ErrorState title="运行环境列表没有加载出来" error={p.error} onRetry={p.onRetry} />
        ) : (
          <>
            <SimpleSelect
              id="server-test-environment"
              value={envId}
              options={options}
              onChange={setPicked}
              describedBy={missing ? 'server-test-environment-hint' : undefined}
            />
            {missing && (
              <F.FieldDescription id="server-test-environment-hint">
                上次使用的环境已不在当前列表中，已预选默认环境；确认后按所选环境测试。
              </F.FieldDescription>
            )}
          </>
        )}
      </F.Field>
    </ModalBox>
  );
}

export function ConnectionDialog(p: {
  server: S.Server;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const token = Q.useServerToken(p.server.id);
  const rotate = Q.useRotateServerToken(p.server.id);
  const [revealed, setRevealed] = useState<{ token: string; endpoint: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const data = revealed ?? token.data;
  const retry = (label: string) => (
    <p className="flex items-center gap-2 text-xs text-muted-foreground">
      {label}读取失败。
      <Button variant="outline" size="sm" onClick={() => void token.refetch()}>
        <I.RefreshCw className="size-3.5" /> 重试
      </Button>
    </p>
  );
  return (
    <ModalBox
      title={`连接「${p.server.name}」`}
      description="外部 Host 用这个端点与 Bearer token 访问；token 只在这里轮换时才显示明文。"
      finalFocus={p.getReturnFocus}
      pending={rotate.isPending}
      onClose={p.onClose}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">Endpoint</span>
          {token.isError && !revealed ? (
            retry('Endpoint ')
          ) : (
            <CodeBlock code={data?.endpoint ?? '加载中…'} copyLabel="复制 Endpoint" />
          )}
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">Token</span>
          {data ? (
            data.token === S.SECRET_MASK || !revealed ? (
              <p className="text-sm text-muted-foreground">
                {S.SECRET_MASK} 已配置。点「轮换 Token」生成新的明文，旧的立即失效。
              </p>
            ) : (
              <div data-agent-secret className="min-w-0">
                <CodeBlock code={data.token} copyLabel="复制 Token" />
              </div>
            )
          ) : token.isError ? (
            retry('Token ')
          ) : (
            <p className="text-xs text-muted-foreground">加载中…</p>
          )}
          {revealed && (
            <p role="status" className="text-sm text-warning">
              只显示这一次，请立即保存；旧 token 已失效。
            </p>
          )}
        </div>
        <div className="flex justify-end">
          <Button
            variant="outline"
            size="sm"
            disabled={rotate.isPending}
            aria-busy={rotate.isPending}
            onClick={() => setConfirming(true)}
          >
            <I.KeyRound className="size-3.5" /> {rotate.isPending ? '轮换中' : '轮换'}
          </Button>
        </div>
      </div>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title="轮换 token？"
        description="旧 token 立即失效，正在使用的外部 Host 会中断。旧值不会再显示，只能把新 token 配置到每个 Host。"
        confirmLabel="轮换 token"
        onConfirm={async () => setRevealed(await rotate.mutateAsync(undefined))}
      />
    </ModalBox>
  );
}

export function ImportOpenApiDialog(p: {
  server: S.Server;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const preview = Q.usePreviewOpenApi(p.server.id);
  const importTools = Q.useImportOpenApi(p.server.id);
  const [spec, setSpec] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const res = preview.data ?? null;
  const pending = importTools.isPending;
  const replaceSpec = (v: string) => {
    setSpec(v);
    setSelected(new Set());
    preview.reset();
  };
  return (
    <ModalBox
      title="导入 OpenAPI 接口"
      description="每个 operation 转成一个 MCP 工具，导入前可挑选需要的接口。"
      finalFocus={p.getReturnFocus}
      pending={pending}
      onClose={p.onClose}
      className="max-w-3xl sm:max-w-3xl"
      footer={(close) => (
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={pending} onClick={close}>
            取消
          </Button>
          <Button
            type="button"
            disabled={selected.size === 0 || pending}
            aria-busy={pending}
            onClick={() =>
              selected.size > 0 &&
              !pending &&
              importTools.mutate(
                { spec: spec.trim(), selectedNames: [...selected] },
                {
                  onSuccess: (d) => {
                    toastSuccess(`已导入 ${d.created.length} 个工具`);
                    close();
                  },
                  onError: toastError,
                },
              )
            }
          >
            {pending ? '导入中…' : `导入选中 (${selected.size})`}
          </Button>
        </div>
      )}
    >
      <div className="flex flex-col gap-5">
        <F.Field className="gap-1.5">
          <F.FieldLabel htmlFor={`openapi-spec-${p.server.id}`}>
            OpenAPI / Swagger 文档
          </F.FieldLabel>
          <Textarea
            id={`openapi-spec-${p.server.id}`}
            value={spec}
            disabled={pending || preview.isPending}
            rows={6}
            className="min-h-40 font-mono text-xs"
            placeholder="粘贴 JSON 或 YAML 文档内容…"
            onChange={(e) => replaceSpec(e.target.value)}
          />
          <F.FieldDescription>支持 OpenAPI 3.x 与 Swagger 2.0，JSON 或 YAML。</F.FieldDescription>
        </F.Field>
        <div className="flex flex-wrap items-center gap-2">
          <FileInput
            accept=".json,.yaml,.yml,application/json"
            disabled={pending || preview.isPending}
            className="contents"
            onValueChange={(fs, d) => {
              d.cancel();
              fs[0]?.text().then(replaceSpec).catch(toastError);
            }}
          >
            <FileInputTrigger variant="outline" size="sm">
              <I.Upload data-icon="inline-start" /> 选择文件
            </FileInputTrigger>
          </FileInput>
          <Button
            type="button"
            size="sm"
            disabled={!spec.trim() || preview.isPending || pending}
            aria-busy={preview.isPending}
            onClick={() =>
              spec.trim() &&
              !preview.isPending &&
              !pending &&
              preview.mutate(spec.trim(), {
                onSuccess: (d) => setSelected(new Set(d.tools.map((t) => t.name))),
                onError: toastError,
              })
            }
          >
            {preview.isPending ? '解析中…' : '解析预览'}
          </Button>
        </div>
        {preview.isError && (
          <p role="alert" className="text-sm text-danger">
            {errorMessage(preview.error)}
          </p>
        )}
        {res && res.warnings.length > 0 && (
          <ul
            aria-label="解析警告"
            className="flex flex-col gap-1 rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning"
          >
            {res.warnings.map((w) => (
              <li key={w} className="flex gap-1.5">
                <I.CircleAlert className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-words">{w}</span>
              </li>
            ))}
          </ul>
        )}
        {res && res.tools.length === 0 && (
          <p className="text-sm text-muted-foreground">未解析到任何接口。</p>
        )}
        {res && res.tools.length > 0 && (
          <div className="flex flex-col gap-2">
            <p className="text-sm text-muted-foreground">
              已选 {selected.size} / 共 {res.total}
            </p>
            <div className="max-h-80 overflow-y-auto rounded-lg border">
              <Tb.Table>
                <caption className="sr-only">解析出的接口</caption>
                <Tb.TableHeader>
                  <Tb.TableRow>
                    <Tb.TableHead className="w-10">
                      <span className="sr-only">选择</span>
                    </Tb.TableHead>
                    {OPENAPI_HEADS.map(([h, cls]) => (
                      <Tb.TableHead key={h} className={cls}>
                        {h}
                      </Tb.TableHead>
                    ))}
                  </Tb.TableRow>
                </Tb.TableHeader>
                <Tb.TableBody>
                  {res.tools.map((t) => (
                    <Tb.TableRow key={t.name}>
                      <Tb.TableCell>
                        <Checkbox
                          className="size-3.5"
                          aria-label={`导入工具 ${t.name}`}
                          checked={selected.has(t.name)}
                          disabled={pending}
                          onCheckedChange={(c) => setSelected((prev) => toggleSet(prev, t.name, c))}
                        />
                      </Tb.TableCell>
                      <Tb.TableCell className="font-mono text-xs text-fg">{t.name}</Tb.TableCell>
                      <Tb.TableCell>
                        <Badge variant="mono">
                          <span className="text-2xs">{t.method}</span>
                        </Badge>
                      </Tb.TableCell>
                      <Tb.TableCell className="font-mono text-2xs text-muted-foreground">
                        {t.pathTemplate}
                      </Tb.TableCell>
                      <Tb.TableCell
                        className="max-w-60 truncate text-2xs text-muted-foreground"
                        title={t.description}
                      >
                        {t.description || '—'}
                      </Tb.TableCell>
                    </Tb.TableRow>
                  ))}
                </Tb.TableBody>
              </Tb.Table>
            </div>
          </div>
        )}
      </div>
    </ModalBox>
  );
}

export function TestInvokeDialog(p: {
  server: S.Server;
  tool: S.ApiTool;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const run = Q.useTestInvokeTool(p.server.id);
  const [text, setText] = useState('{}');
  const parsed = (() => {
    try {
      const v: unknown = JSON.parse(text);
      return v && typeof v === 'object' && !Array.isArray(v)
        ? { args: v as Record<string, unknown> }
        : { error: '参数必须是 JSON 对象' };
    } catch (e) {
      return { error: `参数不是合法 JSON：${errorMessage(e)}` };
    }
  })();
  const pending = run.isPending;
  const res = run.data ?? null;
  const argsId = `test-invoke-args-${p.tool.id}`;
  const errId = `test-invoke-args-error-${p.tool.id}`;
  return (
    <ModalBox
      title={`试跑工具「${p.tool.name}」`}
      description={`${p.tool.method} ${p.tool.pathTemplate}`}
      finalFocus={p.getReturnFocus}
      pending={pending}
      onClose={p.onClose}
      footer={(close) => (
        <div className="flex justify-end">
          <Button type="button" variant="outline" disabled={pending} onClick={close}>
            关闭
          </Button>
        </div>
      )}
    >
      <div className="flex flex-col gap-5">
        <F.Field className="gap-1.5">
          <F.FieldLabel htmlFor={argsId}>调用参数</F.FieldLabel>
          <Textarea
            id={argsId}
            value={text}
            disabled={pending}
            rows={5}
            spellCheck={false}
            className="min-h-28 font-mono text-xs"
            aria-invalid={Boolean(parsed.error)}
            aria-describedby={parsed.error ? errId : undefined}
            onChange={(e) => setText(e.target.value)}
          />
          {parsed.error ? (
            <p id={errId} role="alert" className="text-sm text-danger">
              {parsed.error}
            </p>
          ) : (
            <F.FieldDescription>JSON 对象，对应工具 inputSchema 的属性。</F.FieldDescription>
          )}
        </F.Field>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            disabled={Boolean(parsed.error) || pending}
            aria-busy={pending}
            onClick={() =>
              parsed.args && !pending && run.mutate({ toolId: p.tool.id, args: parsed.args })
            }
          >
            {pending ? '运行中…' : '运行'}
          </Button>
          {pending && (
            <span className="text-sm text-muted-foreground" aria-live="polite">
              正在调用上游接口…
            </span>
          )}
        </div>
        {run.isError && (
          <p role="alert" className="text-sm text-danger">
            {errorMessage(run.error)}
          </p>
        )}
        {res && (
          <div className="flex flex-col gap-1.5">
            <p className="text-sm text-muted-foreground">
              {res.ok ? '调用成功' : '调用失败'} · 耗时 {formatDuration(res.durationMs)}
            </p>
            {res.ok ? (
              <pre className="max-h-60 overflow-y-auto overscroll-contain rounded-lg bg-chip p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-fg">
                {res.text || '（空响应）'}
              </pre>
            ) : (
              <p
                role="alert"
                className="max-h-60 overflow-y-auto overscroll-contain rounded-lg bg-danger-soft p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-danger"
              >
                {res.error ?? res.text ?? '调用失败'}
              </p>
            )}
          </div>
        )}
      </div>
    </ModalBox>
  );
}
