import { LayoutGrid, type LucideIcon, Table2 } from 'lucide-react';
import { useOptimisticValue } from '../lib/use-optimistic-value.js';
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from './ui/segmented-control.js';

export type ListView = 'table' | 'cards';
const VIEWS: ReadonlyArray<{ value: ListView; label: string; icon: LucideIcon }> = [
  { value: 'cards', label: '卡片', icon: LayoutGrid },
  { value: 'table', label: '表格', icon: Table2 },
];

export function SegmentedToggle<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; icon?: LucideIcon }[];
  onChange: (value: T) => void;
}) {
  const [opt, commit] = useOptimisticValue(value);
  return (
    <SegmentedControl<T>
      aria-label={label}
      value={opt}
      onValueChange={(next) => {
        if (next !== null && next !== opt) commit(next, () => onChange(next));
      }}
    >
      <SegmentedControlIndicator />
      {options.map((o) => (
        <SegmentedControlItem key={o.value} value={o.value}>
          {o.icon && <o.icon aria-hidden="true" />}
          {o.label}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

export const ViewToggle = ({
  value,
  onChange,
}: {
  value: ListView;
  onChange: (value: ListView) => void;
}) => <SegmentedToggle label="切换视图" value={value} options={VIEWS} onChange={onChange} />;
