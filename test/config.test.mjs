import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { ConfigError, configFromEnv, normalizeBaseUrl, resolveConfig } from '../dist/index.js'

test('base URLs are normalized to an API root', () => {
  assert.equal(normalizeBaseUrl('https://kb.example.com/'), 'https://kb.example.com/api/v1')
  assert.equal(normalizeBaseUrl('https://kb.example.com/api/v1/'), 'https://kb.example.com/api/v1')
  assert.equal(normalizeBaseUrl('http://localhost:8080/api/v2'), 'http://localhost:8080/api/v2')
})

test('empty config resolves to documented defaults with destructive/kb-mgmt opt-in false', () => {
  const resolved = resolveConfig(undefined)
  assert.equal(resolved.baseUrl, 'http://localhost:8080/api/v1')
  assert.equal(resolved.apiKey, undefined)
  assert.equal(resolved.tenantId, undefined)
  assert.equal(resolved.defaultKnowledgeBaseId, undefined)
  assert.deepEqual(resolved.allowedKnowledgeBaseIds, [])
  assert.deepEqual(resolved.allowedUploadRoots, [])
  assert.equal(resolved.maxUploadBytes, 50 * 1024 * 1024)
  assert.equal(resolved.requestTimeoutMs, 30_000)
  assert.equal(resolved.uploadTimeoutMs, 120_000)
  assert.equal(resolved.pollIntervalMs, 2_000)
  assert.equal(resolved.pollTimeoutMs, 120_000)
  assert.equal(resolved.toolPrefix, 'weknora_admin')

  // Default-enabled (14 tools)
  for (const key of [
    'listDocuments', 'getDocument', 'uploadFile', 'importUrl', 'saveMarkdown', 'reparseDocument',
    'listTags', 'createTag', 'updateTag', 'setDocumentTags',
    'listChunks', 'getChunk', 'updateChunk', 'getKnowledgeBase',
  ]) {
    assert.equal(resolved.tools[key], true, `${key} should default to true`)
  }

  // Default-disabled opt-in tools (6 tools)
  for (const key of [
    'deleteDocument', 'deleteChunk', 'deleteTag',
    'createKnowledgeBase', 'updateKnowledgeBase', 'deleteKnowledgeBase',
  ]) {
    assert.equal(resolved.tools[key], false, `${key} should default to false`)
  }
})

test('configFromEnv reads env variables and opt-in flags safely', () => {
  const cfg = configFromEnv({
    WEKNORA_BASE_URL: 'https://wk.internal',
    WEKNORA_ADMIN_API_KEY: 'sk-admin',
    WEKNORA_ADMIN_TENANT_ID: '7',
    WEKNORA_ADMIN_DEFAULT_KB_ID: 'kb-1',
    WEKNORA_ADMIN_ALLOWED_KB_IDS: 'kb-1, kb-2',
    WEKNORA_ADMIN_ALLOWED_UPLOAD_ROOTS: './docs',
    WEKNORA_ADMIN_TOOL_PREFIX: 'wk',
    WEKNORA_ADMIN_ENABLE_DESTRUCTIVE: 'true',
    WEKNORA_ADMIN_ENABLE_KB_MANAGEMENT: 'true',
  })
  const resolved = resolveConfig(cfg)
  assert.equal(resolved.baseUrl, 'https://wk.internal/api/v1')
  assert.equal(resolved.apiKey, 'sk-admin')
  assert.equal(resolved.tenantId, '7')
  assert.equal(resolved.defaultKnowledgeBaseId, 'kb-1')
  assert.deepEqual(resolved.allowedKnowledgeBaseIds, ['kb-1', 'kb-2'])
  assert.deepEqual(resolved.allowedUploadRoots, [path.resolve('./docs')])
  assert.equal(resolved.toolPrefix, 'wk')
  assert.equal(resolved.tools.deleteDocument, true)
  assert.equal(resolved.tools.deleteChunk, true)
  assert.equal(resolved.tools.deleteTag, true)
  assert.equal(resolved.tools.createKnowledgeBase, true)
  assert.equal(resolved.tools.updateKnowledgeBase, true)
  // deleteKnowledgeBase stays false unless WEKNORA_ADMIN_ENABLE_DELETE_KB === 'true'
  assert.equal(resolved.tools.deleteKnowledgeBase, false)

  const withDeleteKb = resolveConfig(configFromEnv({
    WEKNORA_ADMIN_ENABLE_DELETE_KB: 'true',
    WEKNORA_ADMIN_TOOLS_JSON: '{"uploadFile":false}',
  }))
  assert.equal(withDeleteKb.tools.deleteKnowledgeBase, true)
  assert.equal(withDeleteKb.tools.uploadFile, false)

  assert.throws(
    () => configFromEnv({ WEKNORA_ADMIN_TOOLS_JSON: '{bad-json' }),
    error => error instanceof ConfigError && error.message.includes('WEKNORA_ADMIN_TOOLS_JSON'),
  )
})

test('rejects defaultKnowledgeBaseId outside allowedKnowledgeBaseIds', () => {
  assert.throws(
    () => resolveConfig({ defaultKnowledgeBaseId: 'kb-other', allowedKnowledgeBaseIds: ['kb-main'] }),
    error => error instanceof ConfigError && error.message.includes('defaultKnowledgeBaseId'),
  )
})

test('resolves allowedUploadRoots to absolute paths and rejects invalid fields', () => {
  const resolved = resolveConfig({ allowedUploadRoots: ['./docs'] })
  assert.equal(resolved.allowedUploadRoots[0], path.resolve('./docs'))

  assert.throws(
    () => resolveConfig({
      baseUrl: 'ftp://kb.example.com',
      toolPrefix: 'Bad-Prefix',
      maxUploadBytes: 0,
      tools: {
        listDocuments: false,
        getDocument: false,
        uploadFile: false,
        importUrl: false,
        saveMarkdown: false,
        reparseDocument: false,
        deleteDocument: false,
        listTags: false,
        createTag: false,
        updateTag: false,
        deleteTag: false,
        setDocumentTags: false,
        listChunks: false,
        getChunk: false,
        updateChunk: false,
        deleteChunk: false,
        getKnowledgeBase: false,
        createKnowledgeBase: false,
        updateKnowledgeBase: false,
        deleteKnowledgeBase: false,
      },
    }),
    error => (
      error instanceof ConfigError
      && error.message.includes('baseUrl')
      && error.message.includes('toolPrefix')
      && error.message.includes('maxUploadBytes')
      && error.message.includes('at least one tool must stay enabled')
    ),
  )
})
