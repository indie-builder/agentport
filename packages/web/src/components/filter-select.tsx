import { useOptimisticValue } from '../lib/use-optimistic-value.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './ui/select.js';

export function FilterSelect({
  value,
  onValueChange,
  options,
  label,
  className,
}: {
  value: string;
  onValueChange: (value: string) => void;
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
