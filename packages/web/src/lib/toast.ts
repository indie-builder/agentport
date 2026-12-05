import { createToaster } from '@ui-sdk/react/toast';

import { describeError } from './api.js';

export const toast = createToaster({ duration: 4000 });
const errPayload = (e: unknown) => {
  const { message, requestId } = describeError(e);
  return {
    title: message,
    duration: Number.POSITIVE_INFINITY,
    ...(requestId ? { description: `请求 ID: ${requestId}` } : {}),
  };
};
export const toastError = (error: unknown): void => {
  const { title, ...opts } = errPayload(error);
  toast.error(title, opts);
};
export const toastSuccess = (message: string): void => {
  toast.success(message);
};
export function toastPromise<V>(
  promise: Promise<V> | (() => Promise<V>),
  messages: Parameters<typeof toast.promise<V>>[1],
  options?: Parameters<typeof toast.promise<V>>[2],
): Promise<V> {
  let running: Promise<V>;
  try {
    running = typeof promise === 'function' ? promise() : promise;
  } catch (error) {
    running = Promise.reject(error);
  }
  toast.promise(running, { ...messages, error: messages.error ?? errPayload }, options);
  return running;
}
