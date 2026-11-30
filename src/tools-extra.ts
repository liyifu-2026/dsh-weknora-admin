/** v0.2 administration tools: chunks, tag updates/deletes, document deletes, and KB lifecycle. */

import type { ChunkingConfigInput, WeknoraAdminClient } from './client.ts'
import type { ResolvedConfig } from './config.ts'
import { APPROVAL_TIME_BUDGET_MS, approveDocumentChange } from './document-approval.ts'
import { assertKnowledgeBaseAllowed, resolveKnowledgeBaseId } from './guards.ts'
import type { RequestApproval, ToolDefinition } from './harness.ts'
import {
  CHUNK_SUMMARY_SCHEMA,
  KB_SUMMARY_SCHEMA,
  STRING_ARRAY,
  argRecord,
  formatChunkLine,
  formatKnowledgeBaseSummary,
  optionalBoolean,
  optionalIntArg,
  optionalPositiveInt,
  optionalString,
  optionalStringArray,
  projectChunk,
  projectKnowledgeBase,
  requiredConfirm,
  requiredString,
  text,
  type ChunkSummary,
  type KnowledgeBaseSummary,
} from './tools-common.ts'

async function verifyDocumentKbAllowed(
  client: WeknoraAdminClient,
  knowledgeId: string,
  config: ResolvedConfig,
  signal: AbortSignal,
): Promise<string> {
  const doc = await client.getDocument(knowledgeId, signal)
  assertKnowledgeBaseAllowed(doc.knowledge_base_id, config)
  return doc.knowledge_base_id
}

function buildChunkingConfig(args: unknown, toolName: string): ChunkingConfigInput | undefined {
  const chunkSize = optionalIntArg(args, 'chunk_size', 1, toolName)
  const chunkOverlap = optionalIntArg(args, 'chunk_overlap', 0, toolName)
  if (chunkSize === undefined && chunkOverlap === undefined) return undefined
  const cfg: ChunkingConfigInput = {}
  if (chunkSize !== undefined) cfg.chunk_size = chunkSize
  if (chunkOverlap !== undefined) cfg.chunk_overlap = chunkOverlap
  return cfg
}

export function createExtraTools(
  client: WeknoraAdminClient,
  config: ResolvedConfig,
  scopeNote: string,
  requestApproval?: RequestApproval,
): ToolDefinition[] {
  const prefix = config.toolPrefix
  const tools: ToolDefinition[] = []

  if (config.tools.deleteDocument) {
    const name = `${prefix}_delete_document`
    tools.push({
      name,
      description: `Delete 1 to 20 specified documents and their chunks and embeddings from one knowledge base. Requires the operator's approval in DSH.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['knowledge_ids'],
        properties: {
          knowledge_ids: { ...STRING_ARRAY, description: 'Document IDs to delete (1..20, must share one KB).' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'deleted_count', 'knowledge_ids', 'task_id', 'message'],
          properties: {
            knowledge_base_id: { type: 'string' },
            deleted_count: { type: 'integer' },
            knowledge_ids: STRING_ARRAY,
            task_id: { type: 'string' },
            message: { type: 'string' },
          },
        },
        render(_args, raw) {
          const val = raw as { knowledge_base_id: string, deleted_count: number, task_id: string }
          const taskInfo = val.task_id ? ` (task_id: ${val.task_id})` : ''
          return text(`Submitted deletion of ${val.deleted_count} document(s) in ${val.knowledge_base_id}${taskInfo}.`)
        },
      },
      timeoutMs: APPROVAL_TIME_BUDGET_MS + 4 * config.requestTimeoutMs,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const knowledgeIds = [...new Set(optionalStringArray(args, 'knowledge_ids', name) ?? [])]
        if (knowledgeIds.length === 0) {
          throw new Error(`${name}: "knowledge_ids" must contain at least one document ID`)
        }
        if (knowledgeIds.length > 20) {
          throw new Error(`${name}: "knowledge_ids" accepts at most 20 documents per call`)
        }
        const docs = await Promise.all(knowledgeIds.map(id => client.getDocument(id, exec.signal)))
        if (docs.some((doc, index) => doc.id !== knowledgeIds[index])) {
          throw new Error(`${name}: the returned documents do not match the requested targets`)
        }
        const firstDoc = docs[0]
        if (!firstDoc) throw new Error(`${name}: no documents found`)
        const kbId = firstDoc.knowledge_base_id
        assertKnowledgeBaseAllowed(kbId, config)
        for (const doc of docs) {
          if (doc.knowledge_base_id !== kbId) {
            throw new Error(
              `${name}: document "${doc.id}" belongs to "${doc.knowledge_base_id}", expected "${kbId}"`,
            )
          }
        }
        await approveDocumentChange(
          client, requestApproval, exec, name, [firstDoc, ...docs.slice(1)],
          `Delete ${docs.length} document(s), including their chunks and embeddings.`,
        )
        const res = knowledgeIds.length === 1
          ? await client.deleteDocument(knowledgeIds[0]!, exec.signal)
          : await client.batchDeleteDocuments(kbId, knowledgeIds, exec.signal)
        return {
          knowledge_base_id: kbId,
          deleted_count: knowledgeIds.length,
          knowledge_ids: knowledgeIds,
          task_id: res.taskId ?? '',
          message: res.message ?? '',
        }
      },
    })
  }

  if (config.tools.updateTag) {
    const name = `${prefix}_update_tag`
    tools.push({
      name,
      description: `Rename or restyle an existing tag in a WeKnora knowledge base.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['tag_id'],
        properties: {
          knowledge_base_id: { type: 'string', description: 'Target knowledge base ID (uses default if omitted).' },
          tag_id: { type: 'string', description: 'Tag UUID or integer seq_id.' },
          name: { type: 'string', description: 'New tag name.' },
          color: { type: 'string', description: 'New color.' },
          sort_order: { type: 'integer', description: 'New sort order.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'id', 'seq_id', 'name', 'color', 'sort_order'],
          properties: {
            knowledge_base_id: { type: 'string' },
            id: { type: 'string' },
            seq_id: { type: 'integer' },
            name: { type: 'string' },
            color: { type: 'string' },
            sort_order: { type: 'integer' },
          },
        },
        render(_args, raw) {
          const val = raw as { knowledge_base_id: string, id: string, name: string }
          return text(`Updated tag "${val.name}" (id: ${val.id}) in ${val.knowledge_base_id}.`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
        const tagId = requiredString(args, 'tag_id', name)
        const tagName = optionalString(args, 'name')
        const color = optionalString(args, 'color')
        const sortOrder = optionalIntArg(args, 'sort_order', Number.MIN_SAFE_INTEGER, name)
        if (tagName === undefined && color === undefined && sortOrder === undefined) {
          throw new Error(`${name}: provide at least one of "name", "color", or "sort_order"`)
        }
        const tag = await client.updateTag(kbId, tagId, { name: tagName, color, sortOrder }, exec.signal)
        return {
          knowledge_base_id: tag.knowledge_base_id ?? kbId,
          id: tag.id,
          seq_id: typeof tag.seq_id === 'number' ? tag.seq_id : 0,
          name: tag.name,
          color: tag.color ?? '',
          sort_order: typeof tag.sort_order === 'number' ? tag.sort_order : 0,
        }
      },
    })
  }

  if (config.tools.deleteTag) {
    const name = `${prefix}_delete_tag`
    tools.push({
      name,
      description: `Delete an unused knowledge base tag. Requires confirm: true. WeKnora rejects deletion while a document or FAQ entry references the tag.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['tag_id', 'confirm'],
        properties: {
          knowledge_base_id: { type: 'string', description: 'Target knowledge base ID (uses default if omitted).' },
          tag_id: { type: 'string', description: 'Tag UUID or integer seq_id.' },
          confirm: { type: 'boolean', description: 'Must be true to execute deletion.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['deleted', 'knowledge_base_id', 'tag_id'],
          properties: {
            deleted: { type: 'boolean' },
            knowledge_base_id: { type: 'string' },
            tag_id: { type: 'string' },
          },
        },
        render(_args, raw) {
          const val = raw as { knowledge_base_id: string, tag_id: string }
          return text(`Deleted tag ${val.tag_id} in ${val.knowledge_base_id}.`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        requiredConfirm(args, name)
        const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
        const tagId = requiredString(args, 'tag_id', name)
        await client.deleteTag(kbId, tagId, exec.signal)
        return { deleted: true, knowledge_base_id: kbId, tag_id: tagId }
      },
    })
  }

  if (config.tools.listChunks) {
    const name = `${prefix}_list_chunks`
    tools.push({
      name,
      description: `List parsed chunks of a document with revision and enabled state.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['knowledge_id'],
        properties: {
          knowledge_id: { type: 'string', description: 'Parent document ID.' },
          page: { type: 'integer', description: '1-based page number (default 1).' },
          page_size: { type: 'integer', description: 'Chunks per page (default 20, max 100).' },
          chunk_types: { ...STRING_ARRAY, description: 'Optional chunk_type filters (defaults to text on server).' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_id', 'total', 'page', 'page_size', 'chunks'],
          properties: {
            knowledge_id: { type: 'string' },
            total: { type: 'integer' },
            page: { type: 'integer' },
            page_size: { type: 'integer' },
            chunks: { type: 'array', items: CHUNK_SUMMARY_SCHEMA },
          },
        },
        render(_args, raw) {
          const val = raw as { knowledge_id: string, total: number, page: number, chunks: ChunkSummary[] }
          if (val.chunks.length === 0) return text(`No chunks found for ${val.knowledge_id}.`)
          const lines = val.chunks.map(formatChunkLine)
          return text(`Chunks for ${val.knowledge_id} (page ${val.page}, total ${val.total}):\n${lines.join('\n')}`)
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const knowledgeId = requiredString(args, 'knowledge_id', name)
        let fallbackKbId = ''
        if (config.allowedKnowledgeBaseIds.length > 0) {
          fallbackKbId = await verifyDocumentKbAllowed(client, knowledgeId, config, exec.signal)
        }
        const page = await client.listChunks(knowledgeId, {
          page: optionalPositiveInt(args, 'page', 1, 10_000),
          pageSize: optionalPositiveInt(args, 'page_size', 20, 100),
          chunkTypes: optionalStringArray(args, 'chunk_types', name),
        }, exec.signal)
        return {
          knowledge_id: knowledgeId,
          total: page.total,
          page: page.page,
          page_size: page.pageSize,
          chunks: page.items.map(chunk => projectChunk(chunk, fallbackKbId)),
        }
      },
    })
  }

  if (config.tools.getChunk) {
    const name = `${prefix}_get_chunk`
    tools.push({
      name,
      description: `Read full chunk content and content_revision before editing.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['chunk_id'],
        properties: {
          chunk_id: { type: 'string', description: 'Chunk ID.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['chunk'],
          properties: { chunk: CHUNK_SUMMARY_SCHEMA },
        },
        render(_args, raw) {
          const val = raw as { chunk: ChunkSummary }
          return text(
            `Chunk ${val.chunk.chunk_id} (knowledge_id: ${val.chunk.knowledge_id}, rev: ${val.chunk.content_revision}, enabled: ${val.chunk.is_enabled}):\n${val.chunk.content}`,
          )
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const chunkId = requiredString(args, 'chunk_id', name)
        const chunk = await client.getChunk(chunkId, exec.signal)
        let kbId = chunk.knowledge_base_id ?? ''
        if (config.allowedKnowledgeBaseIds.length > 0) {
          if (kbId !== '') {
            assertKnowledgeBaseAllowed(kbId, config)
          } else {
            kbId = await verifyDocumentKbAllowed(client, chunk.knowledge_id, config, exec.signal)
          }
        }
        return { chunk: projectChunk(chunk, kbId) }
      },
    })
  }

  if (config.tools.updateChunk) {
    const name = `${prefix}_update_chunk`
    tools.push({
      name,
      description: `Edit a chunk's content or toggle is_enabled with optimistic locking (pass content_revision from get_chunk as expected_revision).${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['knowledge_id', 'chunk_id', 'expected_revision'],
        properties: {
          knowledge_id: { type: 'string', description: 'Parent document ID.' },
          chunk_id: { type: 'string', description: 'Chunk ID.' },
          expected_revision: { type: 'integer', description: 'Current content_revision from get_chunk (409 on conflict).' },
          content: { type: 'string', description: 'Complete replacement content for the chunk.' },
          is_enabled: { type: 'boolean', description: 'Whether the chunk participates in retrieval.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['summary_status', 'chunk'],
          properties: {
            summary_status: { type: 'string' },
            chunk: CHUNK_SUMMARY_SCHEMA,
          },
        },
        render(_args, raw) {
          const val = raw as { chunk: ChunkSummary }
          return text(
            `Updated chunk ${val.chunk.chunk_id} to rev ${val.chunk.content_revision} (enabled: ${val.chunk.is_enabled}, index_status: ${val.chunk.index_status || 'unknown'}).`,
          )
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const knowledgeId = requiredString(args, 'knowledge_id', name)
        const chunkId = requiredString(args, 'chunk_id', name)
        const expectedRevision = optionalIntArg(args, 'expected_revision', 0, name)
        if (expectedRevision === undefined) {
          throw new Error(`${name}: "expected_revision" is required and must be an integer >= 0`)
        }
        const raw = argRecord(args)
        const content = typeof raw['content'] === 'string' ? raw['content'] : undefined
        const isEnabled = optionalBoolean(args, 'is_enabled')
        if (content === undefined && isEnabled === undefined) {
          throw new Error(`${name}: provide at least one of "content" or "is_enabled"`)
        }
        let fallbackKbId = ''
        if (config.allowedKnowledgeBaseIds.length > 0) {
          fallbackKbId = await verifyDocumentKbAllowed(client, knowledgeId, config, exec.signal)
        }
        const res = await client.updateChunk(knowledgeId, chunkId, {
          content,
          isEnabled,
          expectedRevision,
        }, exec.signal)
        return {
          summary_status: res.summaryStatus ?? '',
          chunk: projectChunk(res.chunk, fallbackKbId),
        }
      },
    })
  }

  if (config.tools.deleteChunk) {
    const name = `${prefix}_delete_chunk`
    tools.push({
      name,
      description: `DESTRUCTIVE: Delete a single chunk from a document. Requires confirm: true.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['knowledge_id', 'chunk_id', 'confirm'],
        properties: {
          knowledge_id: { type: 'string', description: 'Parent document ID.' },
          chunk_id: { type: 'string', description: 'Chunk ID to delete.' },
          confirm: { type: 'boolean', description: 'Must be true to execute deletion.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['deleted', 'knowledge_id', 'chunk_id'],
          properties: {
            deleted: { type: 'boolean' },
            knowledge_id: { type: 'string' },
            chunk_id: { type: 'string' },
          },
        },
        render(_args, raw) {
          const val = raw as { knowledge_id: string, chunk_id: string }
          return text(`Deleted chunk ${val.chunk_id} from ${val.knowledge_id}.`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        requiredConfirm(args, name)
        const knowledgeId = requiredString(args, 'knowledge_id', name)
        const chunkId = requiredString(args, 'chunk_id', name)
        if (config.allowedKnowledgeBaseIds.length > 0) {
          await verifyDocumentKbAllowed(client, knowledgeId, config, exec.signal)
        }
        await client.deleteChunk(knowledgeId, chunkId, exec.signal)
        return { deleted: true, knowledge_id: knowledgeId, chunk_id: chunkId }
      },
    })
  }

  if (config.tools.getKnowledgeBase) {
    const name = `${prefix}_get_knowledge_base`
    tools.push({
      name,
      description: `Inspect settings and counts of a WeKnora knowledge base. Note: KB-level chunk_count may lag or report 0; use list_chunks for exact per-document chunk counts.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          knowledge_base_id: { type: 'string', description: 'Target knowledge base ID (uses default if omitted).' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base'],
          properties: { knowledge_base: KB_SUMMARY_SCHEMA },
        },
        render(_args, raw) {
          const val = raw as { knowledge_base: KnowledgeBaseSummary }
          return text(formatKnowledgeBaseSummary(val.knowledge_base))
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
        const kb = await client.getKnowledgeBase(kbId, exec.signal)
        return { knowledge_base: projectKnowledgeBase(kb) }
      },
    })
  }

  if (config.tools.createKnowledgeBase) {
    const name = `${prefix}_create_knowledge_base`
    tools.push({
      name,
      description: 'Create a new WeKnora knowledge base (requires API key with manage_kbs capability).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          name: { type: 'string', description: 'Knowledge base name.' },
          description: { type: 'string', description: 'Optional description.' },
          type: { type: 'string', enum: ['document', 'faq', 'wiki'], description: 'Knowledge base type (default "document").' },
          embedding_model_id: { type: 'string', description: 'Optional embedding model ID.' },
          summary_model_id: { type: 'string', description: 'Optional summary model ID.' },
          chunk_size: { type: 'integer', description: 'Optional chunk size.' },
          chunk_overlap: { type: 'integer', description: 'Optional chunk overlap.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base'],
          properties: { knowledge_base: KB_SUMMARY_SCHEMA },
        },
        render(_args, raw) {
          const val = raw as { knowledge_base: KnowledgeBaseSummary }
          return text(`Created knowledge base: ${formatKnowledgeBaseSummary(val.knowledge_base)}`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const kbName = requiredString(args, 'name', name)
        const rawType = optionalString(args, 'type')
        const kbType = rawType === 'document' || rawType === 'faq' || rawType === 'wiki' ? rawType : undefined
        const kb = await client.createKnowledgeBase({
          name: kbName,
          description: optionalString(args, 'description'),
          type: kbType,
          embeddingModelId: optionalString(args, 'embedding_model_id'),
          summaryModelId: optionalString(args, 'summary_model_id'),
          chunkingConfig: buildChunkingConfig(args, name),
        }, exec.signal)
        return { knowledge_base: projectKnowledgeBase(kb) }
      },
    })
  }

  if (config.tools.updateKnowledgeBase) {
    const name = `${prefix}_update_knowledge_base`
    tools.push({
      name,
      description: `Update settings of an existing WeKnora knowledge base (requires manage_kbs capability). Omitted fields keep their current values: the client reads the knowledge base first and sends a full PUT body, because the server exposes PUT only and requires "name".${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          knowledge_base_id: { type: 'string', description: 'Target knowledge base ID (uses default if omitted).' },
          name: { type: 'string', description: 'New knowledge base name.' },
          description: { type: 'string', description: 'New description (empty string clears it).' },
          embedding_model_id: { type: 'string', description: 'Embedding model ID (only before documents exist).' },
          summary_model_id: { type: 'string', description: 'Summary model ID.' },
          chunk_size: { type: 'integer', description: 'Chunk size for future parses.' },
          chunk_overlap: { type: 'integer', description: 'Chunk overlap for future parses.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base'],
          properties: { knowledge_base: KB_SUMMARY_SCHEMA },
        },
        render(_args, raw) {
          const val = raw as { knowledge_base: KnowledgeBaseSummary }
          return text(`Updated knowledge base: ${formatKnowledgeBaseSummary(val.knowledge_base)}`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
        const raw = argRecord(args)
        const kbName = optionalString(args, 'name')
        const description = typeof raw['description'] === 'string' ? raw['description'] : undefined
        const embeddingModelId = optionalString(args, 'embedding_model_id')
        const summaryModelId = optionalString(args, 'summary_model_id')
        const chunkingConfig = buildChunkingConfig(args, name)
        if (
          kbName === undefined
          && description === undefined
          && embeddingModelId === undefined
          && summaryModelId === undefined
          && chunkingConfig === undefined
        ) {
          throw new Error(`${name}: provide at least one field to update`)
        }
        const kb = await client.updateKnowledgeBase(kbId, {
          name: kbName,
          description,
          embeddingModelId,
          summaryModelId,
          chunkingConfig,
        }, exec.signal)
        return { knowledge_base: projectKnowledgeBase(kb) }
      },
    })
  }

  if (config.tools.deleteKnowledgeBase) {
    const name = `${prefix}_delete_knowledge_base`
    tools.push({
      name,
      description: `DESTRUCTIVE: Permanently delete an entire knowledge base and all of its documents. Requires explicit knowledge_base_id and confirm_name matching the KB's exact name.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['knowledge_base_id', 'confirm_name'],
        properties: {
          knowledge_base_id: { type: 'string', description: 'Explicit knowledge base ID to delete (never uses default).' },
          confirm_name: { type: 'string', description: 'Exact name of the knowledge base as confirmation.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['deleted', 'knowledge_base_id', 'name'],
          properties: {
            deleted: { type: 'boolean' },
            knowledge_base_id: { type: 'string' },
            name: { type: 'string' },
          },
        },
        render(_args, raw) {
          const val = raw as { knowledge_base_id: string, name: string }
          return text(`Deleted knowledge base "${val.name}" (${val.knowledge_base_id}).`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const kbId = requiredString(args, 'knowledge_base_id', name)
        const confirmName = requiredString(args, 'confirm_name', name)
        assertKnowledgeBaseAllowed(kbId, config)
        const kb = await client.getKnowledgeBase(kbId, exec.signal)
        if (kb.name !== confirmName) {
          throw new Error(
            `${name}: confirm_name ${JSON.stringify(confirmName)} does not match knowledge base name ${JSON.stringify(kb.name)}`,
          )
        }
        await client.deleteKnowledgeBase(kbId, exec.signal)
        return { deleted: true, knowledge_base_id: kbId, name: kb.name }
      },
    })
  }

  return tools
}
