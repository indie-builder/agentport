import { useNavigate } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { buttonVariants } from './ui/button.js';

export function BackLink({
  to,
  label,
  showLabel = false,
}: {
  to: string;
  label: string;
  showLabel?: boolean;
}) {
  const navigate = useNavigate();
  return (
    <a
      href={to}
      onClick={(e) => {
        if (
          e.defaultPrevented ||
          e.button !== 0 ||
          e.metaKey ||
          e.ctrlKey ||
          e.shiftKey ||
          e.altKey
        )
          return;
        e.preventDefault();
        void navigate({ href: to });
      }}
      aria-label={label}
      className={buttonVariants(
        showLabel
          ? { variant: 'link', className: 'w-fit px-0' }
          : { variant: 'outline', size: 'icon' },
      )}
    >
      <ArrowLeft aria-hidden="true" />
      {showLabel ? label : null}
    </a>
  );
}
