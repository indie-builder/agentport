import { useCallback, useRef, useState } from 'react';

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
