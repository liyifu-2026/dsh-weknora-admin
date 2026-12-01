/**
 * v0.7 operation tools: parse diagnostics, chunk preview, cross-KB move,
 * original-file downloads and folder organisation.
 */

import type { ChunkingConfigInput, KnowledgeRecord, WeknoraAdminClient } from './client.ts'
import type { ResolvedConfig } from './config.ts'
import { APPROVAL_TIME_BUDGET_MS, approveDocumentChange } from './document-approval.ts'
import { MAX_ORIGINAL_BYTES, safeDownloadName, saveDownload } from './file-download.ts'
import { assertKnowledgeBaseAllowed, resolveDownloadDirectory, resolveKnowledgeBaseId } from './guards.ts'
import type { JsonSchemaNode, RequestApproval, ToolDefinition, ToolRunContext } from './harness.ts'
import {
  KB_SUMMARY_SCHEMA,
  STRING_ARRAY,
  argRecord,
  formatKnowledgeBaseSummary,
  optionalBoolean,
  optionalIntArg,
  optionalString,
  optionalStringArray,
  projectKnowledgeBase,
  requiredString,
  text,
  type KnowledgeBaseSummary,
} from './tools-common.ts'

/** Upper bound for one batched operation; the server rejects larger payloads. */
const MAX_BATCH = 100
const MAX_DOWNLOAD_DOCUMENTS = 200
// The API limits the original files, so allow space for ZIP headers and compression overhead.
const MAX_ZIP_BYTES = MAX_ORIGINAL_BYTES + 32 * 1024 * 1024
const CHUNKING_STRATEGIES = ['auto', 'heading', 'heuristic', 'recursive', 'legacy']

/** Server payloads whose shape is owned by WeKnora, not by this plugin. */
const RAW_OBJECT_SCHEMA: JsonSchemaNode = { type: 'object', additionalProperties: true }

async function verifyDocumentKbAllowed(
  client: WeknoraAdminClient,
  knowledgeId: string,
  config: ResolvedConfig,
  signal: AbortSignal,
): Promise<KnowledgeRecord> {
  const doc = await client.getDocument(knowledgeId, signal)
  if (doc.id !== knowledgeId) throw new Error('Returned document does not match the requested ID')
  assertKnowledgeBaseAllowed(doc.knowledge_base_id, config)
  return doc
}

function uniqueIds(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function assertBatchSize(ids: readonly string[], toolName: string, limit = MAX_BATCH): void {
  if (ids.length === 0) throw new Error(`${toolName}: "knowledge_ids" must contain at least one document ID`)
  if (ids.length > limit) throw new Error(`${toolName}: "knowledge_ids" accepts at most ${limit} documents per call`)
}

interface MoveVerification {
  moved_ids: string[]
  still_in_source_ids: string[]
  unverified_ids: string[]
}

const MOVE_VERIFICATION_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['moved_ids', 'still_in_source_ids', 'unverified_ids'],
  properties: {
    moved_ids: STRING_ARRAY,
    still_in_source_ids: STRING_ARRAY,
    unverified_ids: STRING_ARRAY,
  },
}

function renderMoveVerification(verification: MoveVerification | undefined): string {
  if (!verification) return ''
  return `\nVerified at destination: ${verification.moved_ids.length}. `
    + `Still at source: ${verification.still_in_source_ids.join(', ') || 'none'}. `
    + `Unverified: ${verification.unverified_ids.join(', ') || 'none'}.`
}

function buildPreviewConfig(args: unknown, toolName: string): ChunkingConfigInput {
  const config: ChunkingConfigInput = {}
  for (const field of ['chunk_size', 'chunk_overlap', 'token_limit', 'parent_chunk_size', 'child_chunk_size'] as const) {
    const value = optionalIntArg(args, field, field === 'chunk_overlap' ? 0 : 1, toolName)
    if (value !== undefined) config[field] = value
  }
  const separators = argRecord(args)['separators']
  if (separators !== undefined) {
    if (!Array.isArray(separators) || separators.some(item => typeof item !== 'string')) {
      throw new Error(`${toolName}: "separators" must be an array of strings`)
    }
    config.separators = separators as string[]
  }
  const strategy = argRecord(args)['strategy']
  if (strategy !== undefined) {
    if (typeof strategy !== 'string' || !CHUNKING_STRATEGIES.includes(strategy)) {
      throw new Error(`${toolName}: invalid chunking strategy`)
    }
    config['strategy'] = strategy
  }
  const languages = optionalStringArray(args, 'languages', toolName)
  if (languages !== undefined) config['languages'] = languages
  const parentChild = optionalBoolean(args, 'enable_parent_child')
  if (parentChild !== undefined) config['enable_parent_child'] = parentChild
  return config
}

function renderJson(value: unknown): ReturnType<typeof text> {
  const body = JSON.stringify(value, null, 2)
  return text(body.length > 8_000 ? `${body.slice(0, 8_000)}\n(payload truncated for display)` : body)
}

export function createOperationTools(
  client: WeknoraAdminClient,
  config: ResolvedConfig,
  requestApproval?: RequestApproval,
): ToolDefinition[] {
  const prefix = config.toolPrefix
  const tools: ToolDefinition[] = []

  async function listAllowedMoveTargets(sourceId: string, signal: AbortSignal) {
    const targets = await client.listMoveTargets(sourceId, signal)
    return targets.filter(kb => config.allowedKnowledgeBaseIds.length === 0 || config.allowedKnowledgeBaseIds.includes(kb.id))
  }

  async function readMoveProgress(
    taskId: string, signal: AbortSignal, expected?: { source: string, target: string },
  ) {
    const progress = await client.getMoveProgress(taskId, signal)
    if (!progress.source_kb_id || !progress.target_kb_id
      || (expected !== undefined && (progress.source_kb_id !== expected.source || progress.target_kb_id !== expected.target))) {
      throw new Error('Move progress did not identify the expected source and target knowledge bases')
    }
    assertKnowledgeBaseAllowed(progress.source_kb_id, config)
    assertKnowledgeBaseAllowed(progress.target_kb_id, config)
    return progress
  }

  async function verifyMove(ids: string[], sourceId: string, targetId: string, signal: AbortSignal): Promise<MoveVerification> {
    const verification: MoveVerification = { moved_ids: [], still_in_source_ids: [], unverified_ids: [] }
    for (let offset = 0; offset < ids.length; offset += 10) {
      const batch = ids.slice(offset, offset + 10)
      const results = await Promise.allSettled(batch.map(id => client.getDocument(id, signal)))
      signal.throwIfAborted()
      for (const [index, id] of batch.entries()) {
        const result = results[index]
        const doc = result?.status === 'fulfilled' ? result.value : undefined
        if (doc?.id === id && doc.knowledge_base_id === targetId) verification.moved_ids.push(id)
        else if (doc?.id === id && doc.knowledge_base_id === sourceId) verification.still_in_source_ids.push(id)
        else verification.unverified_ids.push(id)
      }
    }
    return verification
  }

  if (config.tools.getDocumentStages) {
    const name = `${prefix}_get_document_stages`
    tools.push({
      name,
      description:
        'Read the parse pipeline stages of one document to diagnose a failed, partial or stuck parse. '
        + 'Omit "attempt" to inspect the latest attempt.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['knowledge_id'],
        properties: {
          knowledge_id: { type: 'string', description: 'Document ID.' },
          attempt: { type: 'integer', description: 'Parse attempt number; omit for the latest attempt.' },
        },
      },
      output: { schema: RAW_OBJECT_SCHEMA, render(_args, raw) { return renderJson(raw) } },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const knowledgeId = requiredString(args, 'knowledge_id', name)
        const attempt = optionalIntArg(args, 'attempt', 0, name)
        await verifyDocumentKbAllowed(client, knowledgeId, config, exec.signal)
        return client.getDocumentStages(knowledgeId, attempt, exec.signal)
      },
    })
  }

  if (config.tools.chunkerPreview) {
    const name = `${prefix}_chunker_preview`
    tools.push({
      name,
      description:
        'Preview how the server would split a text sample into chunks before uploading or reparsing a document. '
        + 'Answering this does not touch any knowledge base.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string', description: 'Text sample to split.' },
          chunk_size: { type: 'integer', description: 'Chunk size to test (defaults to the server default).' },
          chunk_overlap: { type: 'integer', description: 'Chunk overlap to test.' },
          separators: { ...STRING_ARRAY, description: 'Separator precedence list, for example ["\\n## ", "\\n", "。"]' },
          strategy: { type: 'string', enum: CHUNKING_STRATEGIES },
          token_limit: { type: 'integer', description: 'Maximum tokens per chunk.' },
          languages: { ...STRING_ARRAY, description: 'Language hints.' },
          enable_parent_child: { type: 'boolean', description: 'Preview the child chunks used for retrieval.' },
          parent_chunk_size: { type: 'integer' },
          child_chunk_size: { type: 'integer' },
        },
      },
      output: { schema: RAW_OBJECT_SCHEMA, render(_args, raw) { return renderJson(raw) } },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const sample = argRecord(args)['text']
        if (typeof sample !== 'string' || sample.trim() === '') {
          throw new Error(`${name}: "text" must be a non-empty sample`)
        }
        return client.previewChunks(sample, buildPreviewConfig(args, name), exec.signal)
      },
    })
  }

  if (config.tools.moveDocuments) {
    {
      const name = `${prefix}_list_move_targets`
      tools.push({
        name,
        description:
          'List the knowledge bases that documents of this base can be moved into. '
          + 'Only same-type bases with a compatible embedding model are valid targets.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            knowledge_base_id: { type: 'string', description: 'Source knowledge base ID (uses default if omitted).' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['source_knowledge_base_id', 'count', 'targets'],
            properties: {
              source_knowledge_base_id: { type: 'string' },
              count: { type: 'integer' },
              targets: { type: 'array', items: KB_SUMMARY_SCHEMA },
            },
          },
          render(_args, raw) {
            const value = raw as { source_knowledge_base_id: string, targets: KnowledgeBaseSummary[] }
            if (value.targets.length === 0) {
              return text(`No valid move target for ${value.source_knowledge_base_id}.`)
            }
            return text(
              `Move targets for ${value.source_knowledge_base_id} (${value.targets.length}):\n`
              + value.targets.map(formatKnowledgeBaseSummary).join('\n'),
            )
          },
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
          assertKnowledgeBaseAllowed(kbId, config)
          const targets = await listAllowedMoveTargets(kbId, exec.signal)
          return {
            source_knowledge_base_id: kbId,
            count: targets.length,
            targets: targets.map(projectKnowledgeBase),
          }
        },
      })
    }

    {
      const name = `${prefix}_get_move_progress`
      tools.push({
        name,
        description: 'Read the progress of a submitted cross-knowledge-base move task.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['task_id'],
          properties: {
            task_id: { type: 'string', description: 'Task ID returned by move_documents.' },
            knowledge_ids: { ...STRING_ARRAY, description: 'Original requested document IDs to verify after the task finishes.' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['task_id', 'status', 'source_kb_id', 'target_kb_id', 'failed'],
            properties: {
              task_id: { type: 'string' },
              status: { type: 'string' },
              source_kb_id: { type: 'string' },
              target_kb_id: { type: 'string' },
              failed: { type: 'integer' },
              progress: RAW_OBJECT_SCHEMA,
              verification: MOVE_VERIFICATION_SCHEMA,
            },
          },
          render(_args, raw) {
            const value = raw as { task_id: string, status: string, source_kb_id: string, target_kb_id: string, failed: number, verification?: MoveVerification }
            return text(
              `Move ${value.task_id}: ${value.status} (${value.source_kb_id} -> ${value.target_kb_id}, failed: ${value.failed})`
              + renderMoveVerification(value.verification),
            )
          },
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const taskId = requiredString(args, 'task_id', name)
          const ids = optionalStringArray(args, 'knowledge_ids', name)
          if (ids !== undefined) assertBatchSize(uniqueIds(ids), name)
          const progress = await readMoveProgress(taskId, exec.signal)
          const finished = progress.status === 'completed' || progress.status === 'failed'
          return {
            task_id: taskId,
            status: progress.status,
            source_kb_id: progress.source_kb_id,
            target_kb_id: progress.target_kb_id,
            failed: progress.failed,
            progress,
            ...(ids && finished ? {
              verification: await verifyMove(uniqueIds(ids), progress.source_kb_id, progress.target_kb_id, exec.signal),
            } : {}),
          }
        },
      })
    }

    {
      const name = `${prefix}_move_documents`
      tools.push({
        name,
        description:
          `Move 1 to ${MAX_BATCH} documents into another knowledge base (async task). `
          + 'Requires the operator\'s approval in DSH. The source and target bases must share the same embedding model; '
          + 'call list_move_targets first when unsure. Moved documents reuse their existing vectors.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_ids', 'target_knowledge_base_id'],
          properties: {
            knowledge_ids: { ...STRING_ARRAY, description: `Document IDs to move (1..${MAX_BATCH}, all from one base).` },
            target_knowledge_base_id: { type: 'string', description: 'Destination knowledge base ID.' },
            wait: { type: 'boolean', description: 'Wait for the move task to finish (default true).' },
          },
        },
        timeoutMs: APPROVAL_TIME_BUDGET_MS + 4 * config.requestTimeoutMs + config.pollTimeoutMs,
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
              required: ['task_id', 'source_kb_id', 'target_kb_id', 'requested', 'knowledge_ids'],
            properties: {
              task_id: { type: 'string' },
              source_kb_id: { type: 'string' },
              target_kb_id: { type: 'string' },
              requested: { type: 'integer' },
              knowledge_ids: STRING_ARRAY,
              status: { type: 'string' },
              failed: { type: 'integer' },
              polling_error: { type: 'string' },
              verification: MOVE_VERIFICATION_SCHEMA,
            },
          },
          render(_args, raw) {
            const value = raw as {
              task_id: string, source_kb_id: string, target_kb_id: string, requested: number,
              status?: string, failed?: number, polling_error?: string, verification?: MoveVerification,
            }
            const outcome = value.status === undefined
              ? 'submitted'
              : `${value.status}${value.failed ? `, failed: ${value.failed}` : ''}`
            return text(
              `Move ${value.requested} document(s) ${value.source_kb_id} -> ${value.target_kb_id}: ${outcome} (task_id: ${value.task_id})`
              + renderMoveVerification(value.verification)
              + (value.polling_error ? `\nSubmitted, but progress could not be read. Use get_move_progress. ${value.polling_error}` : ''),
            )
          },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const knowledgeIds = uniqueIds(optionalStringArray(args, 'knowledge_ids', name) ?? [])
          assertBatchSize(knowledgeIds, name)
          const targetKbId = requiredString(args, 'target_knowledge_base_id', name)
          assertKnowledgeBaseAllowed(targetKbId, config)

          const docs = await Promise.all(knowledgeIds.map(id => client.getDocument(id, exec.signal)))
          const first = docs[0]
          if (first === undefined) throw new Error(`${name}: no documents found`)
          const sourceKbId = first.knowledge_base_id
          assertKnowledgeBaseAllowed(sourceKbId, config)
          for (const [index, doc] of docs.entries()) {
            const expectedId = knowledgeIds[index]
            if (expectedId === undefined || doc.id !== expectedId) {
              throw new Error(`${name}: the returned documents do not match the requested targets`)
            }
            if (doc.knowledge_base_id !== sourceKbId) {
              throw new Error(
                `${name}: document "${doc.id}" belongs to "${doc.knowledge_base_id}", expected "${sourceKbId}"`,
              )
            }
          }
          if (sourceKbId === targetKbId) {
            throw new Error(`${name}: the target knowledge base must differ from the source`)
          }

          const targets = await listAllowedMoveTargets(sourceKbId, exec.signal)
          const target = targets.find(kb => kb.id === targetKbId)
          if (!target) {
            const available = targets.map(kb => `${kb.name || kb.id} (${kb.id})`).join(', ') || 'none'
            throw new Error(`${name}: "${targetKbId}" is not a valid move target for "${sourceKbId}". Valid targets: ${available}`)
          }

          await approveDocumentChange(
            client,
            requestApproval,
            exec,
            name,
            [first, ...docs.slice(1)],
            `Move ${docs.length} document(s) into ${JSON.stringify(target.name || targetKbId)} (${targetKbId}). `
            + 'The documents leave the source base and stop being retrievable there.',
          )

          const { task_id: taskId } = await client.submitMove(sourceKbId, targetKbId, knowledgeIds, exec.signal)
          const result: Record<string, unknown> = {
            task_id: taskId,
            source_kb_id: sourceKbId,
            target_kb_id: targetKbId,
            requested: knowledgeIds.length,
            knowledge_ids: knowledgeIds,
          }
          if (optionalBoolean(args, 'wait') !== false) {
            try {
              const progress = await client.waitForTask(
                signal => readMoveProgress(taskId, signal, { source: sourceKbId, target: targetKbId }), exec.signal,
              )
              if (progress !== undefined) {
                result['status'] = progress.status
                result['failed'] = progress.failed
                if (progress.status === 'completed' || progress.status === 'failed') {
                  result['verification'] = await verifyMove(knowledgeIds, sourceKbId, targetKbId, exec.signal)
                }
              }
            } catch (error) {
              exec.signal.throwIfAborted()
              result['polling_error'] = error instanceof Error ? error.message : String(error)
            }
          }
          return result
        },
      })
    }
  }

  if (config.tools.downloadDocuments) {
    {
      const name = `${prefix}_download_document`
      tools.push({
        name,
        description:
          'Download the original file of one document into a directory inside the session workspace. '
          + 'Never overwrites an existing file: a colliding name fails instead.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_id'],
          properties: {
            knowledge_id: { type: 'string', description: 'Document ID.' },
            dir: { type: 'string', description: 'Existing directory inside the session workspace (default ".").' },
            file_name: { type: 'string', description: 'Optional file name override.' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['knowledge_id', 'path', 'bytes'],
            properties: {
              knowledge_id: { type: 'string' },
              path: { type: 'string' },
              bytes: { type: 'integer' },
            },
          },
          render(_args, raw) {
            const value = raw as { path: string, bytes: number }
            return text(`Saved ${value.bytes} bytes to ${value.path}`)
          },
        },
        timeoutMs: 4 * config.uploadTimeoutMs,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const knowledgeId = requiredString(args, 'knowledge_id', name)
          const doc = await verifyDocumentKbAllowed(client, knowledgeId, config, exec.signal)
          const directory = await resolveDownloadDirectory(optionalString(args, 'dir') ?? '.', sessionCwd(exec))
          const requested = optionalString(args, 'file_name')
          const fallback = doc.file_name || doc.title || knowledgeId
          const saved = await saveDownload(
            () => client.openDocument(knowledgeId, exec.signal),
            directory,
            safeDownloadName(requested ?? fallback),
            'application/octet-stream',
            MAX_ORIGINAL_BYTES,
            exec.signal,
          )
          return { knowledge_id: knowledgeId, path: saved.path, bytes: saved.bytes }
        },
      })
    }

    {
      const name = `${prefix}_download_documents`
      tools.push({
        name,
        description:
          `Download 1 to ${MAX_DOWNLOAD_DOCUMENTS} original files from one knowledge base as a ZIP archive into the session workspace. `
          + 'Reports any documents that have no stored original (for example URL imports).',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'knowledge_ids'],
          properties: {
            knowledge_base_id: { type: 'string', description: 'Knowledge base the documents belong to.' },
            knowledge_ids: { ...STRING_ARRAY, description: `Document IDs to export (1..${MAX_DOWNLOAD_DOCUMENTS}).` },
            dir: { type: 'string', description: 'Existing directory inside the session workspace (default ".").' },
            file_name: { type: 'string', description: 'Optional ZIP file name override.' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['knowledge_base_id', 'requested', 'downloaded_ids', 'skipped_ids', 'path', 'bytes'],
            properties: {
              knowledge_base_id: { type: 'string' },
              requested: { type: 'integer' },
              downloaded_ids: STRING_ARRAY,
              skipped_ids: STRING_ARRAY,
              path: { type: 'string' },
              bytes: { type: 'integer' },
            },
          },
          render(_args, raw) {
            const value = raw as { downloaded_ids: string[], skipped_ids: string[], path: string, bytes: number }
            const skipped = value.skipped_ids.length ? `\nNo original file: ${value.skipped_ids.join(', ')}` : ''
            return text(`Saved ${value.downloaded_ids.length} document(s) (${value.bytes} bytes) to ${value.path}${skipped}`)
          },
        },
        timeoutMs: 4 * config.uploadTimeoutMs,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const kbId = requiredString(args, 'knowledge_base_id', name)
          assertKnowledgeBaseAllowed(kbId, config)
          const knowledgeIds = uniqueIds(optionalStringArray(args, 'knowledge_ids', name) ?? [])
          assertBatchSize(knowledgeIds, name, MAX_DOWNLOAD_DOCUMENTS)
          const directory = await resolveDownloadDirectory(optionalString(args, 'dir') ?? '.', sessionCwd(exec))
          const downloadedIds: string[] = []
          const skippedIds: string[] = []
          for (let offset = 0; offset < knowledgeIds.length; offset += 10) {
            const docs = await Promise.all(knowledgeIds.slice(offset, offset + 10)
              .map(id => verifyDocumentKbAllowed(client, id, config, exec.signal)))
            for (const doc of docs) {
              if (doc.knowledge_base_id !== kbId) {
                throw new Error(`${name}: document "${doc.id}" does not belong to "${kbId}"`)
              }
              if (typeof doc.file_path !== 'string') {
                throw new Error(`${name}: WeKnora did not report original-file availability for "${doc.id}"`)
              }
              if (doc.file_path.trim()) downloadedIds.push(doc.id)
              else skippedIds.push(doc.id)
            }
          }
          if (downloadedIds.length === 0) {
            throw new Error(`${name}: no stored original files for ${skippedIds.join(', ')}`)
          }
          const requested = optionalString(args, 'file_name')
          const fallback = requested ?? `knowledge-files-${kbId.slice(0, 8)}.zip`
          const saved = await saveDownload(
            () => client.openDocumentsArchive(kbId, downloadedIds, exec.signal),
            directory,
            safeDownloadName(fallback),
            'application/zip',
            MAX_ZIP_BYTES,
            exec.signal,
          )
          return {
            knowledge_base_id: kbId, requested: knowledgeIds.length, downloaded_ids: downloadedIds,
            skipped_ids: skippedIds, path: saved.path, bytes: saved.bytes,
          }
        },
      })
    }
  }

  if (config.tools.listFolders) {
    const name = `${prefix}_list_folders`
    tools.push({
      name,
      description: 'Read the folder tree of a document knowledge base.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          knowledge_base_id: { type: 'string', description: 'Knowledge base ID (uses default if omitted).' },
        },
      },
      output: { schema: RAW_OBJECT_SCHEMA, render(_args, raw) { return renderJson(raw) } },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
        assertKnowledgeBaseAllowed(kbId, config)
        return client.listFolders(kbId, exec.signal)
      },
    })
  }

  if (config.tools.moveDocumentsToFolder) {
    const name = `${prefix}_move_documents_to_folder`
    tools.push({
      name,
      description:
        `Move 1 to ${MAX_BATCH} documents into a folder of the same knowledge base. `
        + 'An empty folder_path moves them back to the root. Folders are created implicitly.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['knowledge_base_id', 'knowledge_ids', 'folder_path'],
        properties: {
          knowledge_base_id: { type: 'string', description: 'Knowledge base ID.' },
          knowledge_ids: { ...STRING_ARRAY, description: `Document IDs to move (1..${MAX_BATCH}).` },
          folder_path: { type: 'string', description: 'Target folder path relative to the base root; "" for the root.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'moved', 'folder_path'],
          properties: {
            knowledge_base_id: { type: 'string' },
            moved: { type: 'integer' },
            folder_path: { type: 'string' },
          },
        },
        render(_args, raw) {
          const value = raw as { moved: number, folder_path: string, knowledge_base_id: string }
          return text(`Moved ${value.moved} document(s) to "${value.folder_path || '/'}" in ${value.knowledge_base_id}.`)
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const kbId = requiredString(args, 'knowledge_base_id', name)
        assertKnowledgeBaseAllowed(kbId, config)
        const knowledgeIds = uniqueIds(optionalStringArray(args, 'knowledge_ids', name) ?? [])
        assertBatchSize(knowledgeIds, name)
        for (const id of knowledgeIds) {
          const doc = await client.getDocument(id, exec.signal)
          if (doc.knowledge_base_id !== kbId) {
            throw new Error(`${name}: document "${id}" belongs to "${doc.knowledge_base_id}", expected "${kbId}"`)
          }
        }
        const folderPath = typeof argRecord(args)['folder_path'] === 'string' ? String(argRecord(args)['folder_path']) : undefined
        if (folderPath === undefined) throw new Error(`${name}: "folder_path" is required (use "" for the root)`)
        await client.moveDocumentsToFolder(kbId, knowledgeIds, folderPath, exec.signal)
        return { knowledge_base_id: kbId, moved: knowledgeIds.length, folder_path: folderPath }
      },
    })
  }

  return tools
}

function sessionCwd(exec: ToolRunContext): string | undefined {
  return exec.agent?.session?.header?.cwd
}
