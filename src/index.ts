/**
 * dsh-weknora-admin: a DeepSeek Harness plugin and stdio MCP server for
 * ingesting and managing knowledge bases in WeKnora, designed as the
 * write/admin companion to `dsh-weknora-search`.
 * @module dsh-weknora-admin
 */

import { WeknoraAdminClient } from './client.ts'
import { Config, resolveConfig } from './config.ts'
import type { HarnessContext } from './harness.ts'
import { createTools } from './tools.ts'

export const name = 'dsh-weknora-admin'

/** Cordis waits for the tool registry before applying this plugin. */
export const inject = ['tools'] as const

export type { ResolveConfigOptions, ResolvedConfig, ToolToggles } from './config.ts'
export {
  Config,
  ConfigError,
  DEFAULT_TOOL_TOGGLES,
  configFromEnv,
  normalizeBaseUrl,
  resolveConfig,
} from './config.ts'
export type {
  ChunkPage,
  ChunkRecord,
  ChunkingConfigInput,
  CreateKnowledgeBaseOptions,
  CreateTagOptions,
  DeleteDocumentResult,
  ImportUrlOptions,
  IngestionResult,
  KnowledgeBaseRecord,
  KnowledgePage,
  KnowledgeRecord,
  KnowledgeTagRecord,
  KnowledgeTagWithStats,
  ListChunksOptions,
  ListDocumentsOptions,
  ListTagsOptions,
  PatchKnowledgeBaseOptions,
  PollResult,
  SaveManualOptions,
  SetDocumentTagsPayload,
  TagPage,
  UpdateChunkOptions,
  UpdateChunkResult,
  UpdateTagOptions,
  UploadFileOptions,
} from './client.ts'
export { WeknoraAdminClient, WeknoraApiError } from './client.ts'
export {
  assertKnowledgeBaseAllowed,
  assertSafeImportUrl,
  resolveKnowledgeBaseId,
  resolveSafeUploadPath,
} from './guards.ts'
export type { ToolAnnotations } from './tools.ts'
export { createTools, getToolAnnotations } from './tools.ts'

/**
 * Register the configured admin/ingestion tools. Each registration returns a
 * Cordis effect, so unloading or reconfiguring withdraws the tools cleanly.
 */
export function apply(ctx: HarnessContext, config: unknown): void {
  const resolved = resolveConfig(config as never, { env: process.env })
  const client = new WeknoraAdminClient(resolved)
  const registered: string[] = []
  // Ask the host approval service directly even when Auto review allows the call.
  for (const definition of createTools(client, resolved, async request => {
    const approval = ctx.get?.('approval')
    return approval === undefined ? 'unavailable' : approval.request(request)
  })) {
    ctx.tools.register(definition)
    registered.push(definition.name)
  }
  ctx.logger?.info(`dsh-weknora-admin: registered ${registered.join(', ')} against ${resolved.baseUrl}`)
}

export default { name, inject, Config, apply }
