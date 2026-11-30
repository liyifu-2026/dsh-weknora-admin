/** Shared argument parsers, schemas, and formatters for WeKnora admin tools. */

import type { ChunkRecord, KnowledgeBaseRecord, KnowledgeRecord } from './client.ts'
import type { JsonSchemaNode, TextContentBlock } from './harness.ts'

export interface DocumentSummary {
  knowledge_id: string
  knowledge_base_id: string
  title: string
  file_name: string
  type: string
  parse_status: string
  summary_status: string
  enable_status: string
  tag_ids: string[]
  error_message: string
  updated_at: string
}

export interface ChunkSummary {
  chunk_id: string
  knowledge_id: string
  knowledge_base_id: string
  chunk_index: number
  chunk_type: string
  content_revision: number
  is_enabled: boolean
  index_status: string
  content: string
}

export interface KnowledgeBaseSummary {
  knowledge_base_id: string
  name: string
  type: string
  description: string
  embedding_model_id: string
  summary_model_id: string
  chunk_size: number
  chunk_overlap: number
  enable_multimodal: boolean
  separators: string[]
  knowledge_count: number
  chunk_count: number
}

export const text = (value: string): TextContentBlock[] => [{ type: 'text', text: value }]
export const STRING_ARRAY: JsonSchemaNode = { type: 'array', items: { type: 'string' } }

export const DOCUMENT_SUMMARY_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: [
    'knowledge_id',
    'knowledge_base_id',
    'title',
    'file_name',
    'type',
    'parse_status',
    'summary_status',
    'enable_status',
    'tag_ids',
    'error_message',
    'updated_at',
  ],
  properties: {
    knowledge_id: { type: 'string' },
    knowledge_base_id: { type: 'string' },
    title: { type: 'string' },
    file_name: { type: 'string' },
    type: { type: 'string' },
    parse_status: { type: 'string' },
    summary_status: { type: 'string' },
    enable_status: { type: 'string' },
    tag_ids: STRING_ARRAY,
    error_message: { type: 'string' },
    updated_at: { type: 'string' },
  },
}

export const CHUNK_SUMMARY_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: [
    'chunk_id',
    'knowledge_id',
    'knowledge_base_id',
    'chunk_index',
    'chunk_type',
    'content_revision',
    'is_enabled',
    'index_status',
    'content',
  ],
  properties: {
    chunk_id: { type: 'string' },
    knowledge_id: { type: 'string' },
    knowledge_base_id: { type: 'string' },
    chunk_index: { type: 'integer' },
    chunk_type: { type: 'string' },
    content_revision: { type: 'integer' },
    is_enabled: { type: 'boolean' },
    index_status: { type: 'string' },
    content: { type: 'string' },
  },
}

export const KB_SUMMARY_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: [
    'knowledge_base_id',
    'name',
    'type',
    'description',
    'embedding_model_id',
    'summary_model_id',
    'chunk_size',
    'chunk_overlap',
    'enable_multimodal',
    'separators',
    'knowledge_count',
    'chunk_count',
  ],
  properties: {
    knowledge_base_id: { type: 'string' },
    name: { type: 'string' },
    type: { type: 'string' },
    description: { type: 'string' },
    embedding_model_id: { type: 'string' },
    summary_model_id: { type: 'string' },
    chunk_size: { type: 'integer' },
    chunk_overlap: { type: 'integer' },
    enable_multimodal: { type: 'boolean' },
    separators: STRING_ARRAY,
    knowledge_count: { type: 'integer' },
    chunk_count: { type: 'integer' },
  },
}

export function argRecord(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

export function requiredString(args: unknown, field: string, toolName: string): string {
  const value = argRecord(args)[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${toolName}: "${field}" is required and must be a non-empty string`)
  }
  return value.trim()
}

export function optionalString(args: unknown, field: string): string | undefined {
  const value = argRecord(args)[field]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

export function optionalBoolean(args: unknown, field: string): boolean | undefined {
  const value = argRecord(args)[field]
  return typeof value === 'boolean' ? value : undefined
}

export function optionalPositiveInt(args: unknown, field: string, fallback: number, ceiling: number): number {
  const value = argRecord(args)[field]
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.floor(value), ceiling)
}

export function optionalIntArg(
  args: unknown,
  field: string,
  minValue: number,
  toolName: string,
): number | undefined {
  const value = argRecord(args)[field]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minValue) {
    throw new Error(`${toolName}: "${field}" must be an integer >= ${minValue}`)
  }
  return value
}

export function requiredConfirm(args: unknown, toolName: string): void {
  if (argRecord(args)['confirm'] !== true) {
    throw new Error(`${toolName}: destructive operation requires explicit confirm: true`)
  }
}

export function optionalStringArray(args: unknown, field: string, toolName: string): string[] | undefined {
  const raw = argRecord(args)[field]
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error(`${toolName}: "${field}" must be an array of non-empty strings`)
  }
  return (raw as string[]).map(entry => entry.trim())
}

export function optionalStringMap(args: unknown, field: string, toolName: string): Record<string, string> | undefined {
  const raw = argRecord(args)[field]
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${toolName}: "${field}" must be a plain object of strings`)
  }
  const result: Record<string, string> = {}
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val !== 'string') {
      throw new Error(`${toolName}: "${field}.${key}" must be a string`)
    }
    result[key] = val
  }
  return result
}

export function projectDocument(doc: KnowledgeRecord): DocumentSummary {
  return {
    knowledge_id: doc.id,
    knowledge_base_id: doc.knowledge_base_id,
    title: doc.title ?? '',
    file_name: doc.file_name ?? '',
    type: doc.type ?? '',
    parse_status: doc.parse_status ?? '',
    summary_status: doc.summary_status ?? '',
    enable_status: doc.enable_status ?? '',
    tag_ids: Array.isArray(doc.tags) ? doc.tags.map(tag => tag.id).filter(Boolean) : [],
    error_message: doc.error_message ?? '',
    updated_at: doc.updated_at ?? '',
  }
}

export function projectChunk(chunk: ChunkRecord, fallbackKbId = ''): ChunkSummary {
  return {
    chunk_id: chunk.id,
    knowledge_id: chunk.knowledge_id,
    knowledge_base_id: chunk.knowledge_base_id ?? fallbackKbId,
    chunk_index: typeof chunk.chunk_index === 'number' ? chunk.chunk_index : 0,
    chunk_type: chunk.chunk_type ?? 'text',
    content_revision: typeof chunk.content_revision === 'number' ? chunk.content_revision : 0,
    is_enabled: chunk.is_enabled ?? true,
    index_status: chunk.index_status ?? '',
    content: chunk.content ?? '',
  }
}

export function projectKnowledgeBase(kb: KnowledgeBaseRecord): KnowledgeBaseSummary {
  const vlmConfig = kb['vlm_config']
  const vlmEnabled = typeof vlmConfig === 'object'
    && vlmConfig !== null
    && (vlmConfig as { enabled?: unknown }).enabled === true
  const separators = Array.isArray(kb.chunking_config?.separators)
    ? kb.chunking_config.separators.filter((s): s is string => typeof s === 'string')
    : []
  return {
    knowledge_base_id: kb.id,
    name: kb.name,
    type: kb.type ?? 'document',
    description: kb.description ?? '',
    embedding_model_id: kb.embedding_model_id ?? '',
    summary_model_id: kb.summary_model_id ?? '',
    chunk_size: typeof kb.chunking_config?.chunk_size === 'number' ? kb.chunking_config.chunk_size : 0,
    chunk_overlap: typeof kb.chunking_config?.chunk_overlap === 'number' ? kb.chunking_config.chunk_overlap : 0,
    enable_multimodal: kb.chunking_config?.enable_multimodal === true || vlmEnabled,
    separators,
    knowledge_count: typeof kb.knowledge_count === 'number' ? kb.knowledge_count : 0,
    chunk_count: typeof kb.chunk_count === 'number' ? kb.chunk_count : 0,
  }
}

export function formatDocumentLine(doc: DocumentSummary): string {
  const label = doc.title || doc.file_name || doc.knowledge_id
  const tags = doc.tag_ids.length > 0 ? ` tags=[${doc.tag_ids.join(',')}]` : ''
  const err = doc.error_message !== '' ? ` error=${JSON.stringify(doc.error_message)}` : ''
  return `- ${label} (knowledge_id: ${doc.knowledge_id}, kb: ${doc.knowledge_base_id}, status: ${doc.parse_status || 'unknown'}${tags}${err})`
}

export function formatChunkLine(chunk: ChunkSummary): string {
  const preview = chunk.content.replace(/\s+/g, ' ').trim()
  const clipped = preview.length > 120 ? `${preview.slice(0, 120)}…` : preview
  return `- #${chunk.chunk_index} (chunk_id: ${chunk.chunk_id}, rev: ${chunk.content_revision}, enabled: ${chunk.is_enabled}, type: ${chunk.chunk_type}): ${clipped}`
}

export function formatKnowledgeBaseSummary(kb: KnowledgeBaseSummary): string {
  // The deployed servers report chunk_count = 0 for every knowledge base, even
  // ones holding >10k chunks, so a literal "chunks: 0" reads as fact when the
  // number is simply not populated. Say n/a instead of implying emptiness.
  const chunkText = kb.chunk_count > 0 ? String(kb.chunk_count) : 'n/a'
  const lines = [
    `${kb.name} (id: ${kb.knowledge_base_id}, type: ${kb.type}, docs: ${kb.knowledge_count}, chunks: ${chunkText})`,
    `  chunk_size=${kb.chunk_size || 'default'}, chunk_overlap=${kb.chunk_overlap}, multimodal=${kb.enable_multimodal}`,
  ]
  const models: string[] = []
  if (kb.embedding_model_id !== '') models.push(`embedding_model=${kb.embedding_model_id}`)
  if (kb.summary_model_id !== '') models.push(`summary_model=${kb.summary_model_id}`)
  if (models.length > 0) lines.push(`  ${models.join(', ')}`)
  if (kb.separators.length > 0) lines.push(`  separators=${JSON.stringify(kb.separators)}`)
  if (kb.description !== '') lines.push(`  description: ${kb.description}`)
  return lines.join('\n')
}
