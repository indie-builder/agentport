import type { McpJsonArtifactEntry, PreviewMcpJsonArtifactEntry } from '@agentport/shared';

export { extractToolResult } from '@openuidev/lang-core';
export * from './attachments.js';
export * from './errors.js';
export * from './knowledge-chunking.js';
export {
  type AsrProfile,
  type AudioTranscript,
  embedImages,
  embedTexts,
  inspectKnowledgeAudio,
  KnowledgeModelError,
  rerankDocuments,
  transcribeAudio,
} from './knowledge-models.js';
export * from './official-files.js';
export * from './wren.js';
export { parseOpenApiDocument } from './openapi.js';
import {
  declaredOpenUiTools,
  openuiSystemPrompt,
  resolveOpenUiResponse,
  resolveOpenUiResponseDetailed,
} from './openui.js';
import { renderWorkspace as renderWorkspaceBase, type WorkspaceFiles, type WorkspaceInput } from './workspace.js';

export { declaredOpenUiTools, resolveOpenUiResponse, resolveOpenUiResponseDetailed };
export * from './outputs.js';
export * from './policies.js';
export * from './runtime.js';
export * from './webhook-signature.js';
export {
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
  personalMemoryPath,
  writeKnowledgeBlob,
  writePersonalMemoryProjection,
} from './safe-fs.js';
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
