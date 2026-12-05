import type { OpenUiKit } from '@agentport/shared';
import { createOpenUiDefinitions, openUiPromptOptions } from '@agentport/shared';
import {
  action,
  type ComponentRenderer,
  createLibrary,
  defineComponent,
  type DefinedComponent,
  type Library,
  reactive,
} from '@openuidev/react-lang';

import { OPENUI_RENDERERS } from './components/index.js';

type AnyRenderer = ComponentRenderer<never>;
const kit: OpenUiKit<AnyRenderer> = { defineComponent, action, reactive };
const definitions = createOpenUiDefinitions(kit, OPENUI_RENDERERS as Record<string, AnyRenderer>);

export const library: Library = createLibrary({
  root: definitions.root,
  components: definitions.components as DefinedComponent[],
  componentGroups: definitions.componentGroups,
});

export const promptOptions = openUiPromptOptions();
