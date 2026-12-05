'use client';

import * as P from '@ui-sdk/react/time-input';
import type { ComponentProps } from 'react';

import {
  defined,
  mergeClassName,
  type OptClass,
  SEGMENT_EDIT_CLS,
  SEGMENT_INPUT_CLS,
  SEGMENT_LITERAL_CLS,
} from '@/components/ui/part-class';

type Base = OptClass<ComponentProps<typeof P.TimeInput>>;
type Keys = 'value' | 'defaultValue' | 'controller';

export const createTimeInputController = P.createTimeInputController;
export const TimeInput = ({
  className,
  children,
  value,
  defaultValue,
  controller,
  ...props
}: Omit<Base, Keys> & { [K in Keys]?: Base[K] | undefined }) => (
  <P.TimeInput
    {...defined({ value, defaultValue, controller })}
    className={mergeClassName(SEGMENT_INPUT_CLS, className)}
    {...props}
  >
    {children ??
      ((s: P.TimeInputState) =>
        s.segments.map((seg) => (
          <P.TimeInputSegment
            key={seg.key}
            segment={seg}
            className={seg.editable ? SEGMENT_EDIT_CLS : SEGMENT_LITERAL_CLS}
          />
        )))}
  </P.TimeInput>
);
