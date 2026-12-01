/** Model-facing write/admin tools contributed to `ctx.tools` and MCP `tools/list`. */

import path from 'node:path'
import type { KnowledgeRecord, SearchResultRecord, WeknoraAdminClient } from './client.ts'
import type { ResolvedConfig } from './config.ts'
import { APPROVAL_TIME_BUDGET_MS, approveDocumentChange } from './document-approval.ts'
import {
  assertKnowledgeBaseAllowed,
  assertSafeImportUrl,
  resolveKnowledgeBaseId,
  resolveSafeUploadPath,
} from './guards.ts'
import type { JsonSchemaNode, RequestApproval, ToolDefinition } from './harness.ts'
import {
  DOCUMENT_SUMMARY_SCHEMA,
  KB_SUMMARY_SCHEMA,
  STRING_ARRAY,
  argRecord,
  formatDocumentLine,
  formatKnowledgeBaseSummary,
  optionalBoolean,
  optionalPositiveInt,
  optionalString,
  optionalStringArray,
  optionalStringMap,
  projectDocument,
  projectKnowledgeBase,
  requiredString,
  text,
  type DocumentSummary,
  type KnowledgeBaseSummary,
} from './tools-common.ts'
import { createExtraTools } from './tools-extra.ts'
import { createOperationTools } from './tools-operations.ts'
import { createFaqTools } from './tools-faq.ts'

export interface ToolAnnotations {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

interface TagSummary {
  id: string
  seq_id: number
  name: string
  color: string
  knowledge_count: number
}

const INGESTION_OUTPUT_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'duplicate', 'timed_out', 'message', 'document'],
  properties: {
    action: { type: 'string' },
    duplicate: { type: 'boolean' },
    timed_out: { type: 'boolean' },
    message: { type: 'string' },
    document: DOCUMENT_SUMMARY_SCHEMA,
  },
}

const READ_ONLY_SUFFIXES = new Set([
  'list_knowledge_bases',
  'search',
  'list_documents',
  'get_document',
  'list_tags',
  'list_chunks',
  'get_chunk',
  'get_knowledge_base',
  'get_document_stages',
  'chunker_preview',
  'list_move_targets',
  'get_move_progress',
  'list_folders',
  'list_faq_entries',
  'get_faq_entry',
  'search_faq',
  'get_faq_import_progress',
])

const DESTRUCTIVE_SUFFIXES = new Set([
  'reparse_document',
  'delete_document',
  'delete_chunk',
  'delete_tag',
  'delete_knowledge_base',
  'move_documents',
  'update_faq_entry',
  'delete_faq_entry',
  'import_faq_entries',
])

const IDEMPOTENT_WRITE_SUFFIXES = new Set([
  'set_document_tags',
  'update_tag',
  'update_chunk',
  'update_knowledge_base',
  'move_documents_to_folder',
])

/**
 * Tools that only write a local file: they never change the knowledge base, but
 * the write itself is not idempotent (a colliding name fails instead).
 */
const LOCAL_WRITE_SUFFIXES = new Set([
  'download_document',
  'download_documents',
  'export_faq_entries',
])

/** Return MCP tool behavioral annotations for a registered tool name. */
export function getToolAnnotations(toolName: string, toolPrefix: string): ToolAnnotations {
  const prefix = `${toolPrefix}_`
  const suffix = toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName
  if (READ_ONLY_SUFFIXES.has(suffix)) {
    return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }
  if (DESTRUCTIVE_SUFFIXES.has(suffix)) {
    return { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  }
  if (LOCAL_WRITE_SUFFIXES.has(suffix)) {
    return { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }
  return {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: IDEMPOTENT_WRITE_SUFFIXES.has(suffix),
    openWorldHint: true,
  }
}

async function resolveAfterIngestion(
  client: WeknoraAdminClient,
  doc: KnowledgeRecord,
  wait: boolean,
  duplicate: boolean,
  timeoutMsArg: number | undefined,
  signal: AbortSignal,
): Promise<{ document: DocumentSummary, timedOut: boolean }> {
  if (!wait || duplicate) {
    return { document: projectDocument(doc), timedOut: false }
  }
  const polled = await client.waitForDocument(doc.id, { timeoutMs: timeoutMsArg }, signal)
  return { document: projectDocument(polled.document), timedOut: polled.timedOut }
}

function renderIngestionOutcome(value: {
  action: string
  duplicate: boolean
  timed_out: boolean
  message: string
  document: DocumentSummary
}): string {
  const statusNote = value.duplicate
    ? 'duplicate (existing document returned)'
    : value.timed_out
      ? `still processing after wait timeout (current status: ${value.document.parse_status})`
      : `parse_status: ${value.document.parse_status || 'unknown'}`
  const header = `${value.action}: ${statusNote}${value.message ? ` — ${value.message}` : ''}`
  return `${header}\n${formatDocumentLine(value.document)}`
}

function clipText(value: string, maxChars: number): { text: string, truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false }
  return { text: `${value.slice(0, maxChars)}…`, truncated: true }
}

function searchDocumentLabel(hit: SearchResultRecord): string {
  const title = typeof hit.knowledge_title === 'string' ? hit.knowledge_title.trim() : ''
  if (title !== '') return title
  const filename = typeof hit.knowledge_filename === 'string' ? hit.knowledge_filename.trim() : ''
  if (filename !== '') return filename
  const id = typeof hit.knowledge_id === 'string' ? hit.knowledge_id.trim() : ''
  return id !== '' ? id : '(untitled)'
}

interface SearchHitSummary {
  rank: number
  chunk_id: string
  knowledge_id: string
  document: string
  chunk_index: number
  score: number
  content: string
  truncated: boolean
}

/** Build the configured DSH / MCP admin and ingestion tools. */
export function createTools(
  client: WeknoraAdminClient,
  config: ResolvedConfig,
  requestApproval?: RequestApproval,
): ToolDefinition[] {
  const prefix = config.toolPrefix
  const scopeNote = config.allowedKnowledgeBaseIds.length > 0
    ? ` Restricted to knowledge base(s): ${config.allowedKnowledgeBaseIds.join(', ')}.`
    : ''
  const tools: ToolDefinition[] = []

  if (config.tools.listKnowledgeBases) {
    const name = `${prefix}_list_knowledge_bases`
    tools.push({
      name,
      description: `List visible WeKnora knowledge bases with IDs, types, chunking settings, and counts.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['count', 'knowledge_bases'],
          properties: {
            count: { type: 'integer' },
            knowledge_bases: { type: 'array', items: KB_SUMMARY_SCHEMA },
          },
        },
        render(_args, raw) {
          const val = raw as { count: number, knowledge_bases: KnowledgeBaseSummary[] }
          if (val.count === 0) return text('No knowledge base is available to this WeKnora credential.')
          return text(`${val.count} knowledge base(s):\n${val.knowledge_bases.map(formatKnowledgeBaseSummary).join('\n')}`)
        },
      },
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        const bases = await client.listKnowledgeBases(exec.signal)
        const allowedSet = config.allowedKnowledgeBaseIds.length > 0
          ? new Set(config.allowedKnowledgeBaseIds)
          : undefined
        const filtered = allowedSet ? bases.filter(kb => allowedSet.has(kb.id)) : bases
        return {
          count: filtered.length,
          knowledge_bases: filtered.map(projectKnowledgeBase),
        }
      },
    })
  }

  if (config.tools.search) {
    const name = `${prefix}_search`
    tools.push({
      name,
      description: `Hybrid (vector + keyword) retrieval returning verbatim passages, scores, and chunk/knowledge IDs for recall verification.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Natural-language query or exact term to search.' },
          knowledge_base_ids: { ...STRING_ARRAY, description: 'Optional KB IDs to search (defaults to defaultKnowledgeBaseId, allowedKnowledgeBaseIds, or all visible KBs).' },
          knowledge_ids: { ...STRING_ARRAY, description: 'Search only these documents when no KB IDs are passed. KB and document scopes are combined as a union.' },
          tag_ids: { ...STRING_ARRAY, description: 'Match any of these document tags. Requires exactly one explicit knowledge_base_ids entry and no knowledge_ids.' },
          max_results: { type: 'integer', description: 'Maximum hits to return (default 8, max 20).' },
          max_chunk_chars: { type: 'integer', description: 'Maximum characters per passage (default 1200, max 4000).' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['query', 'knowledge_base_ids', 'count', 'results'],
          properties: {
            query: { type: 'string' },
            knowledge_base_ids: STRING_ARRAY,
            tag_ids: STRING_ARRAY,
            meta: { type: 'object', properties: { rerank: { type: 'object', additionalProperties: true } } },
            count: { type: 'integer' },
            results: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['rank', 'chunk_id', 'knowledge_id', 'document', 'chunk_index', 'score', 'content', 'truncated'],
                properties: {
                  rank: { type: 'integer' },
                  chunk_id: { type: 'string' },
                  knowledge_id: { type: 'string' },
                  document: { type: 'string' },
                  chunk_index: { type: 'integer' },
                  score: { type: 'number' },
                  content: { type: 'string' },
                  truncated: { type: 'boolean' },
                },
              },
            },
          },
        },
        render(_args, raw) {
          const val = raw as {
            query: string, knowledge_base_ids: string[], tag_ids?: string[], count: number,
            results: SearchHitSummary[], meta?: { rerank: Record<string, unknown> },
          }
          const range = val.knowledge_base_ids.length > 0
            ? val.knowledge_base_ids.join(', ')
            : 'document filter'
          const scopeLabel = val.tag_ids ? `${range}; tags (OR): ${val.tag_ids.join(', ')}` : range
          const diagnostics = val.meta ? `\nRerank: ${JSON.stringify(val.meta.rerank)}` : ''
          if (val.count === 0) {
            return text(`No passages matched "${val.query}" (searched: ${scopeLabel}).${diagnostics}`)
          }
          const blocks = val.results.map(hit =>
            `[${hit.rank}] ${hit.document} · score ${hit.score.toFixed(3)} · chunk #${hit.chunk_index} · knowledge_id: ${hit.knowledge_id} · chunk_id: ${hit.chunk_id}\n`
            + `${hit.content}${hit.truncated ? '\n(passage truncated)' : ''}`,
          )
          return text(`${val.count} passage(s) for "${val.query}" (searched: ${scopeLabel}):${diagnostics}\n\n${blocks.join('\n\n')}`)
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const query = requiredString(args, 'query', name)
        const requestedKbIds = [...new Set(optionalStringArray(args, 'knowledge_base_ids', name) ?? [])]
        for (const kbId of requestedKbIds) {
          assertKnowledgeBaseAllowed(kbId, config)
        }
        const knowledgeIds = [...new Set(optionalStringArray(args, 'knowledge_ids', name) ?? [])]
        const tags = optionalStringArray(args, 'tag_ids', name)
        const tagIds = tags === undefined ? undefined : [...new Set(tags)]
        if (tagIds !== undefined && (tagIds.length === 0 || requestedKbIds.length !== 1 || knowledgeIds.length > 0)) {
          throw new Error(`${name}: tag_ids requires a non-empty list, one explicit knowledge_base_ids entry, and no knowledge_ids`)
        }
        if (knowledgeIds.length > 0 && config.allowedKnowledgeBaseIds.length > 0) {
          const docs = await Promise.all(knowledgeIds.map(id => client.getDocument(id, exec.signal)))
          for (const doc of docs) {
            assertKnowledgeBaseAllowed(doc.knowledge_base_id, config)
          }
        }

        let knowledgeBaseIds = requestedKbIds
        if (knowledgeBaseIds.length === 0 && knowledgeIds.length === 0) {
          if (config.defaultKnowledgeBaseId !== undefined) {
            assertKnowledgeBaseAllowed(config.defaultKnowledgeBaseId, config)
            knowledgeBaseIds = [config.defaultKnowledgeBaseId]
          } else if (config.allowedKnowledgeBaseIds.length > 0) {
            knowledgeBaseIds = [...config.allowedKnowledgeBaseIds]
          } else {
            const bases = await client.listKnowledgeBases(exec.signal)
            knowledgeBaseIds = bases.map(kb => kb.id).filter(Boolean)
            if (knowledgeBaseIds.length === 0) {
              throw new Error(`${name}: no knowledge base is visible to this API key`)
            }
          }
        }

        const maxResults = optionalPositiveInt(args, 'max_results', 8, 20)
        const maxChunkChars = optionalPositiveInt(args, 'max_chunk_chars', 1200, 4000)
        const { results: hits, rerank } = await client.searchWithMeta({ query, knowledgeBaseIds, knowledgeIds, tagIds }, exec.signal)
        const results: SearchHitSummary[] = hits.slice(0, maxResults).map((hit, idx) => {
          const clipped = clipText(typeof hit.content === 'string' ? hit.content : '', maxChunkChars)
          return {
            rank: idx + 1,
            chunk_id: typeof hit.id === 'string' ? hit.id : '',
            knowledge_id: typeof hit.knowledge_id === 'string' ? hit.knowledge_id : '',
            document: searchDocumentLabel(hit),
            chunk_index: typeof hit.chunk_index === 'number' ? hit.chunk_index : -1,
            score: typeof hit.score === 'number' && Number.isFinite(hit.score) ? hit.score : 0,
            content: clipped.text,
            truncated: clipped.truncated,
          }
        })
        return {
          query,
          knowledge_base_ids: knowledgeBaseIds,
          ...(tagIds !== undefined ? { tag_ids: tagIds } : {}),
          ...(rerank !== undefined ? { meta: { rerank } } : {}),
          count: results.length,
          results,
        }
      },
    })
  }

  if (config.tools.listDocuments) {
    const name = `${prefix}_list_documents`
    tools.push({
      name,
      description: `List documents in a WeKnora knowledge base with optional filters.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          knowledge_base_id: { type: 'string', description: 'KB ID (uses default if omitted).' },
          parse_status: {
            type: 'string',
            enum: ['pending', 'processing', 'finalizing', 'completed', 'failed', 'cancelled', 'deleting'],
            description: 'Parse status filter.',
          },
          tag_ids: { ...STRING_ARRAY, description: 'Tag IDs (OR).' },
          keyword: { type: 'string', description: 'Title/file_name substring.' },
          file_type: { type: 'string', description: 'File type (pdf, md, manual, url).' },
          folder_path: { type: 'string', description: 'Relative folder path ("" for root).' },
          folder_recursive: { type: 'boolean', description: 'Include subfolders.' },
          page: { type: 'integer', description: '1-based page (default 1).' },
          page_size: { type: 'integer', description: 'Per page (default 20, max 50).' },
          sort_by: { type: 'string', enum: ['created_at', 'updated_at', 'file_name'] },
          sort_order: { type: 'string', enum: ['asc', 'desc'] },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'total', 'page', 'page_size', 'documents'],
          properties: {
            knowledge_base_id: { type: 'string' },
            total: { type: 'integer' },
            page: { type: 'integer' },
            page_size: { type: 'integer' },
            documents: { type: 'array', items: DOCUMENT_SUMMARY_SCHEMA },
          },
        },
        render(_args, raw) {
          const val = raw as { knowledge_base_id: string, total: number, page: number, documents: DocumentSummary[] }
          if (val.documents.length === 0) {
            return text(`No documents matched in ${val.knowledge_base_id} (total: ${val.total}).`)
          }
          const lines = val.documents.map(formatDocumentLine)
          return text(`Documents in ${val.knowledge_base_id} (page ${val.page}, total ${val.total}):\n${lines.join('\n')}`)
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
        const rec = argRecord(args)
        const folderPath = typeof rec['folder_path'] === 'string' ? rec['folder_path'] : undefined
        const sortByRaw = optionalString(args, 'sort_by')
        const sortOrderRaw = optionalString(args, 'sort_order')
        const page = await client.listDocuments(kbId, {
          page: optionalPositiveInt(args, 'page', 1, 10_000),
          pageSize: optionalPositiveInt(args, 'page_size', 20, 50),
          parseStatus: optionalString(args, 'parse_status'),
          tagIds: optionalStringArray(args, 'tag_ids', name),
          keyword: optionalString(args, 'keyword'),
          fileType: optionalString(args, 'file_type'),
          folderPath,
          folderRecursive: optionalBoolean(args, 'folder_recursive'),
          sortBy: sortByRaw === 'created_at' || sortByRaw === 'updated_at' || sortByRaw === 'file_name' ? sortByRaw : undefined,
          sortOrder: sortOrderRaw === 'asc' || sortOrderRaw === 'desc' ? sortOrderRaw : undefined,
        }, exec.signal)
        return {
          knowledge_base_id: kbId,
          total: page.total,
          page: page.page,
          page_size: page.pageSize,
          documents: page.items.map(projectDocument),
        }
      },
    })
  }

  if (config.tools.getDocument) {
    const name = `${prefix}_get_document`
    tools.push({
      name,
      description: `Get metadata and parse_status for a WeKnora document. Set wait=true to poll until parsing reaches a terminal state.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['knowledge_id'],
        properties: {
          knowledge_id: { type: 'string', description: 'Document ID.' },
          wait: { type: 'boolean', description: 'Poll until parsing finishes (completed/failed/cancelled).' },
          wait_timeout_ms: { type: 'integer', description: 'Optional max wait time in milliseconds.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['timed_out', 'document'],
          properties: {
            timed_out: { type: 'boolean' },
            document: DOCUMENT_SUMMARY_SCHEMA,
          },
        },
        render(_args, raw) {
          const val = raw as { timed_out: boolean, document: DocumentSummary }
          const note = val.timed_out ? ' (wait timed out; still processing)' : ''
          return text(`Document status${note}:\n${formatDocumentLine(val.document)}`)
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const knowledgeId = requiredString(args, 'knowledge_id', name)
        const doc = await client.getDocument(knowledgeId, exec.signal)
        assertKnowledgeBaseAllowed(doc.knowledge_base_id, config)
        if (!optionalBoolean(args, 'wait')) {
          return { timed_out: false, document: projectDocument(doc) }
        }
        const waitMs = typeof argRecord(args)['wait_timeout_ms'] === 'number'
          ? optionalPositiveInt(args, 'wait_timeout_ms', config.pollTimeoutMs, 600_000)
          : undefined
        const polled = await client.waitForDocument(knowledgeId, { timeoutMs: waitMs }, exec.signal)
        return { timed_out: polled.timedOut, document: projectDocument(polled.document) }
      },
    })
  }

  if (config.tools.uploadFile) {
    const name = `${prefix}_upload_file`
    tools.push({
      name,
      description: `Upload a local file (within allowedUploadRoots or the current session workspace) into a WeKnora knowledge base.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['file_path'],
        properties: {
          knowledge_base_id: { type: 'string', description: 'Target knowledge base ID (uses default if omitted).' },
          file_path: { type: 'string', description: 'Path to the local file to upload.' },
          file_name: { type: 'string', description: 'Optional custom display/relative path filename (e.g. "docs/guide.md").' },
          tag_ids: { ...STRING_ARRAY, description: 'Tag IDs to attach on upload.' },
          enable_multimodel: { type: 'boolean', description: 'Enable multimodal parsing (OCR/captioning).' },
          metadata: { type: 'object', description: 'Optional string key/value metadata attached to the document.' },
          wait: { type: 'boolean', description: 'Wait for parsing to reach a terminal status.' },
        },
      },
      output: {
        schema: INGESTION_OUTPUT_SCHEMA,
        render(_args, raw) {
          return text(renderIngestionOutcome(raw as Parameters<typeof renderIngestionOutcome>[0]))
        },
      },
      timeoutMs: Math.max(config.uploadTimeoutMs, config.pollTimeoutMs) + 10_000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
        const filePath = requiredString(args, 'file_path', name)
        const sessionCwd = exec.agent?.session?.header?.cwd
        const { resolvedPath } = await resolveSafeUploadPath(filePath, config, sessionCwd)
        const res = await client.uploadFile(kbId, {
          filePath: resolvedPath,
          fileName: optionalString(args, 'file_name') ?? path.basename(resolvedPath),
          tagIds: optionalStringArray(args, 'tag_ids', name),
          enableMultimodel: optionalBoolean(args, 'enable_multimodel'),
          metadata: optionalStringMap(args, 'metadata', name),
        }, exec.signal)
        const wait = optionalBoolean(args, 'wait') ?? false
        const finalState = await resolveAfterIngestion(client, res.document, wait, res.duplicate, undefined, exec.signal)
        return {
          action: 'upload_file',
          duplicate: res.duplicate,
          timed_out: finalState.timedOut,
          message: res.message ?? '',
          document: finalState.document,
        }
      },
    })
  }

  if (config.tools.importUrl) {
    const name = `${prefix}_import_url`
    tools.push({
      name,
      description: `Import a public web page or downloadable file URL into a WeKnora knowledge base.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['url'],
        properties: {
          knowledge_base_id: { type: 'string', description: 'Target knowledge base ID (uses default if omitted).' },
          url: { type: 'string', description: 'Public http/https URL to ingest.' },
          title: { type: 'string', description: 'Optional title override.' },
          file_name: { type: 'string', description: 'Optional file name hint (triggers file download mode when given).' },
          file_type: { type: 'string', description: 'Optional file extension hint (e.g. pdf, md).' },
          tag_ids: { ...STRING_ARRAY, description: 'Tag IDs to attach.' },
          enable_multimodel: { type: 'boolean', description: 'Enable multimodal parsing.' },
          wait: { type: 'boolean', description: 'Wait for parsing to reach a terminal status.' },
        },
      },
      output: {
        schema: INGESTION_OUTPUT_SCHEMA,
        render(_args, raw) {
          return text(renderIngestionOutcome(raw as Parameters<typeof renderIngestionOutcome>[0]))
        },
      },
      timeoutMs: Math.max(config.uploadTimeoutMs, config.pollTimeoutMs) + 10_000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
        const rawUrl = requiredString(args, 'url', name)
        const safeUrl = assertSafeImportUrl(rawUrl, config, name)
        const res = await client.importUrl(kbId, {
          url: safeUrl,
          title: optionalString(args, 'title'),
          fileName: optionalString(args, 'file_name'),
          fileType: optionalString(args, 'file_type'),
          tagIds: optionalStringArray(args, 'tag_ids', name),
          enableMultimodel: optionalBoolean(args, 'enable_multimodel'),
        }, exec.signal)
        const wait = optionalBoolean(args, 'wait') ?? false
        const finalState = await resolveAfterIngestion(client, res.document, wait, res.duplicate, undefined, exec.signal)
        return {
          action: 'import_url',
          duplicate: res.duplicate,
          timed_out: finalState.timedOut,
          message: res.message ?? '',
          document: finalState.document,
        }
      },
    })
  }

  if (config.tools.saveMarkdown) {
    const name = `${prefix}_save_markdown`
    tools.push({
      name,
      description: `Create a new manual Markdown document. Passing knowledge_id replaces the entire existing document and requires the operator's approval in DSH. Defaults status to "publish" so it is indexed.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['content'],
        properties: {
          knowledge_base_id: { type: 'string', description: 'Target KB ID for creation, or expected KB ID for overwrite.' },
          knowledge_id: { type: 'string', description: 'Existing manual document ID to replace in full. Omit to create.' },
          title: { type: 'string', description: 'Document title.' },
          content: { type: 'string', description: 'Complete Markdown body (not a diff when updating).' },
          status: { type: 'string', enum: ['publish', 'draft'], description: '"publish" indexes the document (default); "draft" keeps it unindexed.' },
          tag_ids: { ...STRING_ARRAY, description: 'Tag IDs to set on the document.' },
          wait: { type: 'boolean', description: 'Wait for parsing/indexing to complete.' },
        },
      },
      output: {
        schema: INGESTION_OUTPUT_SCHEMA,
        render(_args, raw) {
          return text(renderIngestionOutcome(raw as Parameters<typeof renderIngestionOutcome>[0]))
        },
      },
      timeoutMs: APPROVAL_TIME_BUDGET_MS + config.pollTimeoutMs + 4 * config.requestTimeoutMs,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const content = requiredString(args, 'content', name)
        const knowledgeId = optionalString(args, 'knowledge_id')
        const expectedKbId = optionalString(args, 'knowledge_base_id')
        const statusRaw = optionalString(args, 'status')
        const status: 'draft' | 'publish' = statusRaw === 'draft' ? 'draft' : 'publish'
        const title = optionalString(args, 'title')
        const tagIds = optionalStringArray(args, 'tag_ids', name)
        const wait = optionalBoolean(args, 'wait') ?? false

        let doc: KnowledgeRecord
        if (knowledgeId !== undefined) {
          const existing = await client.getDocument(knowledgeId, exec.signal)
          if (existing.id !== knowledgeId || (expectedKbId !== undefined && existing.knowledge_base_id !== expectedKbId)) {
            throw new Error(`${name}: document "${knowledgeId}" does not match the requested target`)
          }
          assertKnowledgeBaseAllowed(existing.knowledge_base_id, config)
          const titleChange = title === undefined ? '' : ` New title: ${JSON.stringify(title)}.`
          await approveDocumentChange(
            client, requestApproval, exec, name, [existing],
            `Replace the entire Markdown body (${content.length} characters) and save as ${status}.${titleChange}`,
          )
          doc = await client.updateManualDocument(knowledgeId, { title, content, status, tagIds }, exec.signal)
        } else {
          const kbId = resolveKnowledgeBaseId(expectedKbId, config, name)
          doc = await client.createManualDocument(kbId, { title, content, status, tagIds }, exec.signal)
        }
        const finalState = await resolveAfterIngestion(
          client,
          doc,
          wait && status === 'publish',
          false,
          undefined,
          exec.signal,
        )
        return {
          action: knowledgeId !== undefined ? 'update_markdown' : 'create_markdown',
          duplicate: false,
          timed_out: finalState.timedOut,
          message: '',
          document: finalState.document,
        }
      },
    })
  }

  if (config.tools.reparseDocument) {
    const name = `${prefix}_reparse_document`
    tools.push({
      name,
      description: `Rebuild the existing document's chunks and index, discarding manual chunk edits. Requires the operator's approval in DSH.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['knowledge_id'],
        properties: {
          knowledge_id: { type: 'string', description: 'Document ID to reparse.' },
          wait: { type: 'boolean', description: 'Wait for reparsing to reach a terminal status.' },
        },
      },
      output: {
        schema: INGESTION_OUTPUT_SCHEMA,
        render(_args, raw) {
          return text(renderIngestionOutcome(raw as Parameters<typeof renderIngestionOutcome>[0]))
        },
      },
      timeoutMs: APPROVAL_TIME_BUDGET_MS + config.pollTimeoutMs + 4 * config.requestTimeoutMs,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const knowledgeId = requiredString(args, 'knowledge_id', name)
        const existing = await client.getDocument(knowledgeId, exec.signal)
        if (existing.id !== knowledgeId) {
          throw new Error(`${name}: document "${knowledgeId}" does not match the requested target`)
        }
        assertKnowledgeBaseAllowed(existing.knowledge_base_id, config)
        await approveDocumentChange(
          client, requestApproval, exec, name, [existing],
          'Rebuild this document’s chunks and index. Manual chunk edits will be discarded and chunk IDs may change.',
        )
        const doc = await client.reparseDocument(knowledgeId, exec.signal)
        const wait = optionalBoolean(args, 'wait') ?? false
        const finalState = await resolveAfterIngestion(client, doc, wait, false, undefined, exec.signal)
        return {
          action: 'reparse_document',
          duplicate: false,
          timed_out: finalState.timedOut,
          message: '',
          document: finalState.document,
        }
      },
    })
  }

  if (config.tools.listTags) {
    const name = `${prefix}_list_tags`
    tools.push({
      name,
      description: `List tags in a WeKnora knowledge base along with document usage counts.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          knowledge_base_id: { type: 'string', description: 'Target knowledge base ID (uses default if omitted).' },
          keyword: { type: 'string', description: 'Filter tags by name.' },
          page: { type: 'integer', description: '1-based page number.' },
          page_size: { type: 'integer', description: 'Tags per page (default 50, max 50).' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'total', 'tags'],
          properties: {
            knowledge_base_id: { type: 'string' },
            total: { type: 'integer' },
            tags: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'seq_id', 'name', 'color', 'knowledge_count'],
                properties: {
                  id: { type: 'string' },
                  seq_id: { type: 'integer' },
                  name: { type: 'string' },
                  color: { type: 'string' },
                  knowledge_count: { type: 'integer' },
                },
              },
            },
          },
        },
        render(_args, raw) {
          const val = raw as { knowledge_base_id: string, total: number, tags: TagSummary[] }
          if (val.tags.length === 0) return text(`No tags found in ${val.knowledge_base_id}.`)
          const lines = val.tags.map(t => `- ${t.name} (id: ${t.id}, docs: ${t.knowledge_count})`)
          return text(`Tags in ${val.knowledge_base_id} (total ${val.total}):\n${lines.join('\n')}`)
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
        const page = await client.listTags(kbId, {
          page: optionalPositiveInt(args, 'page', 1, 10_000),
          pageSize: optionalPositiveInt(args, 'page_size', 50, 50),
          keyword: optionalString(args, 'keyword'),
        }, exec.signal)
        return {
          knowledge_base_id: kbId,
          total: page.total,
          tags: page.items.map(tag => ({
            id: tag.id,
            seq_id: typeof tag.seq_id === 'number' ? tag.seq_id : 0,
            name: tag.name,
            color: tag.color ?? '',
            knowledge_count: typeof tag.knowledge_count === 'number' ? tag.knowledge_count : 0,
          })),
        }
      },
    })
  }

  if (config.tools.createTag) {
    const name = `${prefix}_create_tag`
    tools.push({
      name,
      description: `Create a new tag inside a WeKnora knowledge base.${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          knowledge_base_id: { type: 'string', description: 'Target knowledge base ID (uses default if omitted).' },
          name: { type: 'string', description: 'Unique tag name within the knowledge base.' },
          color: { type: 'string', description: 'Optional display color (e.g. "#3b82f6").' },
          sort_order: { type: 'integer', description: 'Optional sort order.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'id', 'seq_id', 'name', 'color'],
          properties: {
            knowledge_base_id: { type: 'string' },
            id: { type: 'string' },
            seq_id: { type: 'integer' },
            name: { type: 'string' },
            color: { type: 'string' },
          },
        },
        render(_args, raw) {
          const val = raw as { knowledge_base_id: string, id: string, name: string }
          return text(`Created tag "${val.name}" (id: ${val.id}) in ${val.knowledge_base_id}.`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
        const tagName = requiredString(args, 'name', name)
        const sortRaw = argRecord(args)['sort_order']
        const sortOrder = typeof sortRaw === 'number' && Number.isFinite(sortRaw) ? Math.floor(sortRaw) : undefined
        const tag = await client.createTag(kbId, {
          name: tagName,
          color: optionalString(args, 'color'),
          sortOrder,
        }, exec.signal)
        return {
          knowledge_base_id: tag.knowledge_base_id ?? kbId,
          id: tag.id,
          seq_id: typeof tag.seq_id === 'number' ? tag.seq_id : 0,
          name: tag.name,
          color: tag.color ?? '',
        }
      },
    })
  }

  if (config.tools.setDocumentTags) {
    const name = `${prefix}_set_document_tags`
    tools.push({
      name,
      description: `Add, remove, or replace tags on up to 20 documents in one knowledge base. "add" and "remove" preserve existing tags by reading each document first; "replace" overwrites all tags (an empty tag_ids clears tags).${scopeNote}`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['knowledge_ids', 'tag_ids'],
        properties: {
          knowledge_base_id: { type: 'string', description: 'Target knowledge base ID. Inferred from the documents when omitted.' },
          knowledge_ids: { ...STRING_ARRAY, description: 'Document IDs to update (1..20).' },
          tag_ids: { ...STRING_ARRAY, description: 'Tag IDs to add, remove, or set (0..50).' },
          mode: {
            type: 'string',
            enum: ['add', 'remove', 'replace'],
            description: 'How to apply tag_ids: "add" (default), "remove", or "replace".',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'mode', 'updated_count', 'knowledge_ids', 'tag_ids'],
          properties: {
            knowledge_base_id: { type: 'string' },
            mode: { type: 'string' },
            updated_count: { type: 'integer' },
            knowledge_ids: STRING_ARRAY,
            tag_ids: STRING_ARRAY,
          },
        },
        render(_args, raw) {
          const val = raw as {
            knowledge_base_id: string
            mode: string
            updated_count: number
            knowledge_ids: string[]
            tag_ids: string[]
          }
          return text(
            `Updated tags (${val.mode}) on ${val.updated_count} document(s) in ${val.knowledge_base_id}: `
            + `tag_ids=[${val.tag_ids.join(', ')}]`,
          )
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const knowledgeIds = [...new Set(optionalStringArray(args, 'knowledge_ids', name) ?? [])]
        if (knowledgeIds.length === 0) {
          throw new Error(`${name}: "knowledge_ids" must contain at least one document ID`)
        }
        if (knowledgeIds.length > 20) {
          throw new Error(`${name}: "knowledge_ids" accepts at most 20 documents per call`)
        }
        const tagIds = [...new Set(optionalStringArray(args, 'tag_ids', name) ?? [])]
        if (tagIds.length > 50) {
          throw new Error(`${name}: "tag_ids" accepts at most 50 tags per call`)
        }

        const modeRaw = optionalString(args, 'mode') ?? 'add'
        if (modeRaw !== 'add' && modeRaw !== 'remove' && modeRaw !== 'replace') {
          throw new Error(`${name}: "mode" must be "add", "remove", or "replace"`)
        }
        if (modeRaw !== 'replace' && tagIds.length === 0) {
          throw new Error(`${name}: "tag_ids" must be non-empty when mode is "${modeRaw}"`)
        }

        const docs = await Promise.all(knowledgeIds.map(id => client.getDocument(id, exec.signal)))
        const firstDoc = docs[0]
        if (!firstDoc) {
          throw new Error(`${name}: no documents loaded`)
        }
        const kbId = optionalString(args, 'knowledge_base_id') ?? firstDoc.knowledge_base_id
        assertKnowledgeBaseAllowed(kbId, config)

        const updates: Record<string, string[]> = {}
        const removeSet = new Set(tagIds)
        for (const doc of docs) {
          if (doc.knowledge_base_id !== kbId) {
            throw new Error(
              `${name}: document "${doc.id}" belongs to "${doc.knowledge_base_id}", expected "${kbId}"`,
            )
          }
          if (modeRaw === 'replace') {
            updates[doc.id] = tagIds
            continue
          }
          const existing = Array.isArray(doc.tags) ? doc.tags.map(t => t.id).filter(Boolean) : []
          updates[doc.id] = modeRaw === 'add'
            ? [...new Set([...existing, ...tagIds])]
            : existing.filter(id => !removeSet.has(id))
        }

        await client.setDocumentTagsBatch({ kb_id: kbId, updates }, exec.signal)
        return {
          knowledge_base_id: kbId,
          mode: modeRaw,
          updated_count: docs.length,
          knowledge_ids: knowledgeIds,
          tag_ids: tagIds,
        }
      },
    })
  }

  tools.push(...createExtraTools(client, config, scopeNote, requestApproval))
  tools.push(...createOperationTools(client, config, requestApproval))
  tools.push(...createFaqTools(client, config, requestApproval))
  return tools
}
