/** Safety guardrails: knowledge-base allow-list and local upload path confinement. */

import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { ResolvedConfig } from './config.ts'

/** Reject an operation targeting a knowledge base outside `allowedKnowledgeBaseIds`. */
export function assertKnowledgeBaseAllowed(kbId: string, config: ResolvedConfig): void {
  if (config.allowedKnowledgeBaseIds.length === 0) return
  if (!config.allowedKnowledgeBaseIds.includes(kbId)) {
    throw new Error(
      `knowledge base "${kbId}" is not in allowedKnowledgeBaseIds (${config.allowedKnowledgeBaseIds.join(', ')})`,
    )
  }
}

/**
 * Resolve the target knowledge base ID from tool args, falling back to
 * `defaultKnowledgeBaseId` or a single-entry `allowedKnowledgeBaseIds`.
 */
export function resolveKnowledgeBaseId(
  argKbId: string | undefined,
  config: ResolvedConfig,
  toolName: string,
): string {
  const candidate = argKbId?.trim() || config.defaultKnowledgeBaseId || (
    config.allowedKnowledgeBaseIds.length === 1 ? config.allowedKnowledgeBaseIds[0] : undefined
  )
  if (!candidate) {
    throw new Error(
      `${toolName}: "knowledge_base_id" is required when defaultKnowledgeBaseId is not configured`,
    )
  }
  assertKnowledgeBaseAllowed(candidate, config)
  return candidate
}

function normalizeForComparison(targetPath: string): string {
  return process.platform === 'win32' ? targetPath.toLowerCase() : targetPath
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(normalizeForComparison(rootPath), normalizeForComparison(candidatePath))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

async function resolveRoot(root: string): Promise<string> {
  try {
    return await realpath(root)
  } catch {
    return path.resolve(root)
  }
}

/**
 * Resolve a local upload path, checking that it exists, is a regular file within
 * `maxUploadBytes`, and stays inside `allowedUploadRoots` (or `process.cwd()`).
 */
export async function resolveSafeUploadPath(
  inputPath: string,
  config: ResolvedConfig,
): Promise<{ resolvedPath: string, sizeBytes: number }> {
  const trimmed = inputPath.trim()
  if (trimmed === '') {
    throw new Error('file_path must be a non-empty path')
  }

  let resolvedPath: string
  try {
    resolvedPath = await realpath(trimmed)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`cannot access upload file "${trimmed}": ${detail}`)
  }

  const info = await stat(resolvedPath)
  if (!info.isFile()) {
    throw new Error(`upload path "${trimmed}" is not a regular file`)
  }
  if (info.size > config.maxUploadBytes) {
    throw new Error(
      `upload file "${trimmed}" is ${info.size} bytes, exceeding maxUploadBytes (${config.maxUploadBytes})`,
    )
  }

  const configuredRoots = config.allowedUploadRoots.length > 0 ? config.allowedUploadRoots : [process.cwd()]
  const resolvedRoots = await Promise.all(configuredRoots.map(resolveRoot))
  if (!resolvedRoots.some(root => isWithinRoot(root, resolvedPath))) {
    throw new Error(
      `upload file "${resolvedPath}" is outside allowedUploadRoots (${resolvedRoots.join(', ')})`,
    )
  }

  return { resolvedPath, sizeBytes: info.size }
}
