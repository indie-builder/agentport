export function resolveOwnership<T>(i: {
  dataset: string;
  label: string;
  hasRecord: boolean;
  owned: T | undefined;
  named: T | undefined;
  expectedName: string;
  nameOf: (e: T) => string;
}): { kind: 'reuse'; entity: T } | { kind: 'create' } | { kind: 'conflict'; message: string } {
  if (i.hasRecord) {
    if (!i.owned)
      return { kind: 'conflict', message: `${i.label} 已归属 ${i.dataset}，但当前不存在` };
    if (i.nameOf(i.owned) !== i.expectedName) {
      return {
        kind: 'conflict',
        message: `${i.label} 已归属 ${i.dataset}，但名称已改为 ${i.nameOf(i.owned)}`,
      };
    }
    return { kind: 'reuse', entity: i.owned };
  }
  if (i.named)
    return { kind: 'conflict', message: `${i.label} 已存在但不在 ${i.dataset} manifest 中` };
  return { kind: 'create' };
}
