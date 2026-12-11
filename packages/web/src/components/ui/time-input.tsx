'use client';

import * as P from '@ui-sdk/react/time-input';

import { segmentInput } from '@/components/ui/part-class';

export const createTimeInputController = P.createTimeInputController;
export const TimeInput = segmentInput<typeof P.TimeInput, typeof P.TimeInputSegment, P.TimeInputState>(
  P.TimeInput,
  P.TimeInputSegment,
);
