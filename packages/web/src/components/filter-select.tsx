import { useOptimisticValue } from '../lib/use-optimistic-value.js';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from './ui/select.js';

export const toOpts = <T extends string>(map: Record<T, string>, all?: { value?: string; label: string } | string) => [
  ...(all
    ? [
        {
          value: typeof all === 'string' ? 'all' : (all.value ?? 'all'),
          label: typeof all === 'string' ? all : all.label,
        },
      ]
    : []),
  ...(Object.entries(map) as [T, string][]).map(([value, label]) => ({ value, label })),
];

export function FilterSelect({
  value,
  onValueChange,
  options,
  label,
  className,
}: {
  value: string;
  onValueChange: (value: string) => unknown;
  options: readonly { value: string; label: string }[];
  label: string;
  className?: string;
}) {
  const [opt, commit] = useOptimisticValue(value);
  return (
    <Select
      value={opt}
      onValueChange={(next) => {
        if (next !== null) commit(next, () => onValueChange(next));
      }}
      items={[...options]}
    >
      <SelectTrigger aria-label={label} className={className ?? ''}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
