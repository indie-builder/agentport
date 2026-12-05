import { vstyled } from '@/components/ui/part-class';

export const MessageGroup = vstyled(
  'div',
  'flex min-w-0 flex-col',
  { gap: { default: 'gap-2', lg: 'gap-4' } },
  { props: { 'data-slot': 'message-group' } },
);
export const Message = vstyled(
  'div',
  'group/message relative flex w-full min-w-0 gap-2 data-[align=end]:flex-row-reverse',
  { align: { start: '', end: '' }, size: { default: 'text-sm', base: 'text-base' } },
  {
    defaults: { align: 'start', size: 'default' },
    data: ['align', 'size'],
    props: { 'data-slot': 'message' },
  },
);
export const MessageContent = vstyled(
  'div',
  'flex w-full min-w-0 flex-col wrap-break-word group-data-[align=end]/message:*:data-slot:self-end',
  { gap: { default: 'gap-2.5', lg: 'gap-4' } },
  { props: { 'data-slot': 'message-content' } },
);
