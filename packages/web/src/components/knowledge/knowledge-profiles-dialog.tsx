import {
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  knowledgeEmbeddingProtocolSchema,
} from '@agentport/shared';
import { Cpu } from 'lucide-react';
import { useState } from 'react';
import { errorMessage, type KnowledgeModelProfile } from '../../lib/api.js';
import {
  useDeleteKnowledgeModelProfile,
  useKnowledgeModelProfiles,
  useTestKnowledgeModelProfile,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { FormDialog } from '../form-fields.js';
import { ListStateBoundary } from '../list-scaffold.js';
import { Button } from '../ui/button.js';
import { ProfileForm } from './profile-form.js';

const FAILURE_TEXT: Record<string, string> = {
  auth: '凭证被端点拒绝，请检查 API Key',
  rate_limit: '端点限流，请稍后重试',
  timeout: '端点超时，请检查地址与网络',
  unavailable: '连不上端点，请检查地址与网络',
  bad_response: '端点响应不符合 embedding/rerank/ASR 格式',
};

const KIND_LABEL: Record<KnowledgeModelProfile['kind'], string> = {
  embedding: 'Embedding',
  rerank: '重排',
  asr: 'ASR 转录',
};

export function KnowledgeProfilesDialog({
  onClose,
  finalFocus,
}: {
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const profiles = useKnowledgeModelProfiles();
  const deleteProfile = useDeleteKnowledgeModelProfile();
  const testProfile = useTestKnowledgeModelProfile();
  const [editing, setEditing] = useState<KnowledgeModelProfile | 'new' | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeModelProfile | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});
  const [formDirty, setFormDirty] = useState(false);
  const [formPending, setFormPending] = useState(false);
  const [confirmSwitch, setConfirmSwitch] = useState<(() => void) | null>(null);

  const requestEditing = (next: KnowledgeModelProfile | 'new' | null) => {
    if (formPending) return;
    const apply = () => {
      setFormDirty(false);
      setEditing(next);
    };
    if (formDirty) setConfirmSwitch(() => apply);
    else apply();
  };

  const test = async (profile: KnowledgeModelProfile) => {
    setResults((prev) => ({ ...prev, [profile.id]: '测试中…' }));
    try {
      const result = await testProfile.mutateAsync(profile.id);
      setResults((prev) => ({
        ...prev,
        [profile.id]: result.ok
          ? '连接正常'
          : (FAILURE_TEXT[result.kind ?? ''] ?? '端点返回异常，请检查配置'),
      }));
    } catch (error) {
      setResults((prev) => ({ ...prev, [profile.id]: errorMessage(error) }));
    }
  };

  const items = profiles.data ?? [];

  return (
    <>
      <FormDialog
        onClose={onClose}
        title="模型配置"
        description="知识库的 embedding、重排与音频转录 profile；凭证只写不回显。"
        size="md"
        finalFocus={finalFocus}
        isDirty={formDirty}
        isSubmitting={formPending}
        footer={null}
        confirmDiscard={{ draft: '模型 profile 草稿会丢失。' }}
      >
        {editing === null ? (
          <div className="flex justify-end">
            <Button size="sm" disabled={formPending} onClick={() => requestEditing('new')}>
              新增 profile
            </Button>
          </div>
        ) : (
          <ProfileForm
            key={editing === 'new' ? 'new' : editing.id}
            profile={editing === 'new' ? null : editing}
            onCancel={() => requestEditing(null)}
            onSaved={() => {
              setFormPending(false);
              setFormDirty(false);
              setEditing(null);
            }}
            onDirtyChange={setFormDirty}
            onPendingChange={setFormPending}
          />
        )}
        <ListStateBoundary
          isLoading={profiles.isPending}
          error={profiles.isError ? profiles.error : undefined}
          errorTitle="模型 profile 没有加载出来"
          onRetry={() => void profiles.refetch()}
          loadingRows={2}
          isEmpty={profiles.isSuccess && items.length === 0}
          empty={{
            scale: 'inline',
            icon: <Cpu aria-hidden="true" />,
            title: '还没有模型 Profile',
            description: '新增 Embedding、重排或 ASR Profile 后可供知识库使用。',
          }}
        >
          <ul className="flex flex-col gap-2">
            {items.map((profile) => (
              <li
                key={profile.id}
                className="flex flex-col gap-2 rounded-item border border-line p-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">
                      {profile.name}
                      <span className="ml-2 text-xs text-muted-foreground">
                        {KIND_LABEL[profile.kind]}
                      </span>
                    </p>
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {profile.model} · {profile.endpointUrl}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {profile.kind === 'embedding'
                        ? `维度固定 ${KNOWLEDGE_EMBEDDING_DIMENSIONS} · ${profile.embeddingProtocol === knowledgeEmbeddingProtocolSchema.enum.cohere_v2 ? 'Cohere v2' : 'OpenAI'}`
                        : profile.kind === 'rerank'
                          ? '无维度'
                          : 'OpenAI 转录（段级时间） · 请通过上传音频验证'}{' '}
                      · {profile.hasSecret ? '已保存密钥' : '无密钥'}
                      {profile.kind === 'embedding' && profile.imageInputEnabled
                        ? ' · 支持图片输入'
                        : ''}
                      {profile.enabled ? '' : ' · 已停用'}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    {profile.kind === 'asr' ? null : (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void test(profile)}
                        disabled={results[profile.id] === '测试中…'}
                      >
                        测试
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={formPending}
                      onClick={() => requestEditing(profile)}
                    >
                      编辑
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={formPending}
                      onClick={() => setDeleting(profile)}
                    >
                      删除
                    </Button>
                  </div>
                </div>
                {results[profile.id] ? (
                  <p className="text-xs text-muted-foreground">{results[profile.id]}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </ListStateBoundary>
        <ConfirmDialog
          open={confirmSwitch !== null}
          title="放弃未保存的更改？"
          description="切换编辑对象会丢弃当前 profile 草稿。"
          confirmLabel="放弃并切换"
          confirmDisabled={formPending}
          onClose={() => setConfirmSwitch(null)}
          onConfirm={async () => {
            const apply = confirmSwitch;
            setConfirmSwitch(null);
            apply?.();
          }}
        />
      </FormDialog>
      {deleting ? (
        <ConfirmDialog
          open
          title="删除模型 profile"
          description={`将删除「${deleting.name}」。仍被知识库使用时无法删除，需先在知识库设置里切换。`}
          confirmLabel="确认删除"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await deleteProfile.mutateAsync(deleting.id);
            toastSuccess('模型 profile 已删除');
          }}
        />
      ) : null}
    </>
  );
}
