import { type EmbedChannel, type EmbedChannelTheme, embedChannelThemeSchema } from '@agentport/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';

import { errorMessage } from '../../lib/api.js';
import { rpc } from '../../lib/orpc.js';
import * as q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { toOpts } from '../crud-collection.js';
import { FormDialog, FormField, SelectField, SwitchField, TextareaField } from '../form-dialog.js';
import * as F from '../ui/field.js';

export const EMBED_CHANNELS_KEY = ['integrations', 'embed-channels'] as const;

export const THEME_LABEL: Record<EmbedChannelTheme, string> = {
  system: '跟随系统',
  light: '亮色',
  dark: '暗色',
};

const THEME_OPTS = toOpts(THEME_LABEL) as { value: EmbedChannelTheme; label: string }[];

export function embedPath(publicToken: string) {
  return `/embed/${encodeURIComponent(publicToken)}`;
}

export function embedFullUrl(publicToken: string) {
  const path = embedPath(publicToken);
  return typeof window === 'undefined' ? path : `${window.location.origin}${path}`;
}

export function buildIframeSnippet(ch: Pick<EmbedChannel, 'name' | 'publicToken'>): string {
  const url = embedFullUrl(ch.publicToken);
  const title = ch.name.replace(/"/g, '&quot;');
  return `<iframe
  src="${url}"
  title="${title}"
  style="width: 100%; height: 640px; border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 12px;"
  allow="clipboard-write"
></iframe>`;
}

export function buildFloatingWidgetSnippet(ch: Pick<EmbedChannel, 'name' | 'publicToken'>): string {
  const url = embedFullUrl(ch.publicToken);
  const safeName = JSON.stringify(ch.name);
  const safeUrl = JSON.stringify(url);
  return `<script>
(function () {
  var open = false;
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = ${safeName};
  btn.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:99999;padding:10px 16px;border-radius:9999px;border:1px solid color-mix(in srgb,CanvasText 16%,transparent);background:CanvasText;color:Canvas;font:500 14px/1 sans-serif;cursor:pointer;box-shadow:0 6px 20px color-mix(in srgb,CanvasText 18%,transparent)';
  var box = document.createElement('iframe');
  box.src = ${safeUrl};
  box.title = ${safeName};
  box.allow = 'clipboard-write';
  box.style.cssText = 'display:none;position:fixed;right:20px;bottom:72px;z-index:99999;width:400px;max-width:calc(100vw - 32px);height:620px;max-height:calc(100vh - 96px);border:1px solid color-mix(in srgb,CanvasText 14%,transparent);border-radius:14px;background:Canvas;box-shadow:0 12px 32px color-mix(in srgb,CanvasText 18%,transparent)';
  btn.onclick = function () { open = !open; box.style.display = open ? 'block' : 'none'; };
  document.body.appendChild(box);
  document.body.appendChild(btn);
})();
</script>`;
}

const formSchema = z.object({
  name: z.string().trim().min(1, '请输入渠道名称').max(120),
  agentId: z.string().min(1, '请选择专家'),
  allowedOriginsText: z.string().max(15_000),
  welcomeMessage: z.string().max(2000),
  theme: embedChannelThemeSchema,
  rateLimitPerMinute: z.coerce.number().int().min(1, '最小 1 次/分').max(600, '最大 600 次/分'),
  rateLimitPerDay: z.coerce.number().int().min(1, '最小 1 次/天').max(100_000, '最大 100000 次/天'),
  enabled: z.boolean(),
});

function parseOrigins(text: string): string[] {
  const unique = new Set<string>();
  for (const raw of text.split(/[\n,]/)) {
    const trimmed = raw.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique].slice(0, 50);
}

export function EmbedChannelDialog(p: {
  editing?: EmbedChannel | null;
  defaultAgentId?: string | undefined;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const agents = q.useAgents();
  const editing = p.editing ?? null;
  const isEdit = editing !== null;

  const create = useMutation({
    mutationFn: (body: Parameters<typeof rpc.integrations.embedChannels.create>[0]['body']) =>
      rpc.integrations.embedChannels.create({ body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: EMBED_CHANNELS_KEY }),
  });

  const update = useMutation({
    mutationFn: (v: { id: string; body: Parameters<typeof rpc.integrations.embedChannels.update>[0]['body'] }) =>
      rpc.integrations.embedChannels.update({ params: { id: v.id }, body: v.body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: EMBED_CHANNELS_KEY }),
  });

  const agentOpts = (agents.data ?? []).filter((a) => !a.isDefault).map((a) => ({ value: a.id, label: a.name }));

  return (
    <FormDialog
      title={isEdit ? `编辑网站嵌入 · ${editing.name}` : '新建网站嵌入'}
      description="生成独立免登录的嵌入式对话页与可复制代码片段，支持按来源域名白名单与限流保护。"
      draft="当前填写的嵌入配置会丢失。"
      submitLabel={isEdit ? '保存修改' : '创建嵌入渠道'}
      pendingLabel="保存中…"
      onClose={p.onClose}
      schema={formSchema}
      defaultValues={{
        name: editing?.name ?? '',
        agentId: editing?.agentId ?? p.defaultAgentId ?? agentOpts[0]?.value ?? '',
        allowedOriginsText: editing?.allowedOrigins.join('\n') ?? '',
        welcomeMessage: editing?.welcomeMessage ?? '',
        theme: editing?.theme ?? 'system',
        rateLimitPerMinute: editing?.rateLimitPerMinute ?? 20,
        rateLimitPerDay: editing?.rateLimitPerDay ?? 500,
        enabled: editing?.enabled ?? true,
      }}
      onSubmit={async (v) => {
        const origins = parseOrigins(v.allowedOriginsText);
        const welcome = v.welcomeMessage.trim() || null;
        if (isEdit) {
          await update.mutateAsync({
            id: editing.id,
            body: {
              name: v.name,
              allowedOrigins: origins,
              welcomeMessage: welcome,
              theme: v.theme,
              rateLimitPerMinute: v.rateLimitPerMinute,
              rateLimitPerDay: v.rateLimitPerDay,
              enabled: v.enabled,
            },
          });
          toastSuccess('嵌入渠道已更新');
        } else {
          await create.mutateAsync({
            agentId: v.agentId,
            name: v.name,
            allowedOrigins: origins,
            welcomeMessage: welcome,
            theme: v.theme,
            rateLimitPerMinute: v.rateLimitPerMinute,
            rateLimitPerDay: v.rateLimitPerDay,
            enabled: v.enabled,
          });
          toastSuccess('嵌入渠道已创建');
        }
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField
            control={form.control}
            name="name"
            label="渠道名称"
            placeholder="官网帮助中心助手"
            required
            disabled={pending}
          />
          <SelectField
            control={form.control}
            name="agentId"
            label="绑定专家"
            required
            options={
              agentOpts.length > 0
                ? agentOpts
                : [
                    {
                      value: editing?.agentId ?? '__empty',
                      label: editing?.agentName ?? (agents.isPending ? '加载中…' : '暂无可用专家'),
                    },
                  ]
            }
            placeholder={agents.isPending ? '加载中…' : '选择要发布的专家'}
            description={isEdit ? '创建后不可变更绑定专家。' : '访客将与该专家的最新已发布版本对话。'}
            disabled={pending || isEdit || agents.isPending || agentOpts.length === 0}
          />
          {agents.isError && <F.FieldError>{errorMessage(agents.error)}</F.FieldError>}
          <SelectField control={form.control} name="theme" label="外观主题" options={THEME_OPTS} disabled={pending} />
          <TextareaField
            control={form.control}
            name="welcomeMessage"
            label="欢迎语"
            placeholder="你好！有什么我可以帮你的？"
            rows={2}
            disabled={pending}
          />
          <TextareaField
            control={form.control}
            name="allowedOriginsText"
            label="允许的来源域名（Origin 白名单）"
            description="每行一个完整 Origin（如 https://docs.example.com）；留空表示不限制来源。"
            placeholder={'https://docs.example.com\nhttps://app.example.com'}
            rows={3}
            disabled={pending}
          />
          <div className="grid grid-cols-2 gap-3">
            <FormField
              control={form.control}
              name="rateLimitPerMinute"
              label="每分钟限流（每 IP）"
              type="number"
              required
              disabled={pending}
            />
            <FormField
              control={form.control}
              name="rateLimitPerDay"
              label="每日限流（每 IP）"
              type="number"
              required
              disabled={pending}
            />
          </div>
          <SwitchField control={form.control} name="enabled" label="启用此嵌入渠道" disabled={pending} />
        </>
      )}
    </FormDialog>
  );
}
