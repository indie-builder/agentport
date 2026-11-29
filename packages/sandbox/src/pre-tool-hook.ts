import type { PreToolUseHookSpecificOutput } from '@anthropic-ai/claude-agent-sdk';

export const allowTool = (): { hookSpecificOutput: PreToolUseHookSpecificOutput } => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
});

export const denyTool = (
  permissionDecisionReason: string,
): { hookSpecificOutput: PreToolUseHookSpecificOutput } => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason,
  },
});
