import { createAgent, registerTools } from '@ui-sdk/react/agent';

export type UiAgentConfirmHandler = (message: string, signal: AbortSignal) => Promise<boolean>;
type UiAgentBridge = ReturnType<typeof createAgent>;
declare global {
  interface Window {
    agent?: UiAgentBridge;
  }
}

let confirmHandler: UiAgentConfirmHandler | null = null;
export function setUiAgentConfirmHandler(handler: UiAgentConfirmHandler | null): () => void {
  confirmHandler = handler;
  return () => {
    if (confirmHandler === handler) confirmHandler = null;
  };
}

export const uiAgent = createAgent({
  allow: async (step, { signal }) =>
    !step.confirm
      ? true
      : !signal.aborted && confirmHandler
        ? confirmHandler(step.confirm, signal)
        : false,
});
if (import.meta.env.DEV && typeof window !== 'undefined') window.agent = uiAgent;

export { registerTools };
