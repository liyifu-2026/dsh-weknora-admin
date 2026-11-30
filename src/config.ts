/** Plugin configuration: shape, defaults, env loader, and load-time validation. */

import path from 'node:path'

/** Which tools the plugin registers. Omitted entries keep their default. */
export interface ToolToggles {
  listDocuments?: boolean
  getDocument?: boolean
  uploadFile?: boolean
  importUrl?: boolean
  saveMarkdown?: boolean
  reparseDocument?: boolean
  deleteDocument?: boolean
  listTags?: boolean
  createTag?: boolean
  updateTag?: boolean
  deleteTag?: boolean
  setDocumentTags?: boolean
  listChunks?: boolean
  getChunk?: boolean
  updateChunk?: boolean
  deleteChunk?: boolean
  getKnowledgeBase?: boolean
  createKnowledgeBase?: boolean
  updateKnowledgeBase?: boolean
  deleteKnowledgeBase?: boolean
}

/** User-supplied configuration, as written in a Cordis patch row or JSON config file. */
export interface Config {
  /** WeKnora API root, with or without the `/api/v1` suffix. */
  baseUrl?: string
  /** Workspace or platform API key, sent as `X-API-Key`. */
  apiKey?: string
  /** Workspace id, required only for platform-scoped API keys (`X-Tenant-ID`). */
  tenantId?: string
  /** Default knowledge base ID used when a tool call omits `knowledge_base_id`. */
  defaultKnowledgeBaseId?: string
  /**
   * Optional write allow-list. When non-empty, every operation is rejected
   * if the target knowledge base is not in this list.
   */
  allowedKnowledgeBaseIds?: string[]
  /**
   * Optional list of root directories from which `upload_file` may read local files.
   * When empty, defaults at runtime to `[process.cwd()]`.
   */
  allowedUploadRoots?: string[]
  /** Maximum local file size in bytes accepted by `upload_file`. */
  maxUploadBytes?: number
  /** Timeout for standard JSON API requests. */
  requestTimeoutMs?: number
  /** Timeout for file uploads and URL imports. */
  uploadTimeoutMs?: number
  /** Polling interval in ms when `wait: true` checks `parse_status`. */
  pollIntervalMs?: number
  /** Maximum time in ms to wait when `wait: true` polls `parse_status`. */
  pollTimeoutMs?: number
  /** Tool-name prefix, so search (`weknora_*`) and admin (`weknora_admin_*`) stay distinct. */
  toolPrefix?: string
  /** Per-tool registration switches. */
  tools?: ToolToggles
}

/** Configuration after defaults and validation. */
export interface ResolvedConfig {
  baseUrl: string
  apiKey: string | undefined
  tenantId: string | undefined
  defaultKnowledgeBaseId: string | undefined
  allowedKnowledgeBaseIds: string[]
  allowedUploadRoots: string[]
  maxUploadBytes: number
  requestTimeoutMs: number
  uploadTimeoutMs: number
  pollIntervalMs: number
  pollTimeoutMs: number
  toolPrefix: string
  tools: Required<ToolToggles>
}

const DEFAULTS = {
  baseUrl: 'http://localhost:8080/api/v1',
  maxUploadBytes: 50 * 1024 * 1024,
  requestTimeoutMs: 30_000,
  uploadTimeoutMs: 120_000,
  pollIntervalMs: 2_000,
  pollTimeoutMs: 120_000,
  toolPrefix: 'weknora_admin',
} as const

/** Thrown when a patch row or env config configures this plugin in a way it cannot serve. */
export class ConfigError extends Error {
  constructor(violations: string[]) {
    super(`dsh-weknora-admin configuration is invalid:\n  - ${violations.join('\n  - ')}`)
    this.name = 'ConfigError'
  }
}

const API_ROOT = /\/api\/v\d+$/
const TOOL_PREFIX = /^[a-z][a-z0-9_]*$/

/** Normalize a WeKnora base URL to an `/api/vN` root. */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  return API_ROOT.test(trimmed) ? trimmed : `${trimmed}/api/v1`
}

function positiveInt(value: unknown, field: string, violations: string[]): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    violations.push(`${field} must be a positive number, received ${JSON.stringify(value)}`)
    return undefined
  }
  return Math.floor(value)
}

function stringList(value: unknown, field: string, violations: string[]): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
    violations.push(`${field} must be an array of non-empty strings`)
    return undefined
  }
  return (value as string[]).map(entry => entry.trim())
}

function optionalString(value: unknown, field: string, violations: string[]): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    violations.push(`${field} must be a string`)
    return undefined
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function toggle(value: unknown, field: string, fallback: boolean, violations: string[]): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    violations.push(`${field} must be a boolean`)
    return fallback
  }
  return value
}

function parseCsvEnv(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const items = raw.split(',').map(entry => entry.trim()).filter(Boolean)
  return items.length > 0 ? items : undefined
}

/**
 * Build a `Config` object from environment variables (used by the stdio MCP
 * server and CLI entrypoints).
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const cfg: Config = {}
  if (env['WEKNORA_BASE_URL']?.trim()) cfg.baseUrl = env['WEKNORA_BASE_URL'].trim()
  if (env['WEKNORA_ADMIN_API_KEY']?.trim()) cfg.apiKey = env['WEKNORA_ADMIN_API_KEY'].trim()
  if (env['WEKNORA_ADMIN_TENANT_ID']?.trim()) cfg.tenantId = env['WEKNORA_ADMIN_TENANT_ID'].trim()
  if (env['WEKNORA_ADMIN_DEFAULT_KB_ID']?.trim()) {
    cfg.defaultKnowledgeBaseId = env['WEKNORA_ADMIN_DEFAULT_KB_ID'].trim()
  }
  const allowedKbs = parseCsvEnv(env['WEKNORA_ADMIN_ALLOWED_KB_IDS'])
  if (allowedKbs !== undefined) cfg.allowedKnowledgeBaseIds = allowedKbs
  const allowedRoots = parseCsvEnv(env['WEKNORA_ADMIN_ALLOWED_UPLOAD_ROOTS'])
  if (allowedRoots !== undefined) cfg.allowedUploadRoots = allowedRoots
  if (env['WEKNORA_ADMIN_TOOL_PREFIX']?.trim()) cfg.toolPrefix = env['WEKNORA_ADMIN_TOOL_PREFIX'].trim()

  const tools: ToolToggles = {}
  let hasTools = false
  if (env['WEKNORA_ADMIN_ENABLE_DESTRUCTIVE'] === 'true') {
    tools.deleteDocument = true
    tools.deleteChunk = true
    tools.deleteTag = true
    hasTools = true
  }
  if (env['WEKNORA_ADMIN_ENABLE_KB_MANAGEMENT'] === 'true') {
    tools.createKnowledgeBase = true
    tools.updateKnowledgeBase = true
    hasTools = true
  }
  if (env['WEKNORA_ADMIN_ENABLE_DELETE_KB'] === 'true') {
    tools.deleteKnowledgeBase = true
    hasTools = true
  }

  const rawToolsJson = env['WEKNORA_ADMIN_TOOLS_JSON']?.trim()
  if (rawToolsJson) {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawToolsJson)
    } catch {
      throw new ConfigError(['WEKNORA_ADMIN_TOOLS_JSON must be valid JSON'])
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ConfigError(['WEKNORA_ADMIN_TOOLS_JSON must be a JSON object of tool toggles'])
    }
    Object.assign(tools, parsed)
    hasTools = true
  }

  if (hasTools) cfg.tools = tools
  return cfg
}

/**
 * Apply defaults and reject an unusable configuration while the plugin loads,
 * so misconfigurations surface at boot instead of inside a model tool call.
 */
export function resolveConfig(raw: Config | undefined): ResolvedConfig {
  const violations: string[] = []
  const config = raw ?? {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new ConfigError(['config must be an object'])
  }

  const baseUrlInput = optionalString(config.baseUrl, 'baseUrl', violations) ?? DEFAULTS.baseUrl
  let baseUrl: string = DEFAULTS.baseUrl
  try {
    const url = new URL(normalizeBaseUrl(baseUrlInput))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      violations.push(`baseUrl must use http or https, received ${url.protocol}`)
    }
    baseUrl = url.toString().replace(/\/+$/, '')
  } catch {
    violations.push(`baseUrl must be an absolute URL, received ${JSON.stringify(baseUrlInput)}`)
  }

  const toolPrefix = optionalString(config.toolPrefix, 'toolPrefix', violations) ?? DEFAULTS.toolPrefix
  if (!TOOL_PREFIX.test(toolPrefix)) {
    violations.push(`toolPrefix must match ${String(TOOL_PREFIX)}, received ${JSON.stringify(toolPrefix)}`)
  }

  const toolToggles = config.tools ?? {}
  if (typeof toolToggles !== 'object' || Array.isArray(toolToggles)) {
    violations.push('tools must be an object of booleans')
  }

  const defaultKnowledgeBaseId = optionalString(config.defaultKnowledgeBaseId, 'defaultKnowledgeBaseId', violations)
  const allowedKnowledgeBaseIds = stringList(config.allowedKnowledgeBaseIds, 'allowedKnowledgeBaseIds', violations) ?? []
  if (
    defaultKnowledgeBaseId !== undefined
    && allowedKnowledgeBaseIds.length > 0
    && !allowedKnowledgeBaseIds.includes(defaultKnowledgeBaseId)
  ) {
    violations.push(
      `defaultKnowledgeBaseId (${JSON.stringify(defaultKnowledgeBaseId)}) must be included in allowedKnowledgeBaseIds`,
    )
  }

  const rawRoots = stringList(config.allowedUploadRoots, 'allowedUploadRoots', violations) ?? []
  const allowedUploadRoots = rawRoots.map(root => path.resolve(root))

  const resolved: ResolvedConfig = {
    baseUrl,
    apiKey: optionalString(config.apiKey, 'apiKey', violations),
    tenantId: optionalString(config.tenantId, 'tenantId', violations),
    defaultKnowledgeBaseId,
    allowedKnowledgeBaseIds,
    allowedUploadRoots,
    maxUploadBytes: positiveInt(config.maxUploadBytes, 'maxUploadBytes', violations) ?? DEFAULTS.maxUploadBytes,
    requestTimeoutMs: positiveInt(config.requestTimeoutMs, 'requestTimeoutMs', violations) ?? DEFAULTS.requestTimeoutMs,
    uploadTimeoutMs: positiveInt(config.uploadTimeoutMs, 'uploadTimeoutMs', violations) ?? DEFAULTS.uploadTimeoutMs,
    pollIntervalMs: positiveInt(config.pollIntervalMs, 'pollIntervalMs', violations) ?? DEFAULTS.pollIntervalMs,
    pollTimeoutMs: positiveInt(config.pollTimeoutMs, 'pollTimeoutMs', violations) ?? DEFAULTS.pollTimeoutMs,
    toolPrefix,
    tools: {
      listDocuments: toggle(toolToggles.listDocuments, 'tools.listDocuments', true, violations),
      getDocument: toggle(toolToggles.getDocument, 'tools.getDocument', true, violations),
      uploadFile: toggle(toolToggles.uploadFile, 'tools.uploadFile', true, violations),
      importUrl: toggle(toolToggles.importUrl, 'tools.importUrl', true, violations),
      saveMarkdown: toggle(toolToggles.saveMarkdown, 'tools.saveMarkdown', true, violations),
      reparseDocument: toggle(toolToggles.reparseDocument, 'tools.reparseDocument', true, violations),
      deleteDocument: toggle(toolToggles.deleteDocument, 'tools.deleteDocument', false, violations),
      listTags: toggle(toolToggles.listTags, 'tools.listTags', true, violations),
      createTag: toggle(toolToggles.createTag, 'tools.createTag', true, violations),
      updateTag: toggle(toolToggles.updateTag, 'tools.updateTag', true, violations),
      deleteTag: toggle(toolToggles.deleteTag, 'tools.deleteTag', false, violations),
      setDocumentTags: toggle(toolToggles.setDocumentTags, 'tools.setDocumentTags', true, violations),
      listChunks: toggle(toolToggles.listChunks, 'tools.listChunks', true, violations),
      getChunk: toggle(toolToggles.getChunk, 'tools.getChunk', true, violations),
      updateChunk: toggle(toolToggles.updateChunk, 'tools.updateChunk', true, violations),
      deleteChunk: toggle(toolToggles.deleteChunk, 'tools.deleteChunk', false, violations),
      getKnowledgeBase: toggle(toolToggles.getKnowledgeBase, 'tools.getKnowledgeBase', true, violations),
      createKnowledgeBase: toggle(toolToggles.createKnowledgeBase, 'tools.createKnowledgeBase', false, violations),
      updateKnowledgeBase: toggle(toolToggles.updateKnowledgeBase, 'tools.updateKnowledgeBase', false, violations),
      deleteKnowledgeBase: toggle(toolToggles.deleteKnowledgeBase, 'tools.deleteKnowledgeBase', false, violations),
    },
  }

  if (!Object.values(resolved.tools).some(Boolean)) {
    violations.push('at least one tool must stay enabled; remove the plugin row instead of disabling all of them')
  }
  if (violations.length > 0) throw new ConfigError(violations)
  return resolved
}
