import type { ApiToken } from '@agentport/shared';
import * as I from 'lucide-react';
import { useMemo, useState } from 'react';

import * as CC from '../../components/crud-collection.js';
import * as S from '../../components/integrations/shared.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { copyTextToClipboard } from '../../lib/chat-steering.js';
import { buildCliLoginCommand } from '../../lib/cli-commands.js';
import { formatDateTime } from '../../lib/format.js';
import * as q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import {
  dtCell,
  IntegrationTab,
  monoList,
  type SharedTabProps,
  span,
  tokenBadge,
  type TokenStatus,
} from './tab-shell.js';

const TOKEN_STATUS_OPTS = CC.toOpts({ active: '有效', revoked: '已撤销' }, '全部状态');

export function TokensTab(p: SharedTabProps & { status: TokenStatus; onRotate: (t: ApiToken) => void }) {
  const tokens = q.useApiTokens();
  const agents = q.useAgents();
  const kbs = q.useKnowledgeBases();
  const revoke = q.useRevokeApiToken();
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const allRows = useMemo(() => tokens.data ?? [], [tokens.data]);
  const agentNameById = useMemo(() => new Map((agents.data ?? []).map((a) => [a.id, a.name])), [agents.data]);
  const kbNameById = useMemo(() => new Map((kbs.data ?? []).map((kb) => [kb.id, kb.name])), [kbs.data]);
  const term = p.query.trim().toLowerCase();

  const now = tokens.dataUpdatedAt;
  const rows = useMemo(
    () =>
      allRows.filter((t) => {
        const active = !t.revokedAt && !(t.expiresAt && now > 0 && Date.parse(t.expiresAt) <= now);
        if ((p.status === 'active' && !active) || (p.status === 'revoked' && !t.revokedAt)) return false;
        return (
          !term ||
          [t.name, t.tokenPrefix, t.id].some((v) => v.toLowerCase().includes(term)) ||
          t.scopes.some((sc) => sc.toLowerCase().includes(term) || S.SCOPE_LABEL[sc].toLowerCase().includes(term))
        );
      }),
    [allRows, now, p.status, term],
  );
  const scopesText = (t: ApiToken) => t.scopes.map((sc) => S.SCOPE_LABEL[sc]).join('、');
  const cliLoginCmd = buildCliLoginCommand();
  const copyCliLogin = async () => {
    const ok = await copyTextToClipboard(cliLoginCmd);
    if (ok) toastSuccess('已复制 CLI 登录命令');
    else toastError(new Error('无法复制，请选择内容后手动复制。'));
  };

  return (
    <IntegrationTab
      {...p}
      headerActions={
        <>
          <Button variant="outline" onClick={() => void copyCliLogin()}>
            <I.Terminal data-icon="inline-start" aria-hidden="true" /> 复制 CLI 命令
          </Button>
          {p.headerActions}
        </>
      }
      queryRes={tokens}
      allRows={allRows}
      rows={rows}
      badge={tokenBadge}
      meta={[
        'API 令牌',
        'pace.integrations.tokens-columns',
        '搜索名称、前缀或权限…',
        '个令牌',
        '新建开放 API 令牌',
        '通过 Authorization: Bearer 从外部系统安全调用 PACE。',
        '新建令牌',
        '没有符合条件的 API 令牌',
        '更多令牌没有加载出来',
      ]}
      filterSpecs={[['tokenStatus', p.status, '按令牌状态筛选', '状态', TOKEN_STATUS_OPTS, 'w-32']]}
      canAct={(t) => !t.revokedAt}
      cols={[
        ['name', '名称', (t) => S.trunc(t.name, 'font-medium text-fg'), '160/1.2', 'L', 'name'],
        [
          'prefix',
          '前缀',
          (t) => S.trunc(`${t.tokenPrefix}…`, 'font-mono text-xs text-muted-foreground'),
          '124',
          '',
          'tokenPrefix',
        ],
        ['scopes', '权限范围', (t) => S.trunc(scopesText(t)), '160/1.1', '', scopesText],
        [
          'concurrency',
          '并发上限',
          (t) => S.trunc(t.maxConcurrentRuns === null ? '不限' : `${t.maxConcurrentRuns} 并发`, 'text-xs tabular-nums'),
          '96',
          'H',
          (t) => t.maxConcurrentRuns ?? 0,
        ],
        [
          'expiresAt',
          '过期时间',
          (t) => S.trunc(S.fmtExpiry(t.expiresAt), 'text-xs tabular-nums text-muted-foreground'),
          '132',
          '',
          'expiresAt',
        ],
        ['lastUsedAt', '最近使用', (t) => dtCell(t.lastUsedAt), '132', '', 'lastUsedAt'],
        ['status', '状态', tokenBadge, '92', '', (t) => S.tokenState(t).rank],
      ]}
      inspector={{
        title: (t) => t.name,
        eyebrow: (t) => (
          <>
            {tokenBadge(t)}
            {S.isGraceActive(t.previousTokenExpiresAt) && <StatusBadge tone="warn">轮换宽限中</StatusBadge>}
          </>
        ),
        description: (t) => `创建于 ${formatDateTime(t.createdAt)}`,
        footer: (t) =>
          p.canManage && !t.revokedAt ? (
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => p.onRotate(t)}>
                <I.KeyRound data-icon="inline-start" aria-hidden="true" /> 轮换令牌
              </Button>
              <Button variant="destructive" size="sm" onClick={() => setRevoking(t)}>
                撤销令牌
              </Button>
            </div>
          ) : undefined,
        sections: (t) => [
          {
            title: '基本信息',
            rows: S.rowsOf([
              ['令牌 ID', S.copyInline(t.id, '复制令牌 ID'), true],
              ['前缀', `${t.tokenPrefix}…`, true],
              ['请求头', 'Authorization: Bearer <token>', true],
              ['CLI 登录命令', S.copyInline(cliLoginCmd, '复制 CLI 登录命令'), true],
              ['并发运行上限', t.maxConcurrentRuns === null ? '不限' : `${t.maxConcurrentRuns} 个并发`],
              S.isGraceActive(t.previousTokenExpiresAt) && [
                '轮换宽限期',
                span('text-warning', `旧令牌有效至 ${formatDateTime(t.previousTokenExpiresAt)}`),
              ],
              ['过期时间', S.fmtExpiry(t.expiresAt)],
              ['最近使用', formatDateTime(t.lastUsedAt)],
              ['创建时间', formatDateTime(t.createdAt)],
              t.revokedAt && ['撤销时间', span('text-danger', formatDateTime(t.revokedAt))],
            ]),
          },
          {
            title: '受限专家范围',
            content:
              t.allowedAgentIds === null ? (
                <p className="text-xs text-muted-foreground">全部有权专家（未限定特定专家）。</p>
              ) : !t.allowedAgentIds.length ? (
                <p className="text-xs text-muted-foreground">无授权专家（空列表，不可调用任何专家）。</p>
              ) : (
                monoList(t.allowedAgentIds.map((id) => [agentNameById.get(id) ?? id, id]))
              ),
          },
          {
            title: '受限知识库范围',
            content:
              t.allowedKnowledgeBaseIds === null ? (
                <p className="text-xs text-muted-foreground">全部有权知识库（未限定特定知识库）。</p>
              ) : !t.allowedKnowledgeBaseIds.length ? (
                <p className="text-xs text-muted-foreground">无授权知识库（空列表，不可访问任何知识库）。</p>
              ) : (
                monoList(t.allowedKnowledgeBaseIds.map((id) => [kbNameById.get(id) ?? id, id]))
              ),
          },
          { title: '权限范围', content: monoList(t.scopes.map((sc) => [S.SCOPE_LABEL[sc], sc])) },
          {
            title: '密钥策略',
            content: (
              <p className="text-xs leading-relaxed text-muted-foreground">
                完整令牌仅在创建或轮换完成时展示一次，系统不保存明文。常规换钥可使用「轮换令牌」配置宽限期平滑切换；若怀疑泄漏请立即撤销。
              </p>
            ),
          },
        ],
      }}
      confirm={
        revoking && {
          open: true,
          title: '撤销令牌',
          description: `撤销后「${revoking.name}」立即失效，外部系统将无法继续调用。`,
          confirmLabel: '撤销令牌',
          onClose: () => setRevoking(null),
          onConfirm: async () => {
            await revoke.mutateAsync(revoking.id);
            toastSuccess('令牌已撤销');
          },
        }
      }
      menuItems={(t) =>
        p.canManage && !t.revokedAt
          ? [
              { label: '轮换令牌', icon: I.KeyRound, onSelect: () => p.onRotate(t) },
              {
                label: '撤销令牌',
                icon: I.ShieldOff,
                danger: true,
                separatorBefore: true,
                onSelect: () => setRevoking(t),
              },
            ]
          : []
      }
    />
  );
}
