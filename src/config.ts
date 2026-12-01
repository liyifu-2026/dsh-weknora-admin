/** Plugin configuration: Schemastery schema, defaults, env loader, and load-time validation. */

import path from 'node:path'
import z from '@deepseek-ai/schemastery'

/** Which tools the plugin registers. Omitted entries keep their default. */
export interface ToolToggles {
  listKnowledgeBases?: boolean
  search?: boolean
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
  getDocumentStages?: boolean
  chunkerPreview?: boolean
  moveDocuments?: boolean
  downloadDocuments?: boolean
  faqRead?: boolean
  faqWrite?: boolean
  listFolders?: boolean
  moveDocumentsToFolder?: boolean
}

/**
 * Default per-tool registration switches.
 * Only the 9 core inspection/ingestion/search tools start enabled to keep prompt schema size small
 * and keep destructive/overwrite/tag/KB-mutation actions opt-in.
 */
export const DEFAULT_TOOL_TOGGLES: Readonly<Required<ToolToggles>> = {
  listKnowledgeBases: true,
  search: true,
  listDocuments: true,
  getDocument: true,
  uploadFile: true,
  importUrl: true,
  saveMarkdown: true,
  reparseDocument: false,
  deleteDocument: false,
  listTags: false,
  createTag: false,
  updateTag: false,
  deleteTag: false,
  setDocumentTags: false,
  listChunks: true,
  getChunk: true,
  updateChunk: false,
  deleteChunk: false,
  getKnowledgeBase: false,
  createKnowledgeBase: false,
  updateKnowledgeBase: false,
  deleteKnowledgeBase: false,
  getDocumentStages: false,
  chunkerPreview: false,
  moveDocuments: false,
  downloadDocuments: false,
  faqRead: false,
  faqWrite: false,
  listFolders: false,
  moveDocumentsToFolder: false,
}

const KNOWN_TOOL_TOGGLE_KEYS = new Set<string>(Object.keys(DEFAULT_TOOL_TOGGLES))

/** User-supplied configuration, as written in a Cordis patch row, DSH Settings UI, or JSON config file. */
export interface Config {
  /** WeKnora API root, with or without the `/api/v1` suffix. */
  baseUrl?: string
  /** Workspace or platform API key, sent as `X-API-Key` (required at load time or via `WEKNORA_ADMIN_API_KEY`). */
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
   * When empty, falls back at runtime to the active DSH session workspace (`agent.session.header.cwd`),
   * or `process.cwd()` outside a session.
   */
  allowedUploadRoots?: string[]
  /**
   * Allow `import_url` to target loopback, link-local, or private intranet IP addresses.
   * Defaults to `false` as a defense-in-depth guard alongside server-side SSRF checks.
   */
  allowPrivateImportUrls?: boolean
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
  apiKey: string
  tenantId: string | undefined
  defaultKnowledgeBaseId: string | undefined
  allowedKnowledgeBaseIds: string[]
  allowedUploadRoots: string[]
  allowPrivateImportUrls: boolean
  maxUploadBytes: number
  requestTimeoutMs: number
  uploadTimeoutMs: number
  pollIntervalMs: number
  pollTimeoutMs: number
  toolPrefix: string
  tools: Required<ToolToggles>
}

export interface ResolveConfigOptions {
  /**
   * Environment source used as fallback for unset fields in `resolveConfig`.
   * Defaults to `process.env`; pass `false` to disable environment fallback.
   */
  env?: NodeJS.ProcessEnv | false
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

const API_ROOT = /\/api\/v\d+$/
const TOOL_PREFIX = /^[a-z][a-z0-9_]*$/

/** Schemastery schema exported for DeepSeek Harness Plugin Manager / Settings UI forms. */
export const Config = z.object({
  baseUrl: z.string().description('WeKnora API 地址（支持根地址或 /api/v1，未填时读取 WEKNORA_BASE_URL 或默认 http://localhost:8080/api/v1）'),
  apiKey: z.string().role('secret').description('WeKnora API Key（必填，未填时读取 WEKNORA_ADMIN_API_KEY；日常入库需 retrieve + ingest 权限）'),
  tenantId: z.string().description('可选工作空间 Tenant ID（仅平台级 API Key 需要，未填时读取 WEKNORA_ADMIN_TENANT_ID）'),
  defaultKnowledgeBaseId: z.string().description('默认目标知识库 ID（工具调用省略 knowledge_base_id 时使用）'),
  allowedKnowledgeBaseIds: z.array(z.string()).description('写入白名单知识库 ID 列表（非空时限制所有操作仅限列表内知识库）'),
  allowedUploadRoots: z.array(z.string()).description('允许本地上传的根目录列表（留空时优先回退当前会话工作区，再回退进程 cwd）'),
  allowPrivateImportUrls: z.boolean().default(false).description('是否允许 import_url 抓取内网/回环地址（默认 false，仅内网环境按需开启）'),
  maxUploadBytes: z.number().step(1).min(1).default(DEFAULTS.maxUploadBytes).description('单次本地上传最大字节数（默认 50MB）'),
  requestTimeoutMs: z.number().step(1).min(1).default(DEFAULTS.requestTimeoutMs).description('普通 API 请求超时毫秒数'),
  uploadTimeoutMs: z.number().step(1).min(1).default(DEFAULTS.uploadTimeoutMs).description('文件上传/URL 导入超时毫秒数'),
  pollIntervalMs: z.number().step(1).min(1).default(DEFAULTS.pollIntervalMs).description('wait=true 轮询解析状态间隔毫秒数'),
  pollTimeoutMs: z.number().step(1).min(1).default(DEFAULTS.pollTimeoutMs).description('wait=true 最大等待超时毫秒数'),
  toolPrefix: z.string().pattern(TOOL_PREFIX).default(DEFAULTS.toolPrefix).description('工具名前缀（默认 weknora_admin，避免与只读检索插件冲突）'),
  tools: z.object({
    listKnowledgeBases: z.boolean().default(DEFAULT_TOOL_TOGGLES.listKnowledgeBases).description('列出当前凭据可见的知识库'),
    search: z.boolean().default(DEFAULT_TOOL_TOGGLES.search).description('混合检索知识库片段原文与得分（用于验收召回效果）'),
    listDocuments: z.boolean().default(DEFAULT_TOOL_TOGGLES.listDocuments).description('列出知识库文档'),
    getDocument: z.boolean().default(DEFAULT_TOOL_TOGGLES.getDocument).description('查询文档元数据与解析进度（支持 wait 轮询）'),
    uploadFile: z.boolean().default(DEFAULT_TOOL_TOGGLES.uploadFile).description('上传本地文件入库'),
    importUrl: z.boolean().default(DEFAULT_TOOL_TOGGLES.importUrl).description('通过 URL 导入网页或文件'),
    saveMarkdown: z.boolean().default(DEFAULT_TOOL_TOGGLES.saveMarkdown).description('新建或覆盖手工 Markdown 文档（覆盖须经 DSH 人工批准）'),
    reparseDocument: z.boolean().default(DEFAULT_TOOL_TOGGLES.reparseDocument).description('重解析文档并清空手工分块修改（默认关闭，须经 DSH 人工批准）'),
    deleteDocument: z.boolean().default(DEFAULT_TOOL_TOGGLES.deleteDocument).description('删除指定文档（默认关闭，须经 DSH 人工批准）'),
    listTags: z.boolean().default(DEFAULT_TOOL_TOGGLES.listTags).description('列出知识库标签（默认关闭）'),
    createTag: z.boolean().default(DEFAULT_TOOL_TOGGLES.createTag).description('新建标签（默认关闭）'),
    updateTag: z.boolean().default(DEFAULT_TOOL_TOGGLES.updateTag).description('修改标签名称/颜色/排序（默认关闭）'),
    deleteTag: z.boolean().default(DEFAULT_TOOL_TOGGLES.deleteTag).description('高危删除：删除标签（默认关闭，需 confirm: true）'),
    setDocumentTags: z.boolean().default(DEFAULT_TOOL_TOGGLES.setDocumentTags).description('为文档增删/替换标签（默认关闭）'),
    listChunks: z.boolean().default(DEFAULT_TOOL_TOGGLES.listChunks).description('列出文档分块与修订号'),
    getChunk: z.boolean().default(DEFAULT_TOOL_TOGGLES.getChunk).description('读取单个分块完整内容与修订号'),
    updateChunk: z.boolean().default(DEFAULT_TOOL_TOGGLES.updateChunk).description('修改分块正文或启停状态（默认关闭，带乐观锁）'),
    deleteChunk: z.boolean().default(DEFAULT_TOOL_TOGGLES.deleteChunk).description('高危删除：删除单个分块（默认关闭，需 confirm: true）'),
    getKnowledgeBase: z.boolean().default(DEFAULT_TOOL_TOGGLES.getKnowledgeBase).description('查看知识库配置与计数（默认关闭）'),
    createKnowledgeBase: z.boolean().default(DEFAULT_TOOL_TOGGLES.createKnowledgeBase).description('创建知识库（默认关闭，需 manage_kbs 权限）'),
    updateKnowledgeBase: z.boolean().default(DEFAULT_TOOL_TOGGLES.updateKnowledgeBase).description('更新知识库设置（默认关闭，需 manage_kbs 权限）'),
    deleteKnowledgeBase: z.boolean().default(DEFAULT_TOOL_TOGGLES.deleteKnowledgeBase).description('高危删除：永久删除整个知识库（默认关闭，需精确匹配库名）'),
    getDocumentStages: z.boolean().default(false).description('查看文档解析阶段和最近错误'),
    chunkerPreview: z.boolean().default(false).description('预览样本文本的分块效果'),
    moveDocuments: z.boolean().default(false).description('查看迁移目标和进度，跨库移动须经 DSH 人工批准'),
    downloadDocuments: z.boolean().default(false).description('下载文档原件或同库 ZIP 到会话工作区'),
    faqRead: z.boolean().default(false).description('查看、搜索和导出 FAQ'),
    faqWrite: z.boolean().default(false).description('新增和导入 FAQ，批量写入、更新及删除须经 DSH 人工批准'),
    listFolders: z.boolean().default(false).description('查看文档库文件夹树'),
    moveDocumentsToFolder: z.boolean().default(false).description('在同一库内调整文档归类'),
  }).collapse().description('各工具启用开关（默认启用 9 个核心盘点/检索/入库/查看工具）'),
})

/** Thrown when a patch row, UI form, or env config configures this plugin in a way it cannot serve. */
export class ConfigError extends Error {
  constructor(violations: string[]) {
    super(`dsh-weknora-admin configuration is invalid:\n  - ${violations.join('\n  - ')}`)
    this.name = 'ConfigError'
  }
}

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
 * server, CLI entrypoints, and as fallback inside `resolveConfig`).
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
  if (env['WEKNORA_ADMIN_ALLOW_PRIVATE_URLS'] === 'true') {
    cfg.allowPrivateImportUrls = true
  }
  if (env['WEKNORA_ADMIN_TOOL_PREFIX']?.trim()) cfg.toolPrefix = env['WEKNORA_ADMIN_TOOL_PREFIX'].trim()

  const tools: ToolToggles = {}
  let hasTools = false
  if (env['WEKNORA_ADMIN_ENABLE_TAGS'] === 'true') {
    tools.listTags = true
    tools.createTag = true
    tools.updateTag = true
    tools.setDocumentTags = true
    hasTools = true
  }
  if (env['WEKNORA_ADMIN_ENABLE_MAINTENANCE'] === 'true') {
    tools.reparseDocument = true
    tools.updateChunk = true
    tools.getKnowledgeBase = true
    hasTools = true
  }
  if (env['WEKNORA_ADMIN_ENABLE_DESTRUCTIVE'] === 'true') {
    tools.deleteDocument = true
    tools.deleteChunk = true
    tools.deleteTag = true
    hasTools = true
  }
  if (env['WEKNORA_ADMIN_ENABLE_KB_MANAGEMENT'] === 'true') {
    tools.getKnowledgeBase = true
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
 * Apply env fallbacks, defaults, and reject an unusable configuration while
 * the plugin loads, so misconfigurations surface at boot instead of inside a
 * model tool call.
 */
export function resolveConfig(
  raw: Config | undefined,
  options: ResolveConfigOptions = {},
): ResolvedConfig {
  const violations: string[] = []
  const config = raw ?? {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new ConfigError(['config must be an object'])
  }

  const envCfg = options.env === false ? {} : configFromEnv(options.env ?? process.env)

  const baseUrlInput = optionalString(config.baseUrl, 'baseUrl', violations)
    ?? envCfg.baseUrl
    ?? DEFAULTS.baseUrl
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

  const beforeApiKeyViolations = violations.length
  const rawApiKey = optionalString(config.apiKey, 'apiKey', violations)
  const hadApiKeyTypeError = violations.length > beforeApiKeyViolations
  const apiKey = rawApiKey ?? envCfg.apiKey
  if (apiKey === undefined && !hadApiKeyTypeError) {
    violations.push('apiKey is required (configure apiKey in plugin settings or set WEKNORA_ADMIN_API_KEY)')
  }

  const tenantId = optionalString(config.tenantId, 'tenantId', violations) ?? envCfg.tenantId
  const defaultKnowledgeBaseId = optionalString(config.defaultKnowledgeBaseId, 'defaultKnowledgeBaseId', violations)
    ?? envCfg.defaultKnowledgeBaseId

  const toolPrefix = optionalString(config.toolPrefix, 'toolPrefix', violations)
    ?? envCfg.toolPrefix
    ?? DEFAULTS.toolPrefix
  if (!TOOL_PREFIX.test(toolPrefix)) {
    violations.push(`toolPrefix must match ${String(TOOL_PREFIX)}, received ${JSON.stringify(toolPrefix)}`)
  }

  const rawToolsVal: unknown = config.tools
  const rawToolsValid = rawToolsVal === undefined
    || (typeof rawToolsVal === 'object' && rawToolsVal !== null && !Array.isArray(rawToolsVal))
  if (!rawToolsValid) {
    violations.push('tools must be an object of booleans')
  }
  const rawTools = rawToolsValid && rawToolsVal !== undefined ? rawToolsVal as Record<string, unknown> : {}
  const envTools = (envCfg.tools ?? {}) as Record<string, unknown>
  const mergedRawTools: Record<string, unknown> = {
    ...envTools,
    ...rawTools,
  }
  for (const key of Object.keys(mergedRawTools)) {
    if (!KNOWN_TOOL_TOGGLE_KEYS.has(key)) {
      violations.push(`unknown tool toggle "tools.${key}"`)
    }
  }

  const allowedKnowledgeBaseIds = config.allowedKnowledgeBaseIds !== undefined
    ? (stringList(config.allowedKnowledgeBaseIds, 'allowedKnowledgeBaseIds', violations) ?? [])
    : (envCfg.allowedKnowledgeBaseIds ?? [])
  if (
    defaultKnowledgeBaseId !== undefined
    && allowedKnowledgeBaseIds.length > 0
    && !allowedKnowledgeBaseIds.includes(defaultKnowledgeBaseId)
  ) {
    violations.push(
      `defaultKnowledgeBaseId (${JSON.stringify(defaultKnowledgeBaseId)}) must be included in allowedKnowledgeBaseIds`,
    )
  }

  const rawRoots = config.allowedUploadRoots !== undefined
    ? (stringList(config.allowedUploadRoots, 'allowedUploadRoots', violations) ?? [])
    : (envCfg.allowedUploadRoots ?? [])
  const allowedUploadRoots = rawRoots.map(root => path.resolve(root))

  const allowPrivateImportUrls = config.allowPrivateImportUrls !== undefined
    ? toggle(config.allowPrivateImportUrls, 'allowPrivateImportUrls', false, violations)
    : (envCfg.allowPrivateImportUrls ?? false)

  const resolvedToggle = (key: keyof ToolToggles): boolean => {
    const candidate = rawTools[key] !== undefined ? rawTools[key] : envTools[key]
    return toggle(candidate, `tools.${key}`, DEFAULT_TOOL_TOGGLES[key], violations)
  }

  const resolved: ResolvedConfig = {
    baseUrl,
    apiKey: apiKey ?? '',
    tenantId,
    defaultKnowledgeBaseId,
    allowedKnowledgeBaseIds,
    allowedUploadRoots,
    allowPrivateImportUrls,
    maxUploadBytes: positiveInt(config.maxUploadBytes, 'maxUploadBytes', violations) ?? DEFAULTS.maxUploadBytes,
    requestTimeoutMs: positiveInt(config.requestTimeoutMs, 'requestTimeoutMs', violations) ?? DEFAULTS.requestTimeoutMs,
    uploadTimeoutMs: positiveInt(config.uploadTimeoutMs, 'uploadTimeoutMs', violations) ?? DEFAULTS.uploadTimeoutMs,
    pollIntervalMs: positiveInt(config.pollIntervalMs, 'pollIntervalMs', violations) ?? DEFAULTS.pollIntervalMs,
    pollTimeoutMs: positiveInt(config.pollTimeoutMs, 'pollTimeoutMs', violations) ?? DEFAULTS.pollTimeoutMs,
    toolPrefix,
    tools: {
      listKnowledgeBases: resolvedToggle('listKnowledgeBases'),
      search: resolvedToggle('search'),
      listDocuments: resolvedToggle('listDocuments'),
      getDocument: resolvedToggle('getDocument'),
      uploadFile: resolvedToggle('uploadFile'),
      importUrl: resolvedToggle('importUrl'),
      saveMarkdown: resolvedToggle('saveMarkdown'),
      reparseDocument: resolvedToggle('reparseDocument'),
      deleteDocument: resolvedToggle('deleteDocument'),
      listTags: resolvedToggle('listTags'),
      createTag: resolvedToggle('createTag'),
      updateTag: resolvedToggle('updateTag'),
      deleteTag: resolvedToggle('deleteTag'),
      setDocumentTags: resolvedToggle('setDocumentTags'),
      listChunks: resolvedToggle('listChunks'),
      getChunk: resolvedToggle('getChunk'),
      updateChunk: resolvedToggle('updateChunk'),
      deleteChunk: resolvedToggle('deleteChunk'),
      getKnowledgeBase: resolvedToggle('getKnowledgeBase'),
      createKnowledgeBase: resolvedToggle('createKnowledgeBase'),
      updateKnowledgeBase: resolvedToggle('updateKnowledgeBase'),
      deleteKnowledgeBase: resolvedToggle('deleteKnowledgeBase'),
      getDocumentStages: resolvedToggle('getDocumentStages'),
      chunkerPreview: resolvedToggle('chunkerPreview'),
      moveDocuments: resolvedToggle('moveDocuments'),
      downloadDocuments: resolvedToggle('downloadDocuments'),
      faqRead: resolvedToggle('faqRead'),
      faqWrite: resolvedToggle('faqWrite'),
      listFolders: resolvedToggle('listFolders'),
      moveDocumentsToFolder: resolvedToggle('moveDocumentsToFolder'),
    },
  }

  if (!Object.values(resolved.tools).some(Boolean)) {
    violations.push('at least one tool must stay enabled; remove the plugin row instead of disabling all of them')
  }
  if (violations.length > 0) throw new ConfigError(violations)
  return resolved
}
