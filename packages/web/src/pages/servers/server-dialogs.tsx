import type { ConnectorCatalogItem, Server } from '@agentport/shared';
import { useRef, useState } from 'react';
import { errorMessage } from '../../lib/orpc.js';
import { useDrainPages, useRuntimeEnvironments, useTestServer } from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';
import { ConnectionDialog } from './connection-dialog.js';
import { ConnectorCatalogDialog } from './connector-catalog-dialog.js';
import { DeleteServerDialog } from './delete-server-dialog.js';
import { ServerFormDialog } from './server-form-dialog.js';
import type { LastTest } from './shared.js';
import { TestEnvironmentDialog } from './test-environment-dialog.js';
import { ToolCatalogDialog } from './tool-catalog-dialog.js';
import { ToolEditorDialog } from './tool-editor-dialog.js';

export type ServerModal =
  | { kind: 'catalog' }
  | { kind: 'form'; server: Server | null; initial: ConnectorCatalogItem | null }
  | { kind: 'tools-catalog'; server: Server }
  | { kind: 'tools-editor'; server: Server }
  | { kind: 'test-env'; server: Server }
  | { kind: 'connection'; server: Server }
  | { kind: 'delete'; server: Server }
  | null;

export function useServerController(fallbackFocus: () => HTMLElement | null) {
  const [modal, setModal] = useState<ServerModal>(null);
  const [tested, setTested] = useState<Map<string, LastTest>>(() => new Map());
  const triggerRef = useRef<HTMLElement | null>(null);
  const test = useTestServer();
  const environments = useRuntimeEnvironments();
  useDrainPages(environments);

  const focusTrigger = (): HTMLElement | null =>
    triggerRef.current?.isConnected ? triggerRef.current : fallbackFocus();

  const openModal = (next: ServerModal, trigger?: HTMLElement | null): void => {
    if (trigger !== undefined) triggerRef.current = trigger;
    setModal(next);
  };

  const clearTested = (id: string): void => {
    setTested((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  };

  const runTest = (server: Server, environmentId: string | null = null): void => {
    if (test.isPending) return;
    test.mutate(
      { id: server.id, runtimeEnvironmentId: server.kind === 'stdio' ? environmentId : null },
      {
        onSuccess: (result) => {
          setTested((prev) =>
            new Map(prev).set(server.id, { at: new Date().toISOString(), result }),
          );
          if (!result.ok) {
            toastError(
              new Error(
                `没有连上 ${server.name}：${result.error ?? '服务没有返回原因，请检查地址与网络后重试'}`,
              ),
            );
          }
        },
        onError: (error) => {
          setTested((prev) =>
            new Map(prev).set(server.id, {
              at: new Date().toISOString(),
              result: { ok: false, tools: [], error: errorMessage(error), durationMs: 0 },
            }),
          );
          toastError(error);
        },
      },
    );
  };

  const startTest = (server: Server, trigger: HTMLElement): void => {
    triggerRef.current = trigger;
    if (server.kind === 'stdio') setModal({ kind: 'test-env', server });
    else runTest(server);
  };

  return {
    modal,
    setModal,
    openModal,
    focusTrigger,
    tested,
    testingId: test.isPending ? (test.variables?.id ?? null) : null,
    testPending: test.isPending,
    startTest,
    runTest,
    clearTested,
    environments,
  };
}

export function ServerDialogs({
  ctrl,
  canUpdate,
  canTest,
}: {
  ctrl: ReturnType<typeof useServerController>;
  canUpdate: boolean;
  canTest: boolean;
}) {
  const { modal, setModal, focusTrigger, tested, testPending, testingId, environments } = ctrl;
  const close = (): void => setModal(null);

  if (!modal) return null;

  switch (modal.kind) {
    case 'catalog':
      return (
        <ConnectorCatalogDialog
          getReturnFocus={focusTrigger}
          onClose={close}
          onPick={(item) => setModal({ kind: 'form', server: null, initial: item })}
        />
      );
    case 'form':
      return (
        <ServerFormDialog
          key={modal.server?.id ?? (modal.initial ? `catalog-${modal.initial.slug}` : 'new')}
          getReturnFocus={focusTrigger}
          server={modal.server}
          initial={modal.initial}
          readOnly={modal.server !== null && !canUpdate}
          onClose={close}
          onSaved={(saved, created) => {
            ctrl.clearTested(saved.id);
            setModal(
              created && saved.kind === 'generated'
                ? { kind: 'tools-editor', server: saved }
                : null,
            );
          }}
        />
      );
    case 'tools-catalog':
      return (
        <ToolCatalogDialog
          server={modal.server}
          lastTest={tested.get(modal.server.id) ?? null}
          pending={testPending}
          testing={testPending && testingId === modal.server.id}
          canTest={canTest}
          onRetest={(trigger) => ctrl.startTest(modal.server, trigger)}
          getReturnFocus={focusTrigger}
          onClose={close}
        />
      );
    case 'tools-editor':
      return (
        <ToolEditorDialog
          server={modal.server}
          getReturnFocus={focusTrigger}
          onClose={() => {
            ctrl.clearTested(modal.server.id);
            close();
          }}
        />
      );
    case 'test-env':
      return (
        <TestEnvironmentDialog
          server={modal.server}
          lastTest={tested.get(modal.server.id) ?? null}
          environments={environments.data ?? []}
          environmentsLoading={environments.isFetching && environments.data === undefined}
          environmentsError={environments.isError ? environments.error : null}
          onRetryEnvironments={() => void environments.refetch()}
          getReturnFocus={focusTrigger}
          onClose={close}
          onConfirm={(environmentId) => {
            close();
            ctrl.runTest(modal.server, environmentId === 'default' ? null : environmentId);
          }}
        />
      );
    case 'connection':
      return (
        <ConnectionDialog server={modal.server} getReturnFocus={focusTrigger} onClose={close} />
      );
    case 'delete':
      return (
        <DeleteServerDialog server={modal.server} getReturnFocus={focusTrigger} onClose={close} />
      );
  }
}
