import { join } from 'node:path';

const WEB_SRC = join(process.cwd(), 'packages/web/src');
const INPUT_RE =
  /^components\/ui\/(?:input|textarea|radio-group|select|combobox|input-group|number-input|autocomplete|date-input|time-input)\.tsx$/;
const SLIDER = 'components/ui/slider.tsx';

const violations: string[] = [];
for (const rel of new Bun.Glob('**/*.tsx').scanSync({ cwd: WEB_SRC })) {
  const p = rel.replaceAll('\\', '/');
  for (const [i, line] of (await Bun.file(join(WEB_SRC, p)).text()).split('\n').entries()) {
    const at = `packages/web/src/${p}:${i + 1}`;
    if (INPUT_RE.test(p) && /\bring-[23]\b/.test(line))
      violations.push(`[focus-contract] ${at}: 输入类原语用边框表达焦点，不得叠 ring-2/ring-3（规则 A）`);
    if (/focus-visible:ring-2/.test(line) && !/outline-none/.test(line))
      violations.push(`[focus-contract] ${at}: focus-visible:ring-2 必须带 outline-none（规则 B）`);
  }
}

const errC = (msg: string) => violations.push(`[focus-contract] packages/web/src/${SLIDER}: ${msg}（规则 C）`);
const sliderText = await Bun.file(join(WEB_SRC, SLIDER)).text();
const at = sliderText.indexOf('<SliderThumb');
const cls = at < 0 ? null : sliderText.slice(at, sliderText.indexOf('>', at)).match(/className="([^"]+)"/)?.[1];
if (!cls) errC('slider 手柄缺少可检查的 className');
else {
  const [tokens, list] = [new Set(cls.split(/\s+/)), cls.split(/\s+/)];
  for (const [st, rMsg, bLbl] of [
    ['hover', 'hover 态必须且只能用 ring-2', 'hover 态'],
    ['data-dragging', 'data-dragging 态必须且只能用 ring-2', 'data-dragging 态'],
    ['has-[:focus-visible]', '焦点态必须用 has-[:focus-visible]:ring-2', '焦态'],
  ] as const) {
    const rings = list.filter((t) => t.startsWith(`${st}:ring-`) && /:ring-\d+$/.test(t));
    if (rings.length !== 1 || rings[0] !== `${st}:ring-2`) errC(`slider 手柄${rMsg}`);
    if (!tokens.has(`${st}:border-transparent`)) errC(`slider 手柄 ${bLbl}环出现时边框须透明`);
  }
  if (list.some((t) => /^focus-visible:(?:ring|border)-/.test(t)))
    errC('slider 手柄焦点在内部 input，thumb 自身 focus-visible 不会命中');
  if (!list.some((t) => /^\[&[^\]]*input[^\]]*:focus-visible\]:outline-none$/.test(t)))
    errC('slider 手柄焦点在内部 input 时必须压掉其 outline');
}

if (violations.length) {
  const list = violations.map((v) => `  - ${v}`).join('\n');
  console.error(`焦点/边框规约校验失败（见 docs/DESIGN-SYSTEM.md §9）：\n${list}`);
  process.exit(1);
}
console.log('焦点/边框规约校验通过。');
