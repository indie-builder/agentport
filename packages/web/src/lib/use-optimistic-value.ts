import { useCallback, useLayoutEffect, useOptimistic, useRef, useTransition } from 'react';

const isPromiseLike = (v: unknown): v is PromiseLike<unknown> =>
  (typeof v === 'object' || typeof v === 'function') && v !== null && 'then' in v && typeof v.then === 'function';

export function useOptimisticValue<T>(value: T): [T, (next: T, action?: () => unknown) => void, () => void] {
  const [optimistic, setOptimistic] = useOptimistic(value);
  const [, startTransition] = useTransition();
  const valueRef = useRef(value);
  useLayoutEffect(() => {
    valueRef.current = value;
  });

  const reset = useCallback(() => {
    startTransition(() => {
      setOptimistic(valueRef.current);
    });
  }, [setOptimistic]);

  const commit = useCallback(
    (next: T, action?: () => unknown) => {
      startTransition(async () => {
        setOptimistic(next);
        try {
          const res = action?.();
          if (isPromiseLike(res)) await Promise.resolve(res);
        } catch {
          // Revert optimistic state cleanly when action throws or rejects.
        }
      });
    },
    [setOptimistic],
  );

  return [optimistic, commit, reset];
}
