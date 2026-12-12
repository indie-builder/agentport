import type { McpJsonArtifactEntry, PreviewMcpJsonArtifactEntry } from '@agentport/shared';

import { openuiSystemPrompt } from './openui.js';
import { renderWorkspace as renderWorkspaceBase, type WorkspaceFiles, type WorkspaceInput } from './workspace.js';

export { extractToolResult } from '@openuidev/lang-core';
export * from './attachments.js';
export * from './errors.js';
export * from './knowledge-chunking.js';
export * from './knowledge-models.js';
export * from './official-files.js';
export * from './openapi.js';
export * from './openui.js';
export * from './outputs.js';
export * from './policies.js';
export * from './runtime.js';
export {
  copyFileCow,
  ensureKnowledgeBlob,
  knowledgeBlobPath,
  knowledgeBlobsRoot,
  knowledgeDocsRoot,
  knowledgeDocumentDir,
  knowledgeVersionDir,
  knowledgeVersionImagePath,
  knowledgeVersionImagesDir,
  knowledgeVersionMarkdownPath,
  personalMemoryDir,
  writeKnowledgeBlob,
  writePersonalMemoryProjection,
} from './safe-fs.js';
export * from './webhook-signature.js';
export * from './wren.js';

export function renderWorkspace<
  TEntry extends McpJsonArtifactEntry | PreviewMcpJsonArtifactEntry = McpJsonArtifactEntry,
>(input: WorkspaceInput<TEntry>): WorkspaceFiles {
  return renderWorkspaceBase(
    input.agent.uiFormat === 'openui' && input.openuiPrompt === undefined
      ? { ...input, openuiPrompt: openuiSystemPrompt(input.openuiTools) }
      : input,
  );
}
export {
  renderOutputStyleMd,
  renderRuleMd,
  renderSkillMd,
  renderSubAgentMd,
  type SkillProvenance,
  unionById,
  type WorkspaceFiles,
  type WorkspacePlugin,
  type WorkspaceSkill,
} from './workspace.js';
export {
  toOutputStyleSelection,
  toWorkspaceAgent,
  toWorkspaceInput,
  WORKSPACE_DIR_MODE,
  WORKSPACE_FILE_MODE,
} from './workspace-input.js';
