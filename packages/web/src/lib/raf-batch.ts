/**
 * 将高频增量合并到同一动画帧批量刷新；无 requestAnimationFrame 时回落 queueMicrotask。
 */
export function createFrameBatcher<T>(onFlush: (batch: T[]) => void) {
  let queue: T[] = [];
  let frameId: number | null = null;
  let scheduled = false;
  let token = 0;

  const cancel = () => {
    if (frameId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frameId);
      frameId = null;
    }
    scheduled = false;
    token += 1;
  };

  const flush = () => {
    cancel();
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    onFlush(batch);
  };

  const enqueue = (item: T) => {
    queue.push(item);
    if (scheduled) return;
    scheduled = true;
    if (typeof requestAnimationFrame === 'function') {
      frameId = requestAnimationFrame(() => {
        frameId = null;
        flush();
      });
      return;
    }
    const myToken = ++token;
    queueMicrotask(() => {
      if (token === myToken) flush();
    });
  };

  const clear = () => {
    cancel();
    queue = [];
  };

  return { enqueue, flush, clear };
}
