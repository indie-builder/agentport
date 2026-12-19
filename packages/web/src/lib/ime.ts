type KeyboardEventLike =
  Pick<KeyboardEvent, 'isComposing' | 'keyCode'> | { nativeEvent: Pick<KeyboardEvent, 'isComposing' | 'keyCode'> };

/** Safari fires keydown with keyCode 229 on IME confirmation after compositionend. */
export function isImeComposing(event: KeyboardEventLike): boolean {
  const native = 'nativeEvent' in event ? event.nativeEvent : event;
  return native.isComposing || native.keyCode === 229;
}
