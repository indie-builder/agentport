'use client';

import * as P from '@ui-sdk/react/date-input';
import type { ComponentProps } from 'react';

import {
  defined,
  mergeClassName,
  type OptClass,
  SEGMENT_EDIT_CLS,
  SEGMENT_INPUT_CLS,
  SEGMENT_LITERAL_CLS,
} from '@/components/ui/part-class';

type Base = OptClass<ComponentProps<typeof P.DateInput>>;
type Keys = 'value' | 'defaultValue' | 'controller';

export const createDateInputController = P.createDateInputController;
export const DateInput = ({
  className,
  children,
  value,
  defaultValue,
  controller,
  ...props
}: Omit<Base, Keys> & { [K in Keys]?: Base[K] | undefined }) => (
  <P.DateInput
    {...defined({ value, defaultValue, controller })}
    className={mergeClassName(SEGMENT_INPUT_CLS, className)}
    {...props}
  >
    {children ??
      ((s: P.DateInputState) =>
        s.segments.map((seg) => (
          <P.DateInputSegment
            key={seg.key}
            segment={seg}
            className={seg.editable ? SEGMENT_EDIT_CLS : SEGMENT_LITERAL_CLS}
          />
        )))}
  </P.DateInput>
);
