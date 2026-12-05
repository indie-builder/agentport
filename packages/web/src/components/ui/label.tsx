import { Label as LabelPrimitive } from '@ui-sdk/react/label';

import { styled } from '@/components/ui/part-class';

const Label = styled(
  LabelPrimitive,
  'flex items-center gap-2 text-sm font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50',
);

export { Label };
