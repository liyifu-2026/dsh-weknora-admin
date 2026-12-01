import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import pluginDefault, {
  Config,
  ConfigError,
  DEFAULT_TOOL_TOGGLES,
  configFromEnv,
  normalizeBaseUrl,
  resolveConfig,
} from '../dist/index.js'

const NO_ENV = { env: false }

test('base URLs are normalized to an API root', () => {
  assert.equal(normalizeBaseUrl('https://kb.example.com/'), 'https://kb.example.com/api/v1')
  assert.equal(normalizeBaseUrl('https://kb.example.com/api/v1/'), 'https://kb.example.com/api/v1')
  assert.equal(normalizeBaseUrl('http://localhost:8080/api/v2'), 'http://localhost:8080/api/v2')
})

test('missing apiKey fails at load time unless provided by config or env fallback', () => {
  assert.throws(
    () => resolveConfig(undefined, NO_ENV),
    error => error instanceof ConfigError && error.message.includes('apiKey is required'),
  )
  assert.throws(
    () => resolveConfig({ apiKey: '   ' }, { env: {} }),
    error => error instanceof ConfigError && error.message.includes('apiKey is required'),
  )

  const fromEnvFallback = resolveConfig({}, { env: { WEKNORA_ADMIN_API_KEY: 'sk-from-env' } })
  assert.equal(fromEnvFallback.apiKey, 'sk-from-env')

  const explicitOverridesEnv = resolveConfig(
    { apiKey: 'sk-explicit' },
    { env: { WEKNORA_ADMIN_API_KEY: 'sk-from-env' } },
  )
  assert.equal(explicitOverridesEnv.apiKey, 'sk-explicit')
})

test('minimal config keeps 9 core tools enabled and all opt-in switches disabled', () => {
  const resolved = resolveConfig({ apiKey: 'sk-test' }, NO_ENV)
  assert.equal(resolved.baseUrl, 'http://localhost:8080/api/v1')
  assert.equal(resolved.apiKey, 'sk-test')
  assert.equal(resolved.tenantId, undefined)
  assert.equal(resolved.defaultKnowledgeBaseId, undefined)
  assert.deepEqual(resolved.allowedKnowledgeBaseIds, [])
  assert.deepEqual(resolved.allowedUploadRoots, [])
  assert.equal(resolved.allowPrivateImportUrls, false)
  assert.equal(resolved.maxUploadBytes, 50 * 1024 * 1024)
  assert.equal(resolved.requestTimeoutMs, 30_000)
  assert.equal(resolved.uploadTimeoutMs, 120_000)
  assert.equal(resolved.pollIntervalMs, 2_000)
  assert.equal(resolved.pollTimeoutMs, 120_000)
  assert.equal(resolved.toolPrefix, 'weknora_admin')

  const defaultOn = [
    'listKnowledgeBases',
    'search',
    'listDocuments',
    'getDocument',
    'uploadFile',
    'importUrl',
    'saveMarkdown',
    'listChunks',
    'getChunk',
  ]
  const defaultOff = [
    'reparseDocument',
    'deleteDocument',
    'listTags',
    'createTag',
    'updateTag',
    'deleteTag',
    'setDocumentTags',
    'updateChunk',
    'deleteChunk',
    'getKnowledgeBase',
    'createKnowledgeBase',
    'updateKnowledgeBase',
    'deleteKnowledgeBase',
    'getDocumentStages',
    'chunkerPreview',
    'moveDocuments',
    'downloadDocuments',
    'faqRead',
    'faqWrite',
    'listFolders',
    'moveDocumentsToFolder',
  ]

  assert.equal(Object.keys(DEFAULT_TOOL_TOGGLES).length, 30)
  for (const key of defaultOn) {
    assert.equal(resolved.tools[key], true, `${key} should default to true`)
  }
  for (const key of defaultOff) {
    assert.equal(resolved.tools[key], false, `${key} should default to false`)
  }
})

test('configFromEnv reads env variables and group opt-in flags safely', () => {
  const cfg = configFromEnv({
    WEKNORA_BASE_URL: 'https://wk.internal',
    WEKNORA_ADMIN_API_KEY: 'sk-admin',
    WEKNORA_ADMIN_TENANT_ID: '7',
    WEKNORA_ADMIN_DEFAULT_KB_ID: 'kb-1',
    WEKNORA_ADMIN_ALLOWED_KB_IDS: 'kb-1, kb-2',
    WEKNORA_ADMIN_ALLOWED_UPLOAD_ROOTS: './docs',
    WEKNORA_ADMIN_ALLOW_PRIVATE_URLS: 'true',
    WEKNORA_ADMIN_TOOL_PREFIX: 'wk',
    WEKNORA_ADMIN_ENABLE_TAGS: 'true',
    WEKNORA_ADMIN_ENABLE_MAINTENANCE: 'true',
    WEKNORA_ADMIN_ENABLE_DESTRUCTIVE: 'true',
    WEKNORA_ADMIN_ENABLE_KB_MANAGEMENT: 'true',
  })
  const resolved = resolveConfig(cfg, NO_ENV)
  assert.equal(resolved.baseUrl, 'https://wk.internal/api/v1')
  assert.equal(resolved.apiKey, 'sk-admin')
  assert.equal(resolved.tenantId, '7')
  assert.equal(resolved.defaultKnowledgeBaseId, 'kb-1')
  assert.deepEqual(resolved.allowedKnowledgeBaseIds, ['kb-1', 'kb-2'])
  assert.deepEqual(resolved.allowedUploadRoots, [path.resolve('./docs')])
  assert.equal(resolved.allowPrivateImportUrls, true)
  assert.equal(resolved.toolPrefix, 'wk')

  for (const key of [
    'listTags',
    'createTag',
    'updateTag',
    'setDocumentTags',
    'reparseDocument',
    'updateChunk',
    'getKnowledgeBase',
    'deleteDocument',
    'deleteChunk',
    'deleteTag',
    'createKnowledgeBase',
    'updateKnowledgeBase',
  ]) {
    assert.equal(resolved.tools[key], true, `${key} should be enabled by env group flags`)
  }
  // deleteKnowledgeBase stays false unless WEKNORA_ADMIN_ENABLE_DELETE_KB === 'true'
  assert.equal(resolved.tools.deleteKnowledgeBase, false)

  const withDeleteKb = resolveConfig(
    { apiKey: 'sk-admin' },
    {
      env: {
        WEKNORA_ADMIN_ENABLE_DELETE_KB: 'true',
        WEKNORA_ADMIN_TOOLS_JSON: '{"uploadFile":false}',
      },
    },
  )
  assert.equal(withDeleteKb.tools.deleteKnowledgeBase, true)
  assert.equal(withDeleteKb.tools.uploadFile, false)

  assert.throws(
    () => configFromEnv({ WEKNORA_ADMIN_TOOLS_JSON: '{bad-json' }),
    error => error instanceof ConfigError && error.message.includes('WEKNORA_ADMIN_TOOLS_JSON'),
  )
})

test('rejects unknown tool toggle keys in config.tools and WEKNORA_ADMIN_TOOLS_JSON', () => {
  assert.throws(
    () => resolveConfig({ apiKey: 'sk-test', tools: { deletDocument: true } }, NO_ENV),
    error => error instanceof ConfigError && error.message.includes('unknown tool toggle "tools.deletDocument"'),
  )

  assert.throws(
    () => resolveConfig(
      { apiKey: 'sk-test' },
      { env: { WEKNORA_ADMIN_TOOLS_JSON: '{"unknownToggle":true}' } },
    ),
    error => error instanceof ConfigError && error.message.includes('unknown tool toggle "tools.unknownToggle"'),
  )
})

test('rejects defaultKnowledgeBaseId outside allowedKnowledgeBaseIds', () => {
  assert.throws(
    () => resolveConfig(
      { apiKey: 'sk-test', defaultKnowledgeBaseId: 'kb-other', allowedKnowledgeBaseIds: ['kb-main'] },
      NO_ENV,
    ),
    error => error instanceof ConfigError && error.message.includes('defaultKnowledgeBaseId'),
  )
})

test('resolves allowedUploadRoots to absolute paths and rejects invalid fields', () => {
  const resolved = resolveConfig({ apiKey: 'sk-test', allowedUploadRoots: ['./docs'] }, NO_ENV)
  assert.equal(resolved.allowedUploadRoots[0], path.resolve('./docs'))

  assert.throws(
    () => resolveConfig({
      apiKey: 'sk-test',
      baseUrl: 'ftp://kb.example.com',
      toolPrefix: 'Bad-Prefix',
      maxUploadBytes: 0,
      tools: {
        listKnowledgeBases: false,
        search: false,
        listDocuments: false,
        getDocument: false,
        uploadFile: false,
        importUrl: false,
        saveMarkdown: false,
        listChunks: false,
        getChunk: false,
      },
    }, NO_ENV),
    error => (
      error instanceof ConfigError
      && error.message.includes('baseUrl')
      && error.message.includes('toolPrefix')
      && error.message.includes('maxUploadBytes')
      && error.message.includes('at least one tool must stay enabled')
    ),
  )
})

test('exports Schemastery Config schema and DSH default plugin descriptor', () => {
  assert.equal(pluginDefault.name, 'dsh-weknora-admin')
  assert.deepEqual(pluginDefault.inject, ['tools'])
  assert.equal(pluginDefault.Config, Config)
  assert.equal(typeof pluginDefault.apply, 'function')

  const parsed = Config({ apiKey: 'sk-ui', baseUrl: 'https://kb.example.com' })
  assert.equal(parsed.apiKey, 'sk-ui')
  assert.equal(parsed.toolPrefix, 'weknora_admin')
  assert.equal(parsed.allowPrivateImportUrls, false)
  assert.equal(parsed.tools.listDocuments, true)
  assert.equal(parsed.tools.deleteDocument, false)

  const serialized = Config.toJSON()
  assert.equal(typeof serialized, 'object')
  assert.ok(serialized !== null && 'refs' in serialized)
})
