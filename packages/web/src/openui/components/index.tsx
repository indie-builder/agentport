import type { ComponentType } from 'react';

import { CARD_RENDERERS } from './cards.js';
import { CHART_RENDERERS } from './charts.js';
import { CONTENT_RENDERERS } from './content.js';
import { DATA_RENDERERS } from './data.js';
import { FORM_RENDERERS } from './forms.js';
import { LAYOUT_RENDERERS } from './layout.js';
import type { AnyRenderer, RenderProps } from './shared.js';

const NULL: AnyRenderer = () => null;
const NULL_NAMES =
  'Series,Slice,Point,ScatterSeries,Col,SnippetCardItem,OverviewCardItem,ContextCardItem,CompositeCardItem,VisualCardItem,TabItem,AccordionItem,SectionItem,StepsItem,ListItem,FollowUpItem,SelectItem,CheckBoxItem,RadioItem,SwitchItem,ChipItem,OptionCard'.split(
    ',',
  );

export const OPENUI_RENDERERS: Record<string, ComponentType<RenderProps<unknown>>> = {
  ...Object.fromEntries(NULL_NAMES.map((name) => [name, NULL])),
  ...CONTENT_RENDERERS,
  ...CHART_RENDERERS,
  ...DATA_RENDERERS,
  ...CARD_RENDERERS,
  ...LAYOUT_RENDERERS,
  ...FORM_RENDERERS,
} as Record<string, ComponentType<RenderProps<unknown>>>;
