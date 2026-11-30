/**
 * Decoupled WeKnora REST client for ingestion, document status, chunk editing,
 * tag administration, and knowledge base management.
 * Kept independent of DeepSeek Harness (`harness.ts`) so it can also back a CLI or MCP server.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { ResolvedConfig } from './config.ts'

/** Tag metadata stored under a WeKnora knowledge base. */
export interface KnowledgeTagRecord {
  id: string
  seq_id?: number
  knowledge_base_id?: string
  name: string
  color?: string
  sort_order?: number
  created_at?: string
  updated_at?: string
  [key: string]: unknown
}

/** Tag with usage counts returned by `GET /knowledge-bases/:id/tags`. */
export interface KnowledgeTagWithStats extends KnowledgeTagRecord {
  knowledge_count?: number
  chunk_count?: number
}

/** Document / knowledge entry returned by WeKnora knowledge endpoints. */
export interface KnowledgeRecord {
  id: string
  knowledge_base_id: string
  type?: string
  title?: string
  description?: string
  source?: string
  channel?: string
  parse_status?: string
  pending_subtasks_count?: number
  summary_status?: string
  enable_status?: string
  file_name?: string
  folder_path?: string
  file_type?: string
  file_size?: number
  error_message?: string
  tags?: KnowledgeTagRecord[]
  created_at?: string
  updated_at?: string
  processed_at?: string | null
  [key: string]: unknown
}

/** Chunk record returned by `/chunks/*` endpoints. */
export interface ChunkRecord {
  id: string
  knowledge_id: string
  knowledge_base_id?: string
  content: string
  content_revision?: number
  index_status?: string
  chunk_index?: number
  is_enabled?: boolean
  chunk_type?: string
  start_at?: number
  end_at?: number
  created_at?: string
  updated_at?: string
  [key: string]: unknown
}

/** Chunking parameters used when creating or patching a knowledge base. */
export interface ChunkingConfigInput {
  chunk_size?: number | undefined
  chunk_overlap?: number | undefined
  separators?: string[] | undefined
  enable_multimodal?: boolean | undefined
  [key: string]: unknown
}

/** Knowledge base record returned by `/knowledge-bases/*` endpoints. */
export interface KnowledgeBaseRecord {
  id: string
  name: string
  type?: string
  description?: string
  embedding_model_id?: string
  summary_model_id?: string
  chunking_config?: ChunkingConfigInput
  knowledge_count?: number
  chunk_count?: number
  created_at?: string
  updated_at?: string
  [key: string]: unknown
}

export interface KnowledgePage {
  items: KnowledgeRecord[]
  total: number
  page: number
  pageSize: number
}

export interface ChunkPage {
  items: ChunkRecord[]
  total: number
  page: number
  pageSize: number
}

export interface TagPage {
  items: KnowledgeTagWithStats[]
  total: number
  page: number
  pageSize: number
}

export interface IngestionResult {
  document: KnowledgeRecord
  duplicate: boolean
  message: string | undefined
}

export interface PollResult {
  document: KnowledgeRecord
  timedOut: boolean
}

export interface UpdateChunkResult {
  chunk: ChunkRecord
  summaryStatus: string | undefined
  description: string | undefined
}

export interface DeleteDocumentResult {
  taskId: string | undefined
  message: string | undefined
}

export interface ListDocumentsOptions {
  page?: number | undefined
  pageSize?: number | undefined
  parseStatus?: string | undefined
  tagIds?: string[] | undefined
  keyword?: string | undefined
  fileType?: string | undefined
  source?: string | undefined
  folderPath?: string | undefined
  folderRecursive?: boolean | undefined
  sortBy?: 'created_at' | 'updated_at' | 'file_name' | undefined
  sortOrder?: 'asc' | 'desc' | undefined
}

export interface UploadFileOptions {
  filePath: string
  fileName?: string | undefined
  tagIds?: string[] | undefined
  enableMultimodel?: boolean | undefined
  metadata?: Record<string, string> | undefined
  channel?: string | undefined
}

export interface ImportUrlOptions {
  url: string
  title?: string | undefined
  fileName?: string | undefined
  fileType?: string | undefined
  tagIds?: string[] | undefined
  enableMultimodel?: boolean | undefined
  channel?: string | undefined
}

export interface SaveManualOptions {
  title?: string | undefined
  content: string
  status?: 'draft' | 'publish' | undefined
  tagIds?: string[] | undefined
  channel?: string | undefined
}

export interface ListTagsOptions {
  page?: number | undefined
  pageSize?: number | undefined
  keyword?: string | undefined
}

export interface CreateTagOptions {
  name: string
  color?: string | undefined
  sortOrder?: number | undefined
}

export interface UpdateTagOptions {
  name?: string | undefined
  color?: string | undefined
  sortOrder?: number | undefined
}

export interface ListChunksOptions {
  page?: number | undefined
  pageSize?: number | undefined
  chunkTypes?: string[] | undefined
}

export interface UpdateChunkOptions {
  content?: string | undefined
  isEnabled?: boolean | undefined
  expectedRevision: number
}

export interface CreateKnowledgeBaseOptions {
  name: string
  description?: string | undefined
  type?: 'document' | 'faq' | 'wiki' | undefined
  embeddingModelId?: string | undefined
  summaryModelId?: string | undefined
  chunkingConfig?: ChunkingConfigInput | undefined
}

export interface PatchKnowledgeBaseOptions {
  name?: string | undefined
  description?: string | undefined
  embeddingModelId?: string | undefined
  summaryModelId?: string | undefined
  chunkingConfig?: ChunkingConfigInput | undefined
}

/** One retrieval hit returned by `POST /knowledge-search`. */
export interface SearchResultRecord {
  id?: string
  content?: string
  knowledge_id?: string
  chunk_index?: number
  knowledge_title?: string
  knowledge_filename?: string
  score?: number
  match_type?: number | string
  [key: string]: unknown
}

export interface SearchOptions {
  query: string
  knowledgeBaseIds?: string[] | undefined
  knowledgeIds?: string[] | undefined
}

export interface SetDocumentTagsPayload {
  kb_id: string
  updates: Record<string, string[]>
}

/** Raised for any non-2xx response (other than handled 409 duplicates) or transport failure. */
export class WeknoraApiError extends Error {
  readonly status: number | undefined
  readonly code: string | undefined

  constructor(message: string, status?: number, code?: string) {
    super(message)
    this.name = 'WeknoraApiError'
    this.status = status
    this.code = code
  }
}

interface Envelope<T> {
  success?: boolean
  data?: T
  error?: unknown
  message?: string
  code?: string
  total?: number
  page?: number
  page_size?: number
  summary_status?: string
  description?: string
}

interface NestedPage<T> {
  data?: T[]
  total?: number
  page?: number
  page_size?: number
}

type QueryValue = string | number | boolean | string[] | undefined

const TERMINAL_PARSE_STATUSES = new Set(['completed', 'failed', 'cancelled', 'deleting'])

function snippet(body: string): string {
  const collapsed = body.replace(/\s+/g, ' ').trim()
  return collapsed.length > 300 ? `${collapsed.slice(0, 300)}…` : collapsed
}

function parseEnvelope(body: string): Envelope<unknown> | undefined {
  try {
    const parsed = JSON.parse(body) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Envelope<unknown>
    }
  } catch {
    // Non-JSON response (for example an HTML error page from a reverse proxy).
  }
  return undefined
}

function reasonOf(body: string, parsed?: Envelope<unknown>): string {
  if (parsed !== undefined) {
    if (typeof parsed.error === 'string' && parsed.error !== '') return parsed.error
    if (
      typeof parsed.error === 'object'
      && parsed.error !== null
      && 'message' in parsed.error
      && typeof (parsed.error as { message?: unknown }).message === 'string'
    ) {
      return (parsed.error as { message: string }).message
    }
    if (typeof parsed.message === 'string' && parsed.message !== '') return parsed.message
  }
  return snippet(body)
}

function deadline(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class WeknoraAdminClient {
  constructor(
    private readonly config: ResolvedConfig,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...extra,
    }
    if (this.config.apiKey !== '') headers['X-API-Key'] = this.config.apiKey
    if (this.config.tenantId !== undefined) headers['X-Tenant-ID'] = this.config.tenantId
    return headers
  }

  private url(pathName: string, query?: Record<string, QueryValue>): string {
    const url = new URL(`${this.config.baseUrl}${pathName}`)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue
      if (Array.isArray(value)) {
        for (const item of value) {
          url.searchParams.append(key, item)
        }
      } else {
        url.searchParams.set(key, String(value))
      }
    }
    return url.toString()
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    pathName: string,
    options: {
      query?: Record<string, QueryValue>
      json?: unknown
      formData?: FormData
      timeoutMs?: number
      allowConflictData?: boolean
    },
    signal: AbortSignal,
  ): Promise<{ envelope: Envelope<T>, status: number }> {
    const timeoutMs = options.timeoutMs ?? this.config.requestTimeoutMs
    const headers = options.formData !== undefined
      ? this.authHeaders()
      : this.authHeaders({ 'Content-Type': 'application/json' })
    const body = options.formData ?? (options.json !== undefined ? JSON.stringify(options.json) : undefined)

    let response: Response
    try {
      response = await this.fetchImpl(this.url(pathName, options.query), {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: deadline(signal, timeoutMs),
      })
    } catch (error) {
      if (signal.aborted) throw error
      const detail = error instanceof Error ? error.message : String(error)
      throw new WeknoraApiError(`${method} ${pathName} failed: ${detail}`)
    }

    const rawBody = await response.text()
    const parsed = parseEnvelope(rawBody)

    if (
      options.allowConflictData
      && response.status === 409
      && parsed?.data !== undefined
      && typeof parsed.data === 'object'
      && parsed.data !== null
      && typeof (parsed.data as { id?: unknown }).id === 'string'
    ) {
      return { envelope: parsed as Envelope<T>, status: response.status }
    }

    if (!response.ok) {
      const reason = reasonOf(rawBody, parsed)
      const code = typeof parsed?.code === 'string' ? parsed.code : undefined
      throw new WeknoraApiError(
        `${method} ${pathName} returned HTTP ${response.status}${reason !== '' ? `: ${reason}` : ''}`,
        response.status,
        code,
      )
    }

    if (parsed === undefined) {
      throw new WeknoraApiError(`${method} ${pathName} returned invalid JSON`, response.status)
    }
    return { envelope: parsed as Envelope<T>, status: response.status }
  }

  /** `GET /knowledge-bases/:id/knowledge` */
  async listDocuments(
    kbId: string,
    opts: ListDocumentsOptions,
    signal: AbortSignal,
  ): Promise<KnowledgePage> {
    const query: Record<string, QueryValue> = {
      page: opts.page,
      page_size: opts.pageSize,
      parse_status: opts.parseStatus,
      tag_ids: opts.tagIds !== undefined && opts.tagIds.length > 0 ? opts.tagIds.join(',') : undefined,
      keyword: opts.keyword,
      file_type: opts.fileType,
      source: opts.source,
      folder_path: opts.folderPath,
      folder_recursive: opts.folderPath !== undefined ? opts.folderRecursive : undefined,
      sort_by: opts.sortBy,
      sort_order: opts.sortOrder,
    }
    const { envelope } = await this.request<KnowledgeRecord[]>(
      'GET',
      `/knowledge-bases/${encodeURIComponent(kbId)}/knowledge`,
      { query },
      signal,
    )
    const items = Array.isArray(envelope.data) ? envelope.data : []
    return {
      items,
      total: envelope.total ?? items.length,
      page: envelope.page ?? (opts.page ?? 1),
      pageSize: envelope.page_size ?? (opts.pageSize ?? 20),
    }
  }

  /** `GET /knowledge/:id` */
  async getDocument(knowledgeId: string, signal: AbortSignal): Promise<KnowledgeRecord> {
    const { envelope } = await this.request<KnowledgeRecord>(
      'GET',
      `/knowledge/${encodeURIComponent(knowledgeId)}`,
      {},
      signal,
    )
    if (!envelope.data || typeof envelope.data !== 'object') {
      throw new WeknoraApiError(`GET /knowledge/${knowledgeId} returned no document payload`)
    }
    return envelope.data
  }

  /** Poll `getDocument` until `parse_status` reaches a terminal state or `timeoutMs` expires. */
  async waitForDocument(
    knowledgeId: string,
    opts: { intervalMs?: number | undefined, timeoutMs?: number | undefined },
    signal: AbortSignal,
  ): Promise<PollResult> {
    const intervalMs = opts.intervalMs ?? this.config.pollIntervalMs
    const timeoutMs = opts.timeoutMs ?? this.config.pollTimeoutMs
    const endAt = Date.now() + timeoutMs

    let doc = await this.getDocument(knowledgeId, signal)
    while (!TERMINAL_PARSE_STATUSES.has(doc.parse_status ?? '')) {
      const remaining = endAt - Date.now()
      if (remaining <= 0) return { document: doc, timedOut: true }
      await sleep(Math.min(intervalMs, remaining), signal)
      doc = await this.getDocument(knowledgeId, signal)
    }
    return { document: doc, timedOut: false }
  }

  /** `POST /knowledge-bases/:id/knowledge/file` */
  async uploadFile(
    kbId: string,
    opts: UploadFileOptions,
    signal: AbortSignal,
  ): Promise<IngestionResult> {
    const bytes = await readFile(opts.filePath)
    const baseName = path.basename(opts.filePath)
    const form = new FormData()
    form.set('file', new Blob([bytes]), baseName)
    if (opts.fileName !== undefined && opts.fileName.trim() !== '') {
      form.set('fileName', opts.fileName.trim())
    }
    if (opts.tagIds !== undefined && opts.tagIds.length > 0) {
      form.set('tag_ids', opts.tagIds.join(','))
    }
    if (opts.enableMultimodel !== undefined) {
      form.set('enable_multimodel', opts.enableMultimodel ? 'true' : 'false')
    }
    if (opts.metadata !== undefined && Object.keys(opts.metadata).length > 0) {
      form.set('metadata', JSON.stringify(opts.metadata))
    }
    form.set('channel', opts.channel ?? 'api')

    const { envelope, status } = await this.request<KnowledgeRecord>(
      'POST',
      `/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/file`,
      { formData: form, timeoutMs: this.config.uploadTimeoutMs, allowConflictData: true },
      signal,
    )
    if (!envelope.data) {
      throw new WeknoraApiError('POST /knowledge/file returned no document payload', status)
    }
    return {
      document: envelope.data,
      duplicate: status === 409,
      message: envelope.message,
    }
  }

  /** `POST /knowledge-bases/:id/knowledge/url` */
  async importUrl(
    kbId: string,
    opts: ImportUrlOptions,
    signal: AbortSignal,
  ): Promise<IngestionResult> {
    const payload: Record<string, unknown> = {
      url: opts.url,
      channel: opts.channel ?? 'api',
    }
    if (opts.title !== undefined) payload['title'] = opts.title
    if (opts.fileName !== undefined) payload['file_name'] = opts.fileName
    if (opts.fileType !== undefined) payload['file_type'] = opts.fileType
    if (opts.tagIds !== undefined && opts.tagIds.length > 0) payload['tag_ids'] = opts.tagIds
    if (opts.enableMultimodel !== undefined) payload['enable_multimodel'] = opts.enableMultimodel

    const { envelope, status } = await this.request<KnowledgeRecord>(
      'POST',
      `/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/url`,
      { json: payload, timeoutMs: this.config.uploadTimeoutMs, allowConflictData: true },
      signal,
    )
    if (!envelope.data) {
      throw new WeknoraApiError('POST /knowledge/url returned no document payload', status)
    }
    return {
      document: envelope.data,
      duplicate: status === 409,
      message: envelope.message,
    }
  }

  /** `POST /knowledge-bases/:id/knowledge/manual` */
  async createManualDocument(
    kbId: string,
    opts: SaveManualOptions,
    signal: AbortSignal,
  ): Promise<KnowledgeRecord> {
    const payload: Record<string, unknown> = {
      content: opts.content,
      status: opts.status ?? 'publish',
      channel: opts.channel ?? 'api',
    }
    if (opts.title !== undefined) payload['title'] = opts.title
    if (opts.tagIds !== undefined && opts.tagIds.length > 0) payload['tag_ids'] = opts.tagIds

    const { envelope } = await this.request<KnowledgeRecord>(
      'POST',
      `/knowledge-bases/${encodeURIComponent(kbId)}/knowledge/manual`,
      { json: payload },
      signal,
    )
    if (!envelope.data) {
      throw new WeknoraApiError('POST /knowledge/manual returned no document payload')
    }
    return envelope.data
  }

  /** `PUT /knowledge/manual/:id` */
  async updateManualDocument(
    knowledgeId: string,
    opts: SaveManualOptions,
    signal: AbortSignal,
  ): Promise<KnowledgeRecord> {
    const payload: Record<string, unknown> = {
      content: opts.content,
      status: opts.status ?? 'publish',
    }
    if (opts.title !== undefined) payload['title'] = opts.title
    if (opts.tagIds !== undefined) payload['tag_ids'] = opts.tagIds

    const { envelope } = await this.request<KnowledgeRecord>(
      'PUT',
      `/knowledge/manual/${encodeURIComponent(knowledgeId)}`,
      { json: payload },
      signal,
    )
    if (!envelope.data) {
      throw new WeknoraApiError(`PUT /knowledge/manual/${knowledgeId} returned no document payload`)
    }
    return envelope.data
  }

  /** `POST /knowledge/:id/reparse` */
  async reparseDocument(knowledgeId: string, signal: AbortSignal): Promise<KnowledgeRecord> {
    const { envelope } = await this.request<KnowledgeRecord>(
      'POST',
      `/knowledge/${encodeURIComponent(knowledgeId)}/reparse`,
      { json: {} },
      signal,
    )
    if (!envelope.data) {
      throw new WeknoraApiError(`POST /knowledge/${knowledgeId}/reparse returned no document payload`)
    }
    return envelope.data
  }

  /** `DELETE /knowledge/:id` (async delete task) */
  async deleteDocument(knowledgeId: string, signal: AbortSignal): Promise<DeleteDocumentResult> {
    const { envelope } = await this.request<{ task_id?: string }>(
      'DELETE',
      `/knowledge/${encodeURIComponent(knowledgeId)}`,
      {},
      signal,
    )
    return {
      taskId: typeof envelope.data?.task_id === 'string' ? envelope.data.task_id : undefined,
      message: envelope.message,
    }
  }

  /** `POST /knowledge/batch-delete` (async batch delete task) */
  async batchDeleteDocuments(
    kbId: string,
    ids: string[],
    signal: AbortSignal,
  ): Promise<DeleteDocumentResult> {
    const { envelope } = await this.request<{ task_id?: string }>(
      'POST',
      '/knowledge/batch-delete',
      { json: { kb_id: kbId, ids } },
      signal,
    )
    return {
      taskId: typeof envelope.data?.task_id === 'string' ? envelope.data.task_id : undefined,
      message: envelope.message,
    }
  }

  /** `GET /knowledge-bases/:id/tags` */
  async listTags(
    kbId: string,
    opts: ListTagsOptions,
    signal: AbortSignal,
  ): Promise<TagPage> {
    const query: Record<string, QueryValue> = {
      page: opts.page,
      page_size: opts.pageSize,
      keyword: opts.keyword,
    }
    const { envelope } = await this.request<NestedPage<KnowledgeTagWithStats> | KnowledgeTagWithStats[]>(
      'GET',
      `/knowledge-bases/${encodeURIComponent(kbId)}/tags`,
      { query },
      signal,
    )

    if (Array.isArray(envelope.data)) {
      return {
        items: envelope.data,
        total: envelope.total ?? envelope.data.length,
        page: envelope.page ?? (opts.page ?? 1),
        pageSize: envelope.page_size ?? (opts.pageSize ?? 50),
      }
    }

    const nested = envelope.data ?? {}
    const items = Array.isArray(nested.data) ? nested.data : []
    return {
      items,
      total: nested.total ?? envelope.total ?? items.length,
      page: nested.page ?? envelope.page ?? (opts.page ?? 1),
      pageSize: nested.page_size ?? envelope.page_size ?? (opts.pageSize ?? 50),
    }
  }

  /** `POST /knowledge-bases/:id/tags` */
  async createTag(
    kbId: string,
    opts: CreateTagOptions,
    signal: AbortSignal,
  ): Promise<KnowledgeTagRecord> {
    const payload: Record<string, unknown> = { name: opts.name }
    if (opts.color !== undefined) payload['color'] = opts.color
    if (opts.sortOrder !== undefined) payload['sort_order'] = opts.sortOrder

    const { envelope } = await this.request<KnowledgeTagRecord>(
      'POST',
      `/knowledge-bases/${encodeURIComponent(kbId)}/tags`,
      { json: payload },
      signal,
    )
    if (!envelope.data) {
      throw new WeknoraApiError('POST /tags returned no tag payload')
    }
    return envelope.data
  }

  /** `PUT /knowledge-bases/:id/tags/:tag_id` */
  async updateTag(
    kbId: string,
    tagId: string,
    opts: UpdateTagOptions,
    signal: AbortSignal,
  ): Promise<KnowledgeTagRecord> {
    const payload: Record<string, unknown> = {}
    if (opts.name !== undefined) payload['name'] = opts.name
    if (opts.color !== undefined) payload['color'] = opts.color
    if (opts.sortOrder !== undefined) payload['sort_order'] = opts.sortOrder

    const { envelope } = await this.request<KnowledgeTagRecord>(
      'PUT',
      `/knowledge-bases/${encodeURIComponent(kbId)}/tags/${encodeURIComponent(tagId)}`,
      { json: payload },
      signal,
    )
    if (!envelope.data) {
      throw new WeknoraApiError(`PUT /tags/${tagId} returned no tag payload`)
    }
    return envelope.data
  }

  /** Delete an unused tag. WeKnora rejects deletion while the tag is referenced. */
  async deleteTag(kbId: string, tagId: string, signal: AbortSignal): Promise<void> {
    await this.request<unknown>(
      'DELETE',
      `/knowledge-bases/${encodeURIComponent(kbId)}/tags/${encodeURIComponent(tagId)}`,
      {},
      signal,
    )
  }

  /** `PUT /knowledge/tags` */
  async setDocumentTagsBatch(
    { kb_id, updates }: SetDocumentTagsPayload,
    signal: AbortSignal,
  ): Promise<void> {
    await this.request<unknown>('PUT', '/knowledge/tags', { json: { kb_id, updates } }, signal)
  }

  /** `GET /chunks/:knowledge_id` */
  async listChunks(
    knowledgeId: string,
    opts: ListChunksOptions,
    signal: AbortSignal,
  ): Promise<ChunkPage> {
    const query: Record<string, QueryValue> = {
      page: opts.page,
      page_size: opts.pageSize,
      chunk_type: opts.chunkTypes !== undefined && opts.chunkTypes.length > 0 ? opts.chunkTypes : undefined,
    }
    const { envelope } = await this.request<ChunkRecord[]>(
      'GET',
      `/chunks/${encodeURIComponent(knowledgeId)}`,
      { query },
      signal,
    )
    const items = Array.isArray(envelope.data) ? envelope.data : []
    return {
      items,
      total: envelope.total ?? items.length,
      page: envelope.page ?? (opts.page ?? 1),
      pageSize: envelope.page_size ?? (opts.pageSize ?? 20),
    }
  }

  /** `GET /chunks/by-id/:id` */
  async getChunk(chunkId: string, signal: AbortSignal): Promise<ChunkRecord> {
    const { envelope } = await this.request<ChunkRecord>(
      'GET',
      `/chunks/by-id/${encodeURIComponent(chunkId)}`,
      {},
      signal,
    )
    if (!envelope.data || typeof envelope.data !== 'object') {
      throw new WeknoraApiError(`GET /chunks/by-id/${chunkId} returned no chunk payload`)
    }
    return envelope.data
  }

  /** `PUT /chunks/:knowledge_id/:id` */
  async updateChunk(
    knowledgeId: string,
    chunkId: string,
    opts: UpdateChunkOptions,
    signal: AbortSignal,
  ): Promise<UpdateChunkResult> {
    const payload: Record<string, unknown> = {
      expected_revision: opts.expectedRevision,
    }
    if (opts.content !== undefined) payload['content'] = opts.content
    if (opts.isEnabled !== undefined) payload['is_enabled'] = opts.isEnabled

    const { envelope } = await this.request<ChunkRecord>(
      'PUT',
      `/chunks/${encodeURIComponent(knowledgeId)}/${encodeURIComponent(chunkId)}`,
      { json: payload },
      signal,
    )
    if (!envelope.data) {
      throw new WeknoraApiError(`PUT /chunks/${knowledgeId}/${chunkId} returned no chunk payload`)
    }
    return {
      chunk: envelope.data,
      summaryStatus: envelope.summary_status,
      description: envelope.description,
    }
  }

  /** `DELETE /chunks/:knowledge_id/:id` */
  async deleteChunk(knowledgeId: string, chunkId: string, signal: AbortSignal): Promise<void> {
    await this.request<unknown>(
      'DELETE',
      `/chunks/${encodeURIComponent(knowledgeId)}/${encodeURIComponent(chunkId)}`,
      {},
      signal,
    )
  }

  /** `GET /knowledge-bases` */
  async listKnowledgeBases(signal: AbortSignal): Promise<KnowledgeBaseRecord[]> {
    const { envelope } = await this.request<KnowledgeBaseRecord[]>(
      'GET',
      '/knowledge-bases',
      {},
      signal,
    )
    return Array.isArray(envelope.data) ? envelope.data : []
  }

  /** `POST /knowledge-search` */
  async search(opts: SearchOptions, signal: AbortSignal): Promise<SearchResultRecord[]> {
    const payload: Record<string, unknown> = { query: opts.query }
    if (opts.knowledgeBaseIds && opts.knowledgeBaseIds.length > 0) {
      payload['knowledge_base_ids'] = opts.knowledgeBaseIds
    }
    if (opts.knowledgeIds && opts.knowledgeIds.length > 0) {
      payload['knowledge_ids'] = opts.knowledgeIds
    }
    const { envelope } = await this.request<SearchResultRecord[]>(
      'POST',
      '/knowledge-search',
      { json: payload },
      signal,
    )
    return Array.isArray(envelope.data) ? envelope.data : []
  }

  /** `GET /knowledge-bases/:id` */
  async getKnowledgeBase(kbId: string, signal: AbortSignal): Promise<KnowledgeBaseRecord> {
    const { envelope } = await this.request<KnowledgeBaseRecord>(
      'GET',
      `/knowledge-bases/${encodeURIComponent(kbId)}`,
      {},
      signal,
    )
    if (!envelope.data || typeof envelope.data !== 'object') {
      throw new WeknoraApiError(`GET /knowledge-bases/${kbId} returned no payload`)
    }
    return envelope.data
  }

  /** `POST /knowledge-bases` */
  async createKnowledgeBase(
    opts: CreateKnowledgeBaseOptions,
    signal: AbortSignal,
  ): Promise<KnowledgeBaseRecord> {
    const payload: Record<string, unknown> = { name: opts.name }
    if (opts.description !== undefined) payload['description'] = opts.description
    if (opts.type !== undefined) payload['type'] = opts.type
    if (opts.embeddingModelId !== undefined) payload['embedding_model_id'] = opts.embeddingModelId
    if (opts.summaryModelId !== undefined) payload['summary_model_id'] = opts.summaryModelId
    if (opts.chunkingConfig !== undefined) payload['chunking_config'] = opts.chunkingConfig

    const { envelope } = await this.request<KnowledgeBaseRecord>(
      'POST',
      '/knowledge-bases',
      { json: payload },
      signal,
    )
    if (!envelope.data || typeof envelope.data !== 'object') {
      throw new WeknoraApiError('POST /knowledge-bases returned no payload')
    }
    return envelope.data
  }

  /**
   * `PUT /knowledge-bases/:id`
   *
   * WeKnora registers PUT only — there is no PATCH route on knowledge-bases, so
   * a PATCH always 404s. `name` is also a required field of the update body,
   * which makes this endpoint a full replace rather than a patch: read the
   * current record and merge the caller's fields over it, otherwise a partial
   * body is rejected (400) or silently clears fields.
   *
   * Two body shapes are emitted because the server generations disagree about
   * where settings live: 0.9.x reads `config.{chunking_config, embedding_model_id,
   * summary_model_id}`, older builds read the same keys at the top level. Both
   * carry identical values and Go ignores unknown keys, so either server applies
   * the same change.
   */
  async updateKnowledgeBase(
    kbId: string,
    opts: PatchKnowledgeBaseOptions,
    signal: AbortSignal,
  ): Promise<KnowledgeBaseRecord> {
    const current = await this.getKnowledgeBase(kbId, signal)

    const name = opts.name ?? current.name
    if (!name) {
      throw new WeknoraApiError(`PUT /knowledge-bases/${kbId}: current knowledge base has no name to merge`)
    }
    const description = opts.description ?? current.description ?? ''
    const embeddingModelId = opts.embeddingModelId ?? current.embedding_model_id
    const summaryModelId = opts.summaryModelId ?? current.summary_model_id
    const chunkingConfig = opts.chunkingConfig ?? current.chunking_config

    const config: Record<string, unknown> = {}
    if (chunkingConfig !== undefined) config['chunking_config'] = chunkingConfig
    if (embeddingModelId !== undefined) config['embedding_model_id'] = embeddingModelId
    if (summaryModelId !== undefined) config['summary_model_id'] = summaryModelId

    const payload: Record<string, unknown> = { name, description }
    if (Object.keys(config).length > 0) payload['config'] = config
    if (embeddingModelId !== undefined) payload['embedding_model_id'] = embeddingModelId
    if (summaryModelId !== undefined) payload['summary_model_id'] = summaryModelId
    if (chunkingConfig !== undefined) payload['chunking_config'] = chunkingConfig

    const { envelope } = await this.request<KnowledgeBaseRecord>(
      'PUT',
      `/knowledge-bases/${encodeURIComponent(kbId)}`,
      { json: payload },
      signal,
    )
    if (!envelope.data || typeof envelope.data !== 'object') {
      throw new WeknoraApiError(`PUT /knowledge-bases/${kbId} returned no payload`)
    }
    return envelope.data
  }

  /** @deprecated Use {@link updateKnowledgeBase}; kept for callers written against the old name. */
  async patchKnowledgeBase(
    kbId: string,
    opts: PatchKnowledgeBaseOptions,
    signal: AbortSignal,
  ): Promise<KnowledgeBaseRecord> {
    return this.updateKnowledgeBase(kbId, opts, signal)
  }

  /** `DELETE /knowledge-bases/:id` */
  async deleteKnowledgeBase(kbId: string, signal: AbortSignal): Promise<void> {
    await this.request<unknown>(
      'DELETE',
      `/knowledge-bases/${encodeURIComponent(kbId)}`,
      {},
      signal,
    )
  }
}
