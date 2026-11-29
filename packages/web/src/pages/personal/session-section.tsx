import type { PersonalSession } from '@agentport/shared';
import { ChevronRight, KeyRound } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import { PageSection } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '../../components/ui/card.js';
import { FieldError } from '../../components/ui/field.js';
import type { ListView } from '../../components/view-toggle.js';
import { ApiError, errorMessage } from '../../lib/api.js';
import { formatDateTime } from '../../lib/format.js';
import { type usePersonalSessions, useRevokePersonalSession } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';

const isFreshnessError = (error: unknown) => error instanceof ApiError && error.status === 403;

const byActivity = (a: PersonalSession, b: PersonalSession) =>
  a.current !== b.current
    ? a.current
      ? -1
      : 1
    : Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

const sessionDetails = (s: PersonalSession) => [
  { label: '用户代理', value: s.userAgent || '未记录用户代理' },
  { label: '登录', value: formatDateTime(s.createdAt) },
  { label: '到期', value: formatDateTime(s.expiresAt) },
];

export function SessionSection({
  sessions,
  view,
  onRelogin,
  divided,
}: {
  sessions: ReturnType<typeof usePersonalSessions>;
  view: ListView;
  onRelogin: () => Promise<void>;
  divided: boolean;
}) {
  const revoke = useRevokePersonalSession();
  const [target, setTarget] = useState<PersonalSession | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const freshness = isFreshnessError(sessions.error) || isFreshnessError(revoke.error);

  const openRevoke = (session: PersonalSession) => {
    setModalError(null);
    setTarget(session);
  };

  let body: ReactNode;
  if (sessions.isPending) {
    body = <LoadingState rows={3} layout={view === 'cards' ? 'cards' : 'rows'} />;
  } else if (freshness) {
    body = (
      <EmptyState
        variant="permission"
        scale="section"
        icon={<KeyRound className="size-5" aria-hidden="true" />}
        title="需要重新验证身份"
        description="当前登录状态已超过安全操作时限，重新登录后即可管理全部会话。"
        action={<Button onClick={() => void onRelogin()}>重新登录</Button>}
      />
    );
  } else if (sessions.isError || sessions.data === undefined) {
    body = <ErrorState error={sessions.error} onRetry={() => void sessions.refetch()} />;
  } else {
    const ordered = [...sessions.data.items].sort(byActivity);
    const groups = [
      { title: '当前会话', items: ordered.filter((s) => s.current) },
      { title: '其他会话', items: ordered.filter((s) => !s.current) },
    ].filter((g) => g.items.length > 0);

    body = (
      <div className="flex min-w-0 flex-col gap-6">
        {groups.map((group) => (
          <PageSection key={group.title} title={group.title} divided={false} className="gap-3">
            {view === 'cards' ? (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2">
                {group.items.map((session) => (
                  <li key={session.id} className="min-w-0">
                    <Card size="sm" className="h-full">
                      <Collapsible className="flex min-h-0 flex-1 flex-col gap-(--card-spacing)">
                        <CardHeader>
                          <CardTitle className="flex min-w-0 items-center gap-2">
                            <span className="shrink-0 text-xs font-normal text-muted-foreground">
                              最近活动
                            </span>
                            <span className="min-w-0 truncate" title={session.updatedAt}>
                              {formatDateTime(session.updatedAt)}
                            </span>
                            {session.current ? (
                              <StatusBadge tone="brand">当前设备</StatusBadge>
                            ) : null}
                          </CardTitle>
                        </CardHeader>
                        <CardContent className="flex flex-1 flex-col gap-2">
                          <div className="flex items-baseline justify-between gap-3">
                            <span className="shrink-0 text-xs text-muted-foreground">IP</span>
                            <span className="min-w-0 break-all text-right font-mono text-sm text-fg">
                              {session.ipAddress || '未记录 IP'}
                            </span>
                          </div>
                          <CollapsibleTrigger
                            render={
                              <Button
                                variant="muted"
                                size="sm"
                                className="group -ml-2 self-start"
                              />
                            }
                          >
                            <ChevronRight
                              data-icon="inline-start"
                              className="transition-transform duration-150 ease-out-soft group-aria-expanded:rotate-90"
                              aria-hidden="true"
                            />
                            会话详情
                          </CollapsibleTrigger>
                          <CollapsibleContent animated>
                            <RecordRows rows={sessionDetails(session)} />
                          </CollapsibleContent>
                        </CardContent>
                        {session.current ? null : (
                          <CardFooter className="justify-end">
                            <Button
                              variant="destructive"
                              size="sm"
                              disabled={revoke.isPending}
                              aria-label={`撤销 ${formatDateTime(session.updatedAt)} 的会话`}
                              onClick={() => openRevoke(session)}
                            >
                              撤销
                            </Button>
                          </CardFooter>
                        )}
                      </Collapsible>
                    </Card>
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="divide-y border-y">
                {group.items.map((session) => (
                  <li key={session.id}>
                    <Collapsible>
                      <div className="flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 py-3">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                          <span className="text-base text-fg">
                            最近活动 {formatDateTime(session.updatedAt)}
                          </span>
                          <span className="text-sm text-muted-foreground">
                            {session.ipAddress || '未记录 IP'}
                          </span>
                          {session.current ? (
                            <StatusBadge tone="brand">当前设备</StatusBadge>
                          ) : null}
                        </div>
                        <CollapsibleTrigger
                          render={<Button variant="muted" size="sm" className="group shrink-0" />}
                        >
                          <ChevronRight
                            data-icon="inline-start"
                            className="transition-transform duration-150 ease-out-soft group-aria-expanded:rotate-90"
                            aria-hidden="true"
                          />
                          会话详情
                        </CollapsibleTrigger>
                        {session.current ? null : (
                          <Button
                            variant="destructive"
                            size="sm"
                            disabled={revoke.isPending}
                            aria-label={`撤销 ${formatDateTime(session.updatedAt)} 的会话`}
                            onClick={() => openRevoke(session)}
                          >
                            撤销
                          </Button>
                        )}
                      </div>
                      <CollapsibleContent animated>
                        <RecordRows className="pb-3" rows={sessionDetails(session)} />
                      </CollapsibleContent>
                    </Collapsible>
                  </li>
                ))}
              </ul>
            )}
          </PageSection>
        ))}
      </div>
    );
  }

  return (
    <PageSection divided={divided}>
      {body}

      <ConfirmDialog
        open={target !== null}
        onClose={() => {
          setTarget(null);
          setModalError(null);
        }}
        title="撤销这次登录会话？"
        description={
          target
            ? `撤销后，最近活动为 ${formatDateTime(target.updatedAt)}、IP ${target.ipAddress || '未记录'} 的登录会立即失效。`
            : ''
        }
        confirmLabel="撤销会话"
        confirmDisabled={revoke.isPending}
        onConfirm={async () => {
          if (!target) return;
          await revoke.mutateAsync(target.id);
          setTarget(null);
          setModalError(null);
          toastSuccess('会话已撤销');
        }}
        onError={(error) =>
          setModalError(
            isFreshnessError(error)
              ? '当前登录状态已过期，请重新登录后再撤销这次会话。'
              : errorMessage(error),
          )
        }
      >
        {modalError ? <FieldError>{modalError}</FieldError> : null}
        {freshness ? (
          <div>
            <Button variant="outline" size="sm" onClick={() => void onRelogin()}>
              重新登录
            </Button>
          </div>
        ) : null}
      </ConfirmDialog>
    </PageSection>
  );
}
