import { z } from 'zod';
import { E, T } from '../z.js';
import {
  OPENUI_COMPONENT_GROUPS,
  OPENUI_COMPONENT_NAMES,
  OPENUI_DESCRIPTIONS,
  OPENUI_ROOT,
} from './meta.js';

type AnySchema = z.core.$ZodType;
export interface OpenUiKit<C> {
  defineComponent<T extends z.core.$ZodObject>(config: {
    name: string;
    description: string;
    props: T;
    component: C;
  }): OpenUiDefinedComponent<C, T>;
  action(): AnySchema & { optional(): AnySchema };
  reactive<T extends z.ZodType>(schema: T): AnySchema;
}
interface OpenUiDefinedComponent<C, T extends z.core.$ZodObject = z.core.$ZodObject> {
  name: string;
  description: string;
  props: T;
  component: C;
  ref: AnySchema;
}

const s = z.string(),
  so = s.optional(),
  n = z.number(),
  no = n.optional(),
  b = z.boolean(),
  bo = b.optional();
const a = <T extends AnySchema>(item: T) => z.array(item);
const o = z.object;
const u = (items: AnySchema[]): AnySchema => {
  const [first, second, ...rest] = items;
  if (!first || !second) throw new Error('OpenUI union needs at least two members');
  return z.union([first, second, ...rest]);
};
const en = (vals: string) => z.enum(vals.split('|') as [string, ...string[]]);
const rules = T(
  'required:bo,email:bo,url:bo,numeric:bo,min:no,max:no,minLength:no,maxLength:no,pattern:so',
).optional();
const trend = T('direction:e:up|down,value:n').optional();
const entityRow = T('left,right,rightVariant:e=text:text|number');
const soaOpt = z.union([s, a(s)]).optional();

export function createOpenUiDefinitions<C>(kit: OpenUiKit<C>, renderers: Record<string, C> = {}) {
  const byName = new Map<string, OpenUiDefinedComponent<C>>();
  const def = <T extends z.core.$ZodObject>(name: string, props: T) => {
    const c = kit.defineComponent({
      name,
      description: OPENUI_DESCRIPTIONS[name] ?? '',
      props,
      component: renderers[name] as C,
    });
    byName.set(name, c);
    return c;
  };
  const ref = (name: string): AnySchema => {
    const c = byName.get(name);
    if (!c) throw new Error(`OpenUI component ${name} is missing`);
    return c.ref;
  };
  const refs = (csv: string) => csv.split('|').map(ref);
  // kit.reactive mutates schema identity; pass fresh instances only.
  const parseType = (tok: string): AnySchema => {
    if (tok === 's') return s;
    if (tok === 's?') return so;
    if (tok === 'n') return n;
    if (tok === 'n?') return no;
    if (tok === 'b') return b;
    if (tok === 'b?') return bo;
    if (tok === 'b=0') return b.default(false);
    if (tok === 'b=1') return b.default(true);
    if (tok === 'any') return z.any();
    if (tok === 'as') return a(s);
    if (tok === 'an') return a(n);
    if (tok === 'an?') return a(n).optional();
    if (tok === 'ann') return a(n.nullable());
    if (tok === 'soa?') return soaOpt;
    if (tok === 'gap?') return z.union([n, s]).optional();
    if (tok === 'act') return kit.action().optional();
    if (tok === 'rules') return rules;
    if (tok === 'trend') return trend;
    if (tok === 'rs') return kit.reactive(z.string().optional());
    if (tok === 'rb') return kit.reactive(z.boolean().optional());
    if (tok === 'ru') return kit.reactive(z.unknown().optional());
    if (tok === 'ran') return kit.reactive(z.array(z.number()).optional());
    if (tok === 'rm') return kit.reactive(z.record(z.string(), z.boolean()).optional());
    const ci = tok.indexOf(':');
    const tag = tok.slice(0, ci),
      arg = tok.slice(ci + 1);
    if (tag === 'e') return en(arg);
    if (tag === 'e?') return en(arg).optional();
    if (tag.startsWith('e=')) return en(arg).default(tag.slice(2));
    if (tag === 'r') return ref(arg);
    if (tag === 'r?') return z.optional(ref(arg));
    if (tag === 'a') return a(ref(arg));
    if (tag === 'a0') return a(ref(arg)).default([]);
    if (tag === 'a+') return a(ref(arg)).min(2);
    if (tag === 'u') return u(refs(arg));
    if (tag === 'u?') return z.optional(u(refs(arg)));
    throw new Error(`Unknown OpenUI spec token: ${tok}`);
  };
  const spec = (text: string) =>
    o(
      Object.fromEntries(
        text
          .split(',')
          .map((p) => [p.slice(0, p.indexOf(':')), parseType(p.slice(p.indexOf(':') + 1))]),
      ),
    );
  const load = (table: string) => {
    for (const row of table.split(';')) {
      const sp = row.indexOf(' ');
      def(row.slice(0, sp), spec(row.slice(sp + 1)));
    }
  };
  const inlineTxt =
    'variant:e=text:text|number,value:s,subtext:s?,subtextVariant:e=text:text|number|metric,size:e=sm:xs|sm|md|lg';
  const c2d = (v: string) =>
    `labels:as,series:a:Series,variant:e?:${v},xLabel:s?,yLabel:s?,height:n?`;
  const cBlk = (item: string, l = 'grid|carousel') =>
    `items:a+:${item},layout:e=grid:${l},responsive:b=1,action:act,gap:gap?`;

  def(
    'Icon',
    o({
      name: s.describe("lucide-react icon name in kebab-case (e.g. 'circle-check', 'rocket')."),
      category: so.describe(
        "Optional icon category (e.g. 'finance', 'charts', 'security', 'travel', 'people', 'time') used to pick a topical fallback icon when `name` doesn't resolve.",
      ),
    }),
  );
  load('Image alt:s,src:s?;ImageBlock src:s,alt:s?');
  def('ImageGallery', o({ images: a(spec('src:s,alt:s?,details:s?')) }));
  load(
    `TextContent text:s,size:e?:small|default|large|small-heavy|large-heavy;MarkDownRenderer textMarkdown:s,variant:e?:clear|card|sunk;CardHeader title:s?,subtitle:s?;Callout variant:e:info|warning|error|success|neutral,title:s,description:s,visible:rb;TextCallout variant:e?:neutral|info|warning|success|danger,title:s?,description:s?;CodeBlock language:s,codeString:s;Separator orientation:e?:horizontal|vertical,decorative:b?;Series category:s,values:ann;BarChart ${c2d('grouped|stacked')};LineChart ${c2d('linear|natural|step')};AreaChart ${c2d('linear|natural|step')};RadarChart labels:as,series:a:Series;HorizontalBarChart labels:as,series:a:Series,variant:e?:grouped|stacked,xLabel:s?,yLabel:s?;PieChart labels:as,values:an,variant:e?:pie|donut,appearance:e?:circular|semiCircular;RadialChart labels:as,values:an;SingleStackedBarChart labels:as,values:an;Slice category:s,value:n;Point x:n,y:n,z:n?;ScatterSeries name:s,points:a:Point;ScatterChart datasets:a:ScatterSeries,xLabel:s?,yLabel:s?;Col label:s,data:any,type:e?:string|number|action;Table columns:a:Col;TagBlock tags:as,size:e?:sm|md|lg;Tag text:s,icon:r?:Icon,size:e?:sm|md|lg,variant:e?:neutral|info|success|warning|danger;Button label:s,action:act,variant:e?:primary|secondary|tertiary,type:e?:normal|destructive,size:e?:extra-small|small|medium|large;Buttons buttons:a:Button,direction:e?:row|column;IconButton name:s,icon:r:Icon,action:act,variant:e?:primary|secondary|tertiary,size:e?:extra-small|small|medium|large,shape:e?:square|circle`,
  );
  def(
    'ListItem',
    o({
      title: s,
      subtitle: so,
      image: spec('src:s,alt:s').optional(),
      actionLabel: so,
      action: kit.action().optional(),
    }),
  );
  load(
    'ListBlock items:a:ListItem,variant:e?:number|image,size:e?:default|small;FollowUpItem text:s;FollowUpBlock items:a:FollowUpItem;Input name:s,placeholder:s?,type:e?:text|email|password|number|url,rules:rules,value:rs;TextArea name:s,placeholder:s?,rows:n?,rules:rules,value:rs;SelectItem value:s,label:s;Select name:s,items:a:SelectItem,placeholder:s?,rules:rules,value:rs,size:e?:small|medium|large;DatePicker name:s,mode:e?:single|range,rules:rules,value:ru;Slider name:s,variant:e:continuous|discrete,min:n,max:n,step:n?,defaultValue:an?,label:s?,rules:rules,value:ran;CheckBoxItem label:s,description:s,name:s,defaultChecked:b?;CheckBoxGroup name:s,items:a:CheckBoxItem,rules:rules,value:rm;RadioItem label:s,description:s,value:s;RadioGroup name:s,items:a:RadioItem,defaultValue:s?,rules:rules,value:rs;SwitchItem label:s?,description:s?,name:s,defaultChecked:b?;SwitchGroup name:s,items:a:SwitchItem,variant:e?:clear|card|sunk,value:rm;ChipItem value:s,label:s,icon:r?:Icon,disabled:b?;Chips name:s,type:e=multiple:single|multiple,items:a0:ChipItem,rules:rules,defaultValue:soa?;OptionCard value:s,title:s,subtitle:s?,topContent:u?:Icon|Image,disabled:b?;OptionCards name:s,type:e=single:single|multiple,items:a0:OptionCard,rules:rules,defaultValue:soa?;FormControl label:s,input:u:Input|TextArea|Select|DatePicker|Slider|CheckBoxGroup|RadioGroup|Chips|OptionCards,hint:s?;Form name:s,buttons:r:Buttons,fields:a0:FormControl;StepsItem title:s,details:s;Steps items:a:StepsItem;InlineHeader heading:s,description:s?',
  );
  def(
    'EntityList',
    o({
      rows: a(entityRow).default([]),
      size: E('small,default').default('default'),
      header: entityRow.optional(),
      footer: entityRow.optional(),
    }).refine(({ size, header, footer }) => size === 'default' || (!header && !footer), {
      message: 'EntityList size="small" does not support header or footer.',
      path: ['size'],
    }),
  );
  def(
    'EditableTable',
    o({
      name: s.default(''),
      columns: a(
        o({
          type: E('text,number,date-single,select,url'),
          key: s.default('default'),
          header: s.default(''),
          width: no,
          options: a(spec('value:s,label:s')).optional(),
        }),
      ).default([]),
      data: a(o({ id: s, values: a(z.union([s, n])) })).default([]),
    }),
  );
  load(
    `Label text:s;Text ${inlineTxt};BoldText ${inlineTxt};IconText icon:r:Icon,iconVariant:e=neutral:neutral|info|success|warning|danger|inverted|filled|soft,iconSize:e=m:xs|s|m|l|xl|sm|md|lg,title:s,subtitle:s?,bold:b=0,layout:e=horizontal:horizontal|vertical;ImageText src:s,alt:s?,title:s,subtitle:s?,bold:b=0,layout:e=horizontal:horizontal|vertical,imageSize:n?;ImageTextLarge src:s,alt:s?,title:s,subtitle:s?,bold:b=0;MetricIndicatorInline value:s,subtext:s?,trend:trend;MetricIndicatorWithStrikethrough value:s,subtext:s?,previousValue:s?,trend:trend;SnippetCardItem id:s?,lhs:u:IconText|ImageText,rhs:u?:Text|BoldText;SnippetCardBlock ${cBlk('SnippetCardItem', 'grid')};OverviewCardItem id:s?,top:u:IconText|ImageText|Text,bottom:r?:MetricIndicatorInline;OverviewCardBlock ${cBlk('OverviewCardItem')}`,
  );
  def(
    'ContextCardItem',
    o({
      id: so,
      title: z.union([s, ref('Tag')]),
      body: so,
      bgColor: E('gray').optional(),
      bgImageSrc: so,
      bgImageAlt: so,
    }),
  );
  def(
    'CompositeCardItem',
    o({
      id: so,
      header: z.optional(u(refs('IconText|ImageText|ImageTextLarge|Text|Image'))),
      body: a(
        u(
          refs(
            'Text|BoldText|MetricIndicatorInline|IconText|Image|AreaChart|BarChart|LineChart|ListBlock|TagBlock|EntityList',
          ),
        ),
      ).default([]),
      footer: o({
        price: z.optional(u(refs('BoldText|MetricIndicatorWithStrikethrough'))),
        button: z.optional(ref('Button')),
      }).optional(),
    }),
  );
  load(
    `ContextCardBlock ${cBlk('ContextCardItem')};CompositeCardBlock ${cBlk('CompositeCardItem')};VisualCardItem body:r:BoldText,id:s?,bgImageSrc:s?,tag:r?:Tag,bgImageAlt:s?;VisualCardBlock ${cBlk('VisualCardItem')}`,
  );

  const nested = refs(
    'TextContent|MarkDownRenderer|CardHeader|Callout|TextCallout|CodeBlock|Image|ImageBlock|ImageGallery|Separator|HorizontalBarChart|RadarChart|PieChart|RadialChart|SingleStackedBarChart|ScatterChart|AreaChart|BarChart|LineChart|Table|TagBlock|Form|Buttons|IconButton|Steps|InlineHeader|EntityList|EditableTable|SnippetCardBlock|OverviewCardBlock|ContextCardBlock|CompositeCardBlock|VisualCardBlock|ListBlock|FollowUpBlock',
  );
  const Nested = u(nested);
  const blockItem = (name: string, extra: string[]) =>
    def(
      name,
      o({
        value: s,
        trigger: s,
        content: a(extra.length ? u([...nested, ...extra.map(ref)]) : Nested),
      }),
    );
  blockItem('AccordionItem', []);
  load('Accordion items:a:AccordionItem');
  blockItem('TabItem', ['Accordion']);
  load('Tabs items:a:TabItem');
  def('Carousel', o({ children: a(a(Nested)), variant: E('card,sunk').optional() }));
  blockItem('SectionItem', ['Tabs', 'Accordion']);
  load('SectionBlock sections:a:SectionItem,isFoldable:b?');
  def(
    'Card',
    o({
      children: a(u([...nested, ...refs('SectionBlock|Tabs|Carousel')])),
      sources: a(spec('url:s?,title:s,sourceName:s')).optional(),
    }),
  );

  const missing = OPENUI_COMPONENT_NAMES.filter((name) => !byName.has(name));
  if (missing.length > 0)
    throw new Error(`OpenUI definitions missing components: ${missing.join(', ')}`);
  return {
    root: OPENUI_ROOT,
    components: OPENUI_COMPONENT_NAMES.map((name) => {
      const c = byName.get(name);
      if (!c) throw new Error(`OpenUI component ${name} is missing`);
      return c;
    }),
    componentGroups: OPENUI_COMPONENT_GROUPS.map((g) => ({
      name: g.name,
      components: [...g.components],
      ...(g.notes !== undefined ? { notes: [...g.notes] } : {}),
    })),
  };
}
