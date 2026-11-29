import type { RuntimeEnvironment, Server } from '@agentport/shared';
import { useState } from 'react';
import { FormDialog, FormField, SelectInput } from '../../components/form-fields.js';
import { ErrorState } from '../../components/states.js';
import { FieldDescription } from '../../components/ui/field.js';
import { runtimeEnvironmentOptions } from '../../lib/format.js';
import type { LastTest } from './shared.js';

export function TestEnvironmentDialog({
  server,
  lastTest,
  environments,
  environmentsLoading,
  environmentsError,
  onRetryEnvironments,
  getReturnFocus,
  onClose,
  onConfirm,
}: {
  server: Server;
  lastTest: LastTest | null;
  environments: RuntimeEnvironment[];
  environmentsLoading: boolean;
  environmentsError: unknown;
  onRetryEnvironments: () => void;
  getReturnFocus: () => HTMLElement | null;
  onClose: () => void;
  onConfirm: (environmentId: string) => void;
}) {
  const options = runtimeEnvironmentOptions(environments);
  const lastEnvironment = lastTest
    ? (lastTest.result.runtimeEnvironment ?? null)
    : (server.lastTestRuntimeEnvironment ?? null);
  const lastEnvironmentId = lastEnvironment?.environmentId ?? null;
  const lastEnvironmentMissing =
    lastEnvironmentId !== null &&
    !environments.some((environment) => environment.id === lastEnvironmentId);
  const initialEnvironmentId =
    lastEnvironmentId !== null &&
    environments.some(
      (environment) => environment.id === lastEnvironmentId && !environment.isDefault,
    )
      ? lastEnvironmentId
      : 'default';
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<string | null>(null);
  const environmentId = selectedEnvironmentId ?? initialEnvironmentId;
  const environmentsAvailable = !environmentsLoading && environmentsError === null;

  return (
    <FormDialog
      open
      onClose={onClose}
      title={`测试 ${server.name}`}
      size="sm"
      finalFocus={getReturnFocus}
      onSubmit={() => onConfirm(environmentId)}
      submitLabel="开始测试"
      submitDisabled={!environmentsAvailable}
    >
      <FormField
        label="运行环境"
        htmlFor="server-test-environment"
        description={
          lastEnvironmentMissing
            ? '上次使用的环境已不在当前列表中，已预选默认环境；确认后按所选环境测试。'
            : undefined
        }
        descriptionId="server-test-environment-hint"
      >
        {environmentsLoading ? (
          <FieldDescription role="status">正在加载运行环境…</FieldDescription>
        ) : environmentsError !== null ? (
          <ErrorState
            title="运行环境列表没有加载出来"
            error={environmentsError}
            onRetry={onRetryEnvironments}
          />
        ) : (
          <SelectInput
            id="server-test-environment"
            value={environmentId}
            onValueChange={setSelectedEnvironmentId}
            options={options}
            aria-describedby={lastEnvironmentMissing ? 'server-test-environment-hint' : undefined}
          />
        )}
      </FormField>
    </FormDialog>
  );
}
