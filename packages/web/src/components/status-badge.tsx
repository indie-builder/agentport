import type { RuntimeEnvironmentVersionStatus } from '@agentport/shared';
import { CircleAlert, CircleCheck, Clock, LoaderCircle } from 'lucide-react';
import type { ComponentProps } from 'react';
import { Badge } from './ui/badge.js';

const TONE = {
  default: 'neutral',
  success: 'success',
  warn: 'warn',
  brand: 'brand',
  danger: 'danger',
  outline: 'subtle',
  mono: 'mono',
} as const;

export const StatusBadge = ({
  tone = 'default',
  className,
  ...props
}: Omit<ComponentProps<typeof Badge>, 'variant' | 'size'> & { tone?: keyof typeof TONE }) => (
  <Badge variant={TONE[tone]} size="tag" className={className} {...props} />
);

const BUILD_META: Record<
  RuntimeEnvironmentVersionStatus,
  { label: string; icon: typeof CircleCheck; cls: string }
> = {
  queued: { label: '排队中', icon: Clock, cls: 'text-muted-foreground' },
  building: { label: '构建中', icon: LoaderCircle, cls: 'text-fg' },
  ready: { label: '就绪', icon: CircleCheck, cls: 'text-success' },
  failed: { label: '失败', icon: CircleAlert, cls: 'text-danger' },
};

export function BuildStatusLabel({ status }: { status: RuntimeEnvironmentVersionStatus }) {
  const { label, icon: Icon, cls } = BUILD_META[status];
  return (
    <span className={`flex items-center gap-1.5 ${cls}`}>
      <Icon
        className={status === 'building' ? 'size-3.5 animate-spin' : 'size-3.5'}
        aria-hidden="true"
      />
      {label}
    </span>
  );
}
