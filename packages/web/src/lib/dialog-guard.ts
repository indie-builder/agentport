import { type RefObject, useCallback, useRef, useState } from 'react';

export function useDialogClose(onClose: () => void, open = true) {
  const [closing, setClosing] = useState(false);
  const afterClose = useRef<(() => void) | undefined>(undefined);
  const close = useCallback(() => setClosing(true), []);
  const finish = useCallback((action: () => void) => {
    afterClose.current = action;
    setClosing(true);
  }, []);
  if (!open && closing) setClosing(false);
  return {
    open: open && !closing,
    close,
    finish,
    onOpenChangeComplete: (next: boolean) => {
      if (next || !closing) return;
      const action = afterClose.current;
      afterClose.current = undefined;
      (action ?? onClose)();
    },
  };
}

export const guardedOpenChange =
  (pending: boolean, close: () => void, onCancel?: () => void) =>
  (next: boolean, details: { cancel: () => void }): void => {
    if (pending) {
      details.cancel();
      return;
    }
    if (!next) {
      onCancel?.();
      close();
    }
  };

export const focusOf =
  (target: RefObject<HTMLElement | null> | HTMLElement | null | undefined, fallback?: RefObject<HTMLElement | null>) =>
  (): HTMLElement | null => {
    const el = target && 'current' in target ? target.current : target;
    if (el?.isConnected) return el;
    return fallback?.current?.isConnected ? fallback.current : null;
  };

export function useTriggerFocus(fallback?: RefObject<HTMLElement | null>) {
  const ref = useRef<HTMLElement | null>(null);
  const capture = useCallback((el: HTMLElement | null) => {
    ref.current = el;
  }, []);
  const track = useCallback((e: { currentTarget: HTMLElement }) => {
    ref.current = e.currentTarget;
  }, []);
  const finalFocus = useCallback(
    (): HTMLElement | null =>
      ref.current?.isConnected ? ref.current : fallback?.current?.isConnected ? fallback.current : null,
    [fallback],
  );
  return { ref, capture, track, finalFocus };
}
