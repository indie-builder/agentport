import { useRef, useState } from 'react';
import {
  FormDialog,
  type FormDialogControls,
  FormField,
  SelectInput,
} from '../../components/form-fields.js';
import { FieldGroup } from '../../components/ui/field.js';

export function ImportAgentDialog({
  file,
  environments,
  environmentsError,
  finalFocus,
  onClose,
  onImport,
}: {
  file: File;
  environments: Array<{ id: string; name: string }>;
  environmentsError: boolean;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
  onImport: (runtimeEnvironmentId: string | undefined) => void;
}) {
  const [environmentId, setEnvironmentId] = useState('match');
  const submittedRef = useRef<string | undefined | null>(null);
  const controlsRef = useRef<FormDialogControls | null>(null);
  const options = [
    { value: 'match', label: '按包中名称匹配' },
    ...environments.map((environment) => ({ value: environment.id, label: environment.name })),
  ];

  return (
    <FormDialog
      size="sm"
      title="导入专家包"
      description={file.name}
      finalFocus={finalFocus}
      submitLabel="导入"
      onClose={() => {
        const picked = submittedRef.current;
        if (picked !== null) onImport(picked);
        else onClose();
      }}
      onSubmit={() => {
        submittedRef.current = environmentId === 'match' ? undefined : environmentId;
        controlsRef.current?.finish();
      }}
    >
      {(controls) => {
        controlsRef.current = controls;
        return (
          <FieldGroup>
            <FormField
              label="目标运行环境"
              htmlFor="agent-import-environment"
              error={
                environmentsError ? '运行环境列表没有加载出来，只能按包中名称匹配。' : undefined
              }
            >
              <SelectInput
                id="agent-import-environment"
                value={environmentId}
                options={options}
                onValueChange={setEnvironmentId}
              />
            </FormField>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
