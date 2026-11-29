import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const WEB_SRC = join(process.cwd(), 'packages/web/src');
const INPUT_PRIMITIVES = new Set(
  'input textarea radio-group select combobox input-group number-input autocomplete date-input time-input'
    .split(' ')
    .map((n) => `components/ui/${n}.tsx`),
);

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith('.tsx')) out.push(full);
  }
  return out;
}

const violations = [];
for (const file of walk(WEB_SRC)) {
  const rel = file.slice(WEB_SRC.length + 1).replaceAll('\\', '/');
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      const at = `packages/web/src/${rel}:${i + 1}`;
      if (INPUT_PRIMITIVES.has(rel) && /\bring-[23]\b/.test(line)) {
        violations.push(
          `[focus-contract] ${at}: 输入类原语用边框表达焦点，不得叠 ring-2/ring-3（规则 A）`,
        );
      }
      if (/focus-visible:ring-2/.test(line) && !/outline-none/.test(line)) {
        violations.push(
          `[focus-contract] ${at}: focus-visible:ring-2 必须带 outline-none（规则 B）`,
        );
      }
    });
}

// C. slider 手柄：hover/焦点/按下统一单层 ring-2 + 透明边框，焦态挂内部 range input。
const sliderPath = 'packages/web/src/components/ui/slider.tsx';
const sliderText = readFileSync(join(WEB_SRC, 'components/ui/slider.tsx'), 'utf8');
const thumbAt = sliderText.indexOf('<SliderThumb');
const thumbCls =
  thumbAt < 0
    ? undefined
    : sliderText.slice(thumbAt, sliderText.indexOf('>', thumbAt)).match(/className="([^"]+)"/)?.[1];

if (!thumbCls) {
  violations.push(`[focus-contract] ${sliderPath}: slider 手柄缺少可检查的 className（规则 C）`);
} else {
  const tokens = new Set(thumbCls.split(/\s+/));
  const checkState = (state, msg) => {
    const ring = [...tokens].filter((t) => t.startsWith(`${state}:ring-`) && /:ring-\d+$/.test(t));
    if (ring.length !== 1 || ring[0] !== `${state}:ring-2`)
      violations.push(`[focus-contract] ${sliderPath}: ${msg}（规则 C）`);
    if (!tokens.has(`${state}:border-transparent`)) {
      violations.push(
        `[focus-contract] ${sliderPath}: slider 手柄 ${state === 'has-[:focus-visible]' ? '焦态' : `${state} 态`}环出现时边框须透明（规则 C）`,
      );
    }
  };
  checkState('hover', 'slider 手柄 hover 态必须且只能用 ring-2');
  checkState('data-dragging', 'slider 手柄 data-dragging 态必须且只能用 ring-2');
  checkState('has-[:focus-visible]', 'slider 手柄焦点态必须用 has-[:focus-visible]:ring-2');
  if (
    [...tokens].some(
      (t) => t.startsWith('focus-visible:ring-') || t.startsWith('focus-visible:border-'),
    )
  ) {
    violations.push(
      `[focus-contract] ${sliderPath}: slider 手柄焦点在内部 input，thumb 自身 focus-visible 不会命中（规则 C）`,
    );
  }
  if (![...tokens].some((t) => /^\[&[^\]]*input[^\]]*:focus-visible\]:outline-none$/.test(t))) {
    violations.push(
      `[focus-contract] ${sliderPath}: slider 手柄焦点在内部 input 时必须压掉其 outline（规则 C）`,
    );
  }
}

if (violations.length) {
  console.error('焦点/边框规约校验失败（见 docs/DESIGN-SYSTEM.md §9）：');
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log('焦点/边框规约校验通过。');
