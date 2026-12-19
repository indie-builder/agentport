import {
  type ImChannel,
  type ImChannelConfig,
  type ImChannelSecretsInput,
  type ImPlatform,
  imPlatformSchema,
  type ImSessionMode,
  imSessionModeSchema,
} from '@agentport/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type Control, Controller, Watch } from 'react-hook-form';
import { z } from 'zod';

import { errorMessage } from '../../lib/api.js';
import { rpc } from '../../lib/orpc.js';
import * as q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { toOpts } from '../crud-collection.js';
import { FormDialog, FormField, SelectField, SwitchField, TextareaField } from '../form-dialog.js';
import * as F from '../ui/field.js';
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '../ui/password-input.js';

export const IM_CHANNELS_KEY = ['integrations', 'im-channels'] as const;

export const IM_PLATFORM_LABEL: Record<ImPlatform, string> = {
  feishu: '飞书',
  wecom: '企业微信',
  dingtalk: '钉钉',
  slack: 'Slack',
};

export const IM_SESSION_MODE_LABEL: Record<ImSessionMode, string> = {
  user: '按用户',
  thread: '按话题',
  channel: '按群聊',
};

export const IM_PLATFORM_GUIDE: Record<ImPlatform, string> = {
  feishu:
    '在飞书开放平台创建企业自建应用，开启机器人能力并订阅 im.message.receive_v1 事件，将创建后生成的回调地址填入事件订阅请求地址。',
  wecom:
    '在企业微信管理后台创建自建应用，进入「接收消息 → 设置 API 接收」，填入下方 Token、EncodingAESKey 与创建后的回调地址。',
  dingtalk:
    '在钉钉开放平台创建企业内部应用机器人，选择 HTTP 消息接收模式，将回调地址配置为接收地址，并填入应用的 AppSecret 用于签名校验。',
  slack:
    '在 Slack API 创建应用，配置 Bot Token Scopes（app_mentions:read、im:history、chat:write），并在 Event Subscriptions 填入回调地址。',
};

const PLATFORM_OPTS = toOpts(IM_PLATFORM_LABEL) as { value: ImPlatform; label: string }[];
const SESSION_MODE_OPTS = toOpts(IM_SESSION_MODE_LABEL) as { value: ImSessionMode; label: string }[];

export function imCallbackFullUrl(callbackPath: string): string {
  return typeof window === 'undefined' ? callbackPath : `${window.location.origin}${callbackPath}`;
}

const formSchema = z.object({
  name: z.string().trim().min(1, '请输入机器人渠道名称').max(120),
  agentId: z.string().min(1, '请选择绑定专家'),
  platform: imPlatformSchema,
  sessionMode: imSessionModeSchema,
  welcomeMessage: z.string().max(2000),
  enabled: z.boolean(),
  // Config fields
  appId: z.string().trim().max(200),
  corpId: z.string().trim().max(200),
  wecomAgentId: z.string().trim().max(200),
  botUserId: z.string().trim().max(200),
  // Secret fields (write-only)
  appSecret: z.string().trim().max(1024),
  encryptKey: z.string().trim().max(256),
  verificationToken: z.string().trim().max(256),
  corpSecret: z.string().trim().max(1024),
  token: z.string().trim().max(1024),
  encodingAesKey: z.string().trim().max(1024),
  signingSecret: z.string().trim().max(1024),
  botToken: z.string().trim().max(1024),
});

type FormValues = z.infer<typeof formSchema>;

function SecretField(p: {
  control: Control<FormValues>;
  name: keyof Pick<
    FormValues,
    | 'appSecret'
    | 'encryptKey'
    | 'verificationToken'
    | 'corpSecret'
    | 'token'
    | 'encodingAesKey'
    | 'signingSecret'
    | 'botToken'
  >;
  label: string;
  placeholder: string;
  description?: string;
  required?: boolean;
  disabled?: boolean;
}) {
  const id = `im-secret-${p.name}`;
  return (
    <Controller
      control={p.control}
      name={p.name}
      render={({ field, fieldState }) => (
        <F.Field data-disabled={p.disabled} data-invalid={Boolean(fieldState.error)}>
          <F.FieldLabel htmlFor={id}>
            {p.label}
            {p.required && <span className="ml-0.5 text-danger">*</span>}
          </F.FieldLabel>
          <PasswordInput
            name={field.name}
            value={field.value}
            onValueChange={field.onChange}
            autoComplete="off"
            disabled={Boolean(p.disabled)}
          >
            <PasswordInputControl
              id={id}
              ref={field.ref}
              onBlur={field.onBlur}
              placeholder={p.placeholder}
              aria-invalid={Boolean(fieldState.error)}
            />
            <PasswordInputToggle />
          </PasswordInput>
          {p.description && <F.FieldDescription>{p.description}</F.FieldDescription>}
          <F.FieldError>{fieldState.error?.message}</F.FieldError>
        </F.Field>
      )}
    />
  );
}

function buildPayload(v: FormValues): { config: ImChannelConfig; secrets?: ImChannelSecretsInput } {
  const config: ImChannelConfig = {};
  const secrets: ImChannelSecretsInput = {};
  const putCfg = <K extends keyof ImChannelConfig>(k: K, val: string) => {
    if (val) config[k] = val as ImChannelConfig[K];
  };
  const putSec = <K extends keyof ImChannelSecretsInput>(k: K, val: string) => {
    if (val) secrets[k] = val;
  };

  if (v.platform === 'feishu') {
    putCfg('appId', v.appId);
    putSec('appSecret', v.appSecret);
    putSec('encryptKey', v.encryptKey);
    putSec('verificationToken', v.verificationToken);
  } else if (v.platform === 'wecom') {
    putCfg('corpId', v.corpId);
    putCfg('agentId', v.wecomAgentId);
    putSec('corpSecret', v.corpSecret);
    putSec('token', v.token);
    putSec('encodingAesKey', v.encodingAesKey);
  } else if (v.platform === 'dingtalk') {
    putCfg('appId', v.appId);
    putSec('appSecret', v.appSecret);
  } else {
    putCfg('botUserId', v.botUserId);
    putSec('signingSecret', v.signingSecret);
    putSec('botToken', v.botToken);
  }

  return Object.keys(secrets).length > 0 ? { config, secrets } : { config };
}

export function ImChannelDialog(p: {
  editing?: ImChannel | null;
  defaultAgentId?: string | undefined;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const agents = q.useAgents();
  const editing = p.editing ?? null;
  const isEdit = editing !== null;

  const create = useMutation({
    mutationFn: (body: Parameters<typeof rpc.integrations.imChannels.create>[0]['body']) =>
      rpc.integrations.imChannels.create({ body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: IM_CHANNELS_KEY }),
  });

  const update = useMutation({
    mutationFn: (v: { id: string; body: Parameters<typeof rpc.integrations.imChannels.update>[0]['body'] }) =>
      rpc.integrations.imChannels.update({ params: { id: v.id }, body: v.body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: IM_CHANNELS_KEY }),
  });

  const agentOpts = (agents.data ?? []).filter((a) => !a.isDefault).map((a) => ({ value: a.id, label: a.name }));
  const secretHint = editing?.hasSecrets ? '已配置，留空保持不变' : '请输入凭证';

  return (
    <FormDialog
      title={isEdit ? `编辑 IM 机器人 · ${editing.name}` : '新建外部 IM 机器人'}
      description="将已发布专家接入飞书、企业微信、钉钉或 Slack，自动生成专属 Webhook 回调地址。"
      draft="当前填写的 IM 机器人配置会丢失。"
      submitLabel={isEdit ? '保存修改' : '创建 IM 渠道'}
      pendingLabel="保存中…"
      onClose={p.onClose}
      schema={formSchema}
      defaultValues={{
        name: editing?.name ?? '',
        agentId: editing?.agentId ?? p.defaultAgentId ?? agentOpts[0]?.value ?? '',
        platform: editing?.platform ?? 'feishu',
        sessionMode: editing?.sessionMode ?? 'user',
        welcomeMessage: editing?.welcomeMessage ?? '',
        enabled: editing?.enabled ?? true,
        appId: editing?.config.appId ?? '',
        corpId: editing?.config.corpId ?? '',
        wecomAgentId: editing?.config.agentId ?? '',
        botUserId: editing?.config.botUserId ?? '',
        appSecret: '',
        encryptKey: '',
        verificationToken: '',
        corpSecret: '',
        token: '',
        encodingAesKey: '',
        signingSecret: '',
        botToken: '',
      }}
      onSubmit={async (v) => {
        const welcome = v.welcomeMessage.trim() || null;
        const { config, secrets } = buildPayload(v);
        if (isEdit) {
          await update.mutateAsync({
            id: editing.id,
            body: {
              name: v.name,
              sessionMode: v.sessionMode,
              welcomeMessage: welcome,
              enabled: v.enabled,
              config,
              ...(secrets ? { secrets } : {}),
            },
          });
          toastSuccess('IM 机器人渠道已更新');
        } else {
          await create.mutateAsync({
            agentId: v.agentId,
            name: v.name,
            platform: v.platform,
            sessionMode: v.sessionMode,
            welcomeMessage: welcome,
            enabled: v.enabled,
            config,
            ...(secrets ? { secrets } : {}),
          });
          toastSuccess('IM 机器人渠道已创建');
        }
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField
            control={form.control}
            name="name"
            label="渠道名称"
            placeholder="例如：研发部飞书答疑助手"
            required
            disabled={pending}
          />
          <div className="grid grid-cols-2 gap-3">
            <SelectField
              control={form.control}
              name="platform"
              label="IM 平台"
              required
              options={PLATFORM_OPTS}
              description={isEdit ? '创建后不可变更平台。' : undefined}
              disabled={pending || isEdit}
            />
            <SelectField
              control={form.control}
              name="sessionMode"
              label="会话隔离模式"
              required
              options={SESSION_MODE_OPTS}
              disabled={pending}
            />
          </div>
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
            placeholder={agents.isPending ? '加载中…' : '选择要接入的专家'}
            description={isEdit ? '创建后不可变更绑定专家。' : '外部消息将由该专家的最新已发布版本回复。'}
            disabled={pending || isEdit || agents.isPending || agentOpts.length === 0}
          />
          {agents.isError && <F.FieldError>{errorMessage(agents.error)}</F.FieldError>}

          <Watch
            control={form.control}
            name="platform"
            render={(platform) => (
              <div className="flex flex-col gap-3 rounded-card border border-line bg-sunken p-3.5">
                <p className="text-xs leading-relaxed text-muted-foreground">{IM_PLATFORM_GUIDE[platform]}</p>

                {platform === 'feishu' && (
                  <>
                    <FormField
                      control={form.control}
                      name="appId"
                      label="App ID"
                      placeholder="cli_xxxxxxxxxxxxxxxx"
                      disabled={pending}
                    />
                    <SecretField
                      control={form.control}
                      name="appSecret"
                      label="App Secret"
                      placeholder={secretHint}
                      disabled={pending}
                    />
                    <SecretField
                      control={form.control}
                      name="encryptKey"
                      label="Encrypt Key（可选）"
                      placeholder={editing?.hasSecrets ? '已配置，留空保持不变' : '开启事件加密时填写'}
                      disabled={pending}
                    />
                    <SecretField
                      control={form.control}
                      name="verificationToken"
                      label="Verification Token（可选）"
                      placeholder={editing?.hasSecrets ? '已配置，留空保持不变' : '用于校验回调来源'}
                      disabled={pending}
                    />
                  </>
                )}

                {platform === 'wecom' && (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <FormField
                        control={form.control}
                        name="corpId"
                        label="企业 CorpID"
                        placeholder="wwxxxxxxxxxxxxxxxx"
                        disabled={pending}
                      />
                      <FormField
                        control={form.control}
                        name="wecomAgentId"
                        label="应用 AgentID"
                        placeholder="1000002"
                        disabled={pending}
                      />
                    </div>
                    <SecretField
                      control={form.control}
                      name="corpSecret"
                      label="应用 Secret（corpSecret）"
                      placeholder={secretHint}
                      disabled={pending}
                    />
                    <SecretField
                      control={form.control}
                      name="token"
                      label="接收消息 Token"
                      placeholder={secretHint}
                      disabled={pending}
                    />
                    <SecretField
                      control={form.control}
                      name="encodingAesKey"
                      label="EncodingAESKey"
                      placeholder={secretHint}
                      disabled={pending}
                    />
                  </>
                )}

                {platform === 'dingtalk' && (
                  <>
                    <FormField
                      control={form.control}
                      name="appId"
                      label="AppKey / Client ID（可选）"
                      placeholder="dingxxxxxxxxxxxxxxxx"
                      disabled={pending}
                    />
                    <SecretField
                      control={form.control}
                      name="appSecret"
                      label="AppSecret"
                      placeholder={secretHint}
                      description="用于校验钉钉机器人回调签名。"
                      disabled={pending}
                    />
                  </>
                )}

                {platform === 'slack' && (
                  <>
                    <SecretField
                      control={form.control}
                      name="signingSecret"
                      label="Signing Secret"
                      placeholder={secretHint}
                      description="用于校验 Slack X-Slack-Signature 请求签名。"
                      disabled={pending}
                    />
                    <SecretField
                      control={form.control}
                      name="botToken"
                      label="Bot User OAuth Token"
                      placeholder={editing?.hasSecrets ? '已配置，留空保持不变' : 'xoxb-...'}
                      disabled={pending}
                    />
                    <FormField
                      control={form.control}
                      name="botUserId"
                      label="Bot User ID（可选）"
                      placeholder="U01XXXXXXXX"
                      disabled={pending}
                    />
                  </>
                )}
              </div>
            )}
          />

          <TextareaField
            control={form.control}
            name="welcomeMessage"
            label="欢迎语（可选）"
            placeholder="你好！请直接发消息向我提问。"
            rows={2}
            disabled={pending}
          />
          <SwitchField control={form.control} name="enabled" label="启用此 IM 机器人渠道" disabled={pending} />
        </>
      )}
    </FormDialog>
  );
}
