import { type RetentionSettings, retentionUpdateSchema } from '@agentport/shared';
import type { ComponentProps } from 'react';

import type { InspectorSheet } from '../../components/inspector-sheet.js';
import { defined } from '../../components/ui/part-class.js';
import { formatDateTime } from '../../lib/format.js';
import { useRetention, useUpdateRetention } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { type NumSpec, SettingsNumDialog } from './_shared.js';

type Values = Pick<RetentionSettings, 'runDays' | 'messageDays' | 'agentVersions'>;
const schema = retentionUpdateSchema.required();
const pick = (s: RetentionSettings): Values => ({
  runDays: s.runDays,
  messageDays: s.messageDays,
  agentVersions: s.agentVersions,
});
const FIELDS: readonly NumSpec<Values>[] = [
  ['runDays', '运行记录保留天数', 1, 'numeric', '超过该天数的运行记录及其消息会被清理。'],
  [
    'messageDays',
    '消息保留天数',
    1,
    'numeric',
    '无运行归属的会话消息与频道消息超过该天数后清理（随运行的对话消息按运行记录保留天数清理）。',
  ],
  ['agentVersions', '版本保留个数', 1, 'numeric', '每个专家保留最近的历史版本数量。'],
];

export interface RetentionSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canManage: boolean;
  finalFocus?: ComponentProps<typeof InspectorSheet>['finalFocus'];
}

export function RetentionSheet(p: RetentionSheetProps) {
  const retention = useRetention();
  const save = useUpdateRetention();
  if (!p.open) return null;
  const after = (s: RetentionSettings) =>
    s.updatedAt && s.updatedBy ? (
      <p className="text-xs text-muted-foreground">
        上次修改：{formatDateTime(s.updatedAt)} · {s.updatedBy}
      </p>
    ) : null;
  return (
    <SettingsNumDialog
      open={p.open}
      onClose={() => p.onOpenChange(false)}
      title="数据保留"
      desc="每日维护任务据此清理；修改后下次维护生效。"
      query={retention}
      schema={schema}
      toDefaults={pick}
      draft="未保存的数据保留策略会丢失。"
      fields={FIELDS}
      inputCls="w-24"
      readOnly={!p.canManage}
      after={after}
      {...defined({ finalFocus: p.finalFocus })}
      onSubmit={async (v) => {
        await save.mutateAsync(v);
        toastSuccess('数据保留策略已保存');
      }}
    />
  );
}
