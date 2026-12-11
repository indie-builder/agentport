'use client';

import * as P from '@ui-sdk/react/date-input';

import { segmentInput } from '@/components/ui/part-class';

export const createDateInputController = P.createDateInputController;
export const DateInput = segmentInput<typeof P.DateInput, typeof P.DateInputSegment, P.DateInputState>(
  P.DateInput,
  P.DateInputSegment,
);
