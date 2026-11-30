import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WeknoraAdminClient, apply, createTools, getToolAnnotations, resolveConfig } from '../dist/index.js'
import { assertLosslessJson, assertSupportedSchema, validate } from './helpers/json-schema.mjs'

const NO_ENV = { env: false }
const APPROVAL_CONTEXT = { agent: { session: {} }, callId: 'tool-call-test' }

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function invoke(tool, args, execExtra = {}) {
  const value = await tool.execute(args, { signal: AbortSignal.timeout(2000), ...execExtra })
  assertLosslessJson(value, tool.name)
  assert.deepEqual(validate(tool.output.schema, value), [])
  const blocks = tool.output.render(args, value)
  assert.equal(Array.isArray(blocks), true)
  assert.equal(blocks[0]?.type, 'text')
  return { value, text: blocks.map(b => b.text).join('\n') }
}

const ALL_22_TOOLS = {
  listKnowledgeBases: true,
  search: true,
  listDocuments: true,
  getDocument: true,
  uploadFile: true,
  importUrl: true,
  saveMarkdown: true,
  reparseDocument: true,
  deleteDocument: true,
  listTags: true,
  createTag: true,
  updateTag: true,
  deleteTag: true,
  setDocumentTags: true,
  listChunks: true,
  getChunk: true,
  updateChunk: true,
  deleteChunk: true,
  getKnowledgeBase: true,
  createKnowledgeBase: true,
  updateKnowledgeBase: true,
  deleteKnowledgeBase: true,
}

test('default config registers 9 core tools; full opt-in registers all 22 within DSH schema subset', () => {
  const defaultCfg = resolveConfig({ apiKey: 'sk-test' }, NO_ENV)
  const defaultTools = createTools(new WeknoraAdminClient(defaultCfg), defaultCfg)
  assert.deepEqual(
    defaultTools.map(t => t.name),
    [
      'weknora_admin_list_knowledge_bases',
      'weknora_admin_search',
      'weknora_admin_list_documents',
      'weknora_admin_get_document',
      'weknora_admin_upload_file',
      'weknora_admin_import_url',
      'weknora_admin_save_markdown',
      'weknora_admin_list_chunks',
      'weknora_admin_get_chunk',
    ],
  )

  const fullCfg = resolveConfig({ apiKey: 'sk-test', tools: ALL_22_TOOLS }, NO_ENV)
  const allTools = createTools(new WeknoraAdminClient(fullCfg), fullCfg)
  assert.equal(allTools.length, 22)
  for (const tool of allTools) {
    assertSupportedSchema(tool.parameters, `${tool.name}.parameters`)
    assertSupportedSchema(tool.output.schema, `${tool.name}.output`)
  }
})

test('read/write concurrency safety and MCP tool annotations match tool semantics (including reparse)', () => {
  const cfg = resolveConfig({ apiKey: 'sk-test', tools: ALL_22_TOOLS }, NO_ENV)
  const tools = new Map(createTools(new WeknoraAdminClient(cfg), cfg).map(t => [t.name, t]))

  for (const readName of [
    'weknora_admin_list_knowledge_bases',
    'weknora_admin_search',
    'weknora_admin_list_documents',
    'weknora_admin_get_document',
    'weknora_admin_list_tags',
    'weknora_admin_list_chunks',
    'weknora_admin_get_chunk',
    'weknora_admin_get_knowledge_base',
  ]) {
    assert.equal(tools.get(readName).isConcurrencySafe({}), true)
    assert.equal(getToolAnnotations(readName, 'weknora_admin').readOnlyHint, true)
    assert.equal(getToolAnnotations(readName, 'weknora_admin').destructiveHint, false)
  }

  for (const delName of [
    'weknora_admin_reparse_document',
    'weknora_admin_delete_document',
    'weknora_admin_delete_chunk',
    'weknora_admin_delete_tag',
    'weknora_admin_delete_knowledge_base',
  ]) {
    assert.equal(tools.get(delName).isConcurrencySafe({}), false)
    assert.equal(getToolAnnotations(delName, 'weknora_admin').destructiveHint, true)
    assert.equal(getToolAnnotations(delName, 'weknora_admin').readOnlyHint, false)
  }
})

test('set_document_tags add and remove preserve existing tags before calling PUT /knowledge/tags', async () => {
  const requests = []
  const cfg = resolveConfig({
    apiKey: 'sk-test',
    allowedKnowledgeBaseIds: ['kb-1'],
    tools: { setDocumentTags: true },
  }, NO_ENV)
  const client = new WeknoraAdminClient(cfg, async (url, init) => {
    const reqUrl = new URL(String(url))
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method: init.method, path: reqUrl.pathname, body })
    if (init.method === 'GET' && reqUrl.pathname === '/api/v1/knowledge/doc-1') {
      return jsonResponse({
        success: true,
        data: {
          id: 'doc-1',
          knowledge_base_id: 'kb-1',
          title: 'A',
          tags: [{ id: 'tag-existing', name: 'existing' }, { id: 'tag-keep', name: 'keep' }],
        },
      })
    }
    if (init.method === 'PUT' && reqUrl.pathname === '/api/v1/knowledge/tags') {
      return jsonResponse({ success: true })
    }
    throw new Error(`Unexpected request: ${init.method} ${reqUrl.pathname}`)
  })

  const tools = new Map(createTools(client, cfg).map(t => [t.name, t]))
  const setTags = tools.get('weknora_admin_set_document_tags')

  const added = await invoke(setTags, {
    knowledge_ids: ['doc-1'],
    tag_ids: ['tag-new'],
    mode: 'add',
  })
  assert.equal(added.value.updated_count, 1)
  assert.deepEqual(requests.at(-1), {
    method: 'PUT',
    path: '/api/v1/knowledge/tags',
    body: {
      kb_id: 'kb-1',
      updates: { 'doc-1': ['tag-existing', 'tag-keep', 'tag-new'] },
    },
  })

  await invoke(setTags, {
    knowledge_ids: ['doc-1'],
    tag_ids: ['tag-existing'],
    mode: 'remove',
  })
  assert.deepEqual(requests.at(-1), {
    method: 'PUT',
    path: '/api/v1/knowledge/tags',
    body: {
      kb_id: 'kb-1',
      updates: { 'doc-1': ['tag-keep'] },
    },
  })
})

test('set_document_tags replace sends per-document updates instead of the shorthand body', async () => {
  const requests = []
  const cfg = resolveConfig({
    apiKey: 'sk-test',
    allowedKnowledgeBaseIds: ['kb-1'],
    tools: { setDocumentTags: true },
  }, NO_ENV)
  const client = new WeknoraAdminClient(cfg, async (url, init) => {
    const reqUrl = new URL(String(url))
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method: init.method, path: reqUrl.pathname, body })
    if (init.method === 'GET' && reqUrl.pathname === '/api/v1/knowledge/doc-1') {
      return jsonResponse({
        success: true,
        data: { id: 'doc-1', knowledge_base_id: 'kb-1', title: 'A', tags: [{ id: 'tag-old', name: 'old' }] },
      })
    }
    if (init.method === 'PUT' && reqUrl.pathname === '/api/v1/knowledge/tags') {
      return jsonResponse({ success: true })
    }
    throw new Error(`Unexpected request: ${init.method} ${reqUrl.pathname}`)
  })

  const tools = new Map(createTools(client, cfg).map(t => [t.name, t]))
  const replaced = await invoke(tools.get('weknora_admin_set_document_tags'), {
    knowledge_ids: ['doc-1'],
    tag_ids: ['tag-new'],
    mode: 'replace',
  })
  assert.equal(replaced.value.updated_count, 1)

  // The deployed servers reject the { knowledge_ids, tag_ids } shorthand with
  // "Updates failed on the 'required' tag", so replace must resolve the same
  // per-document updates body that add/remove use.
  assert.deepEqual(requests.at(-1), {
    method: 'PUT',
    path: '/api/v1/knowledge/tags',
    body: { kb_id: 'kb-1', updates: { 'doc-1': ['tag-new'] } },
  })
  await invoke(tools.get('weknora_admin_set_document_tags'), {
    knowledge_base_id: 'kb-1',
    knowledge_ids: ['doc-1'],
    tag_ids: [],
    mode: 'replace',
  })
  assert.deepEqual(requests.at(-1).body, { kb_id: 'kb-1', updates: { 'doc-1': [] } })
})

test('delete_tag never forwards force and does not advertise it', async () => {
  const requests = []
  const cfg = resolveConfig({
    apiKey: 'sk-test',
    allowedKnowledgeBaseIds: ['kb-1'],
    tools: { deleteTag: true },
  }, NO_ENV)
  const client = new WeknoraAdminClient(cfg, async (url, init) => {
    const reqUrl = new URL(String(url))
    requests.push({ method: init.method, path: reqUrl.pathname, search: reqUrl.search })
    if (init.method === 'DELETE' && reqUrl.pathname === '/api/v1/knowledge-bases/kb-1/tags/tag-1') {
      return jsonResponse({ success: true })
    }
    throw new Error(`Unexpected request: ${init.method} ${reqUrl.pathname}`)
  })

  const tools = new Map(createTools(client, cfg).map(t => [t.name, t]))
  const tool = tools.get('weknora_admin_delete_tag')
  assert.equal('force' in (tool.parameters.properties ?? {}), false)

  // A caller that still passes force must not get a cascading delete: the flag
  // is not read at all and never reaches the query string.
  const out = await invoke(tool, { tag_id: 'tag-1', confirm: true, force: true })
  assert.deepEqual(out.value, { deleted: true, knowledge_base_id: 'kb-1', tag_id: 'tag-1' })
  assert.equal(requests.at(-1).search, '')
})

test('upload_file falls back to agent.session.header.cwd and import_url blocks private URLs', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'weknora-session-upload-'))
  try {
    const filePath = join(workspace, 'note.md')
    await writeFile(filePath, '# Daily Note', 'utf8')

    const cfg = resolveConfig({
      apiKey: 'sk-test',
      defaultKnowledgeBaseId: 'kb-1',
    }, NO_ENV)
    const client = new WeknoraAdminClient(cfg, async url => {
      const reqUrl = new URL(String(url))
      if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-1/knowledge/file') {
        return jsonResponse({
          success: true,
          data: { id: 'doc-ws', knowledge_base_id: 'kb-1', title: 'note.md', parse_status: 'completed' },
        })
      }
      throw new Error(`Unexpected: ${reqUrl.pathname}`)
    })

    const tools = new Map(createTools(client, cfg).map(t => [t.name, t]))
    const uploaded = await invoke(
      tools.get('weknora_admin_upload_file'),
      { file_path: 'note.md' },
      { agent: { session: { header: { cwd: workspace } } } },
    )
    assert.equal(uploaded.value.document.knowledge_id, 'doc-ws')

    await assert.rejects(
      tools.get('weknora_admin_import_url').execute(
        { url: 'http://127.0.0.1:8080/internal' },
        { signal: AbortSignal.timeout(1000) },
      ),
      /private or loopback address/,
    )
    await assert.rejects(
      tools.get('weknora_admin_import_url').execute(
        { url: 'http://169.254.169.254/latest/meta-data/' },
        { signal: AbortSignal.timeout(1000) },
      ),
      /private or loopback address/,
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('document changes require one DSH approval each, while Markdown creation is immediate', async () => {
  const cfg = resolveConfig({
    apiKey: 'sk-test',
    defaultKnowledgeBaseId: 'kb-allowed',
    allowedKnowledgeBaseIds: ['kb-allowed'],
    tools: { reparseDocument: true, deleteDocument: true },
  }, NO_ENV)
  const approvals = []
  const writes = []
  let outcome = 'rejected'
  let updatedAt = 'before'
  let changeDuringApproval = false
  const cancellation = new AbortController()
  const client = new WeknoraAdminClient(cfg, async (url, init) => {
    const reqUrl = new URL(String(url))
    if (init.method !== 'GET') writes.push(reqUrl.pathname)
    if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed' && init.method === 'GET') {
      return jsonResponse({ success: true, data: { id: 'kb-allowed', name: 'Test KB' } })
    }
    if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed/knowledge/manual' && init.method === 'POST') {
      return jsonResponse({
        success: true,
        data: { id: 'doc-new', knowledge_base_id: 'kb-allowed', title: 'New', parse_status: 'completed' },
      })
    }
    if (reqUrl.pathname === '/api/v1/knowledge/doc-existing' && init.method === 'GET') {
      return jsonResponse({
        success: true,
        data: { id: 'doc-existing', knowledge_base_id: 'kb-allowed', title: 'Existing', updated_at: updatedAt },
      })
    }
    if (reqUrl.pathname === '/api/v1/knowledge/manual/doc-existing' && init.method === 'PUT') {
      return jsonResponse({
        success: true,
        data: { id: 'doc-existing', knowledge_base_id: 'kb-allowed', title: 'Updated', parse_status: 'completed' },
      })
    }
    if (reqUrl.pathname === '/api/v1/knowledge/doc-existing/reparse' && init.method === 'POST') {
      return jsonResponse({
        success: true,
        data: { id: 'doc-existing', knowledge_base_id: 'kb-allowed', title: 'Existing', parse_status: 'pending' },
      })
    }
    if (reqUrl.pathname === '/api/v1/knowledge/doc-existing' && init.method === 'DELETE') {
      return jsonResponse({ success: true })
    }
    throw new Error(`Unexpected: ${init.method} ${reqUrl.pathname}`)
  })

  const tools = new Map(createTools(client, cfg, async request => {
    approvals.push(request)
    if (changeDuringApproval) updatedAt = 'after'
    if (request.signal === cancellation.signal) cancellation.abort(new Error('Operator cancelled'))
    return outcome
  }).map(t => [t.name, t]))
  const saveMd = tools.get('weknora_admin_save_markdown')
  const reparse = tools.get('weknora_admin_reparse_document')
  const remove = tools.get('weknora_admin_delete_document')
  const overwrite = { knowledge_id: 'doc-existing', content: '# Replacement' }
  const reparseArgs = { knowledge_id: 'doc-existing' }
  const removeArgs = { knowledge_ids: ['doc-existing'] }

  const created = await invoke(saveMd, { title: 'New', content: '# New document' })
  assert.equal(created.value.action, 'create_markdown')
  assert.equal(approvals.length, 0)
  writes.length = 0

  for (const [tool, args] of [[saveMd, overwrite], [reparse, reparseArgs], [remove, removeArgs]]) {
    assert.equal('confirm' in tool.parameters.properties, false)
    await assert.rejects(invoke(tool, { ...args, confirm: true }), /requires an interactive DSH approval/)
    await assert.rejects(invoke(tool, args, APPROVAL_CONTEXT), /DSH approval rejected/)
  }
  outcome = 'unavailable'
  await assert.rejects(invoke(remove, removeArgs, APPROVAL_CONTEXT), /DSH approval unavailable/)
  outcome = 'allowed-once'
  await assert.rejects(
    invoke(reparse, reparseArgs, { ...APPROVAL_CONTEXT, signal: cancellation.signal }),
    /Operator cancelled/,
  )
  changeDuringApproval = true
  await assert.rejects(invoke(saveMd, overwrite, APPROVAL_CONTEXT), /changed during approval/)
  changeDuringApproval = false
  await assert.rejects(
    invoke(saveMd, { ...overwrite, knowledge_base_id: 'kb-other' }, APPROVAL_CONTEXT),
    /does not match the requested target/,
  )
  assert.deepEqual(writes, [])
  assert.equal(approvals.length, 6)
  assert.match(approvals[0].reason, /Replace the entire Markdown body.*Test KB.*Existing.*doc-existing/s)
  assert.equal(approvals[0].agent, APPROVAL_CONTEXT.agent)
  assert.equal(approvals[0].callId, APPROVAL_CONTEXT.callId)

  const updated = await invoke(saveMd, overwrite, APPROVAL_CONTEXT)
  assert.equal(updated.value.action, 'update_markdown')
  const reparsed = await invoke(reparse, reparseArgs, APPROVAL_CONTEXT)
  assert.equal(reparsed.value.action, 'reparse_document')
  const removed = await invoke(remove, removeArgs, APPROVAL_CONTEXT)
  assert.equal(removed.value.deleted_count, 1)
  assert.deepEqual(writes, [
    '/api/v1/knowledge/manual/doc-existing',
    '/api/v1/knowledge/doc-existing/reparse',
    '/api/v1/knowledge/doc-existing',
  ])
  assert.equal(approvals.length, 9)
})

test('all 22 tools validate outputs, enforce allow-lists, confirm flags, and KB delete confirm_name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weknora-tools-upload-'))
  try {
    const filePath = join(root, 'spec.md')
    await writeFile(filePath, '# Spec', 'utf8')

    const cfg = resolveConfig({
      apiKey: 'sk-test',
      defaultKnowledgeBaseId: 'kb-allowed',
      allowedKnowledgeBaseIds: ['kb-allowed'],
      allowedUploadRoots: [root],
      pollIntervalMs: 5,
      pollTimeoutMs: 50,
      tools: ALL_22_TOOLS,
    }, NO_ENV)
    const client = new WeknoraAdminClient(cfg, async (url, init) => {
      const reqUrl = new URL(String(url))
      const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed/knowledge/file') {
        return jsonResponse({
          success: true,
          data: { id: 'doc-up', knowledge_base_id: 'kb-allowed', title: 'spec.md', parse_status: 'completed' },
        })
      }
      if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed/knowledge/url') {
        return jsonResponse({
          success: true,
          data: { id: 'doc-url', knowledge_base_id: 'kb-allowed', title: 'Example', parse_status: 'pending' },
        }, 201)
      }
      if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed/knowledge/manual') {
        return jsonResponse({
          success: true,
          data: { id: 'doc-md', knowledge_base_id: 'kb-allowed', title: 'Postmortem', parse_status: 'completed' },
        })
      }
      if (reqUrl.pathname === '/api/v1/knowledge/doc-foreign') {
        return jsonResponse({
          success: true,
          data: { id: 'doc-foreign', knowledge_base_id: 'kb-other', title: 'Foreign', parse_status: 'completed' },
        })
      }
      if (reqUrl.pathname === '/api/v1/knowledge/doc-md' && init.method === 'GET') {
        return jsonResponse({
          success: true,
          data: { id: 'doc-md', knowledge_base_id: 'kb-allowed', title: 'Postmortem', parse_status: 'completed' },
        })
      }
      if (reqUrl.pathname === '/api/v1/knowledge/doc-md' && init.method === 'DELETE') {
        return jsonResponse({ success: true, message: 'Delete task submitted', data: { task_id: 'del-1' } })
      }
      if (reqUrl.pathname === '/api/v1/chunks/doc-md') {
        return jsonResponse({
          success: true,
          data: [{ id: 'chk-1', knowledge_id: 'doc-md', content: 'Original', content_revision: 4, is_enabled: true }],
          total: 1,
          page: 1,
          page_size: 20,
        })
      }
      if (reqUrl.pathname === '/api/v1/chunks/by-id/chk-1') {
        return jsonResponse({
          success: true,
          data: { id: 'chk-1', knowledge_id: 'doc-md', knowledge_base_id: 'kb-allowed', content: 'Original', content_revision: 4, is_enabled: true },
        })
      }
      if (reqUrl.pathname === '/api/v1/chunks/doc-md/chk-1' && init.method === 'PUT') {
        return jsonResponse({
          success: true,
          summary_status: 'completed',
          data: { id: 'chk-1', knowledge_id: 'doc-md', content: body.content ?? 'Original', content_revision: 5, is_enabled: body.is_enabled ?? true },
        })
      }
      if (reqUrl.pathname === '/api/v1/chunks/doc-md/chk-1' && init.method === 'DELETE') {
        return jsonResponse({ success: true })
      }
      if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed/tags/tag-1' && init.method === 'PUT') {
        return jsonResponse({ success: true, data: { id: 'tag-1', seq_id: 2, knowledge_base_id: 'kb-allowed', name: 'v2' } })
      }
      if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed/tags/tag-1' && init.method === 'DELETE') {
        return jsonResponse({ success: true })
      }
      if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed' && init.method === 'GET') {
        return jsonResponse({ success: true, data: { id: 'kb-allowed', name: 'Allowed KB', type: 'document' } })
      }
      if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed' && init.method === 'PUT') {
        return jsonResponse({ success: true, data: { id: 'kb-allowed', name: body.name ?? 'Allowed KB', type: 'document' } })
      }
      if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed' && init.method === 'DELETE') {
        return jsonResponse({ success: true })
      }
      if (reqUrl.pathname === '/api/v1/knowledge-bases' && init.method === 'POST') {
        return jsonResponse({ success: true, data: { id: 'kb-new', name: body.name, type: body.type ?? 'document' } }, 201)
      }
      throw new Error(`Unhandled route: ${init.method} ${reqUrl.pathname}`)
    })

    const tools = new Map(createTools(client, cfg, async () => 'allowed-once').map(t => [t.name, t]))

    await invoke(tools.get('weknora_admin_upload_file'), { file_path: filePath })
    await invoke(tools.get('weknora_admin_import_url'), { url: 'https://example.com/docs' })
    await invoke(tools.get('weknora_admin_save_markdown'), { title: 'Postmortem', content: '# Note' })

    const chunks = await invoke(tools.get('weknora_admin_list_chunks'), { knowledge_id: 'doc-md' })
    assert.equal(chunks.value.chunks[0]?.chunk_id, 'chk-1')

    const gotChunk = await invoke(tools.get('weknora_admin_get_chunk'), { chunk_id: 'chk-1' })
    assert.equal(gotChunk.value.chunk.content_revision, 4)

    const updChunk = await invoke(tools.get('weknora_admin_update_chunk'), {
      knowledge_id: 'doc-md',
      chunk_id: 'chk-1',
      expected_revision: 4,
      content: 'Edited',
    })
    assert.equal(updChunk.value.chunk.content_revision, 5)

    await invoke(tools.get('weknora_admin_update_tag'), { tag_id: 'tag-1', name: 'v2' })
    await invoke(tools.get('weknora_admin_get_knowledge_base'), {})
    await invoke(tools.get('weknora_admin_create_knowledge_base'), { name: 'New KB', chunk_size: 500 })
    await invoke(tools.get('weknora_admin_update_knowledge_base'), { description: 'Updated desc' })

    // Other explicitly enabled deletion tools still require their legacy confirmation fields.
    await assert.rejects(
      tools.get('weknora_admin_delete_chunk').execute({ knowledge_id: 'doc-md', chunk_id: 'chk-1' }, { signal: AbortSignal.timeout(1000) }),
      /requires explicit confirm: true/,
    )
    await assert.rejects(
      tools.get('weknora_admin_delete_tag').execute({ tag_id: 'tag-1' }, { signal: AbortSignal.timeout(1000) }),
      /requires explicit confirm: true/,
    )

    // Foreign doc delete blocked by allow-list
    await assert.rejects(
      invoke(tools.get('weknora_admin_delete_document'), { knowledge_ids: ['doc-foreign'] }, APPROVAL_CONTEXT),
      /not in allowedKnowledgeBaseIds/,
    )

    await invoke(tools.get('weknora_admin_delete_document'), { knowledge_ids: ['doc-md'] }, APPROVAL_CONTEXT)
    await invoke(tools.get('weknora_admin_delete_chunk'), { knowledge_id: 'doc-md', chunk_id: 'chk-1', confirm: true })
    await invoke(tools.get('weknora_admin_delete_tag'), { tag_id: 'tag-1', confirm: true })

    // delete_knowledge_base must require explicit knowledge_base_id and exact confirm_name
    await assert.rejects(
      tools.get('weknora_admin_delete_knowledge_base').execute({ confirm_name: 'Allowed KB' }, { signal: AbortSignal.timeout(1000) }),
      /"knowledge_base_id" is required/,
    )
    await assert.rejects(
      tools.get('weknora_admin_delete_knowledge_base').execute({ knowledge_base_id: 'kb-allowed', confirm_name: 'Wrong Name' }, { signal: AbortSignal.timeout(1000) }),
      /does not match knowledge base name/,
    )
    const delKb = await invoke(tools.get('weknora_admin_delete_knowledge_base'), {
      knowledge_base_id: 'kb-allowed',
      confirm_name: 'Allowed KB',
    })
    assert.equal(delKb.value.deleted, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('apply registers tools into ctx.tools and honours toolPrefix and toggles', () => {
  const registered = []
  apply({
    tools: {
      register(def) {
        registered.push(def.name)
        return () => {}
      },
    },
  }, {
    apiKey: 'sk-test',
    toolPrefix: 'kb_write',
    tools: {
      listKnowledgeBases: false,
      search: false,
      listDocuments: false,
      getDocument: false,
      uploadFile: true,
      importUrl: false,
      saveMarkdown: false,
      listChunks: false,
      getChunk: false,
    },
  })
  assert.deepEqual(registered, ['kb_write_upload_file'])
})

test('list_knowledge_bases, get_knowledge_base, and search render settings, obey allow-list, and truncate hits', async () => {
  const searchBodies = []
  const cfg = resolveConfig({
    apiKey: 'sk-test',
    allowedKnowledgeBaseIds: ['kb-1'],
    tools: { getKnowledgeBase: true },
  }, NO_ENV)

  const client = new WeknoraAdminClient(cfg, async (url, init) => {
    const reqUrl = new URL(String(url))
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    if (reqUrl.pathname === '/api/v1/knowledge-bases' && init.method === 'GET') {
      return jsonResponse({
        success: true,
        data: [
          {
            id: 'kb-1',
            name: 'Allowed KB',
            type: 'document',
            description: 'Primary docs',
            embedding_model_id: 'emb-bge-m3',
            summary_model_id: 'sum-qwen',
            chunking_config: {
              chunk_size: 700,
              chunk_overlap: 120,
              enable_multimodal: true,
              separators: ['\n## ', '\n\n'],
            },
            knowledge_count: 12,
            chunk_count: 88,
          },
          {
            id: 'kb-2',
            name: 'Hidden KB',
            type: 'faq',
          },
        ],
      })
    }
    if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-1' && init.method === 'GET') {
      return jsonResponse({
        success: true,
        data: {
          id: 'kb-1',
          name: 'Allowed KB',
          type: 'document',
          description: 'Primary docs',
          embedding_model_id: 'emb-bge-m3',
          summary_model_id: 'sum-qwen',
          chunking_config: {
            chunk_size: 700,
            chunk_overlap: 120,
            enable_multimodal: true,
            separators: ['\n## '],
          },
          knowledge_count: 12,
          chunk_count: 88,
        },
      })
    }
    if (reqUrl.pathname === '/api/v1/knowledge-search' && init.method === 'POST') {
      searchBodies.push(body)
      return jsonResponse({
        success: true,
        data: [
          {
            id: 'chk-1',
            knowledge_id: 'doc-1',
            knowledge_title: 'ANC Manual',
            chunk_index: 2,
            score: 0.875,
            content: 'A'.repeat(50),
          },
        ],
      })
    }
    throw new Error(`Unhandled route: ${init.method} ${reqUrl.pathname}`)
  })

  const tools = new Map(createTools(client, cfg).map(t => [t.name, t]))

  const listed = await invoke(tools.get('weknora_admin_list_knowledge_bases'), {})
  assert.equal(listed.value.count, 1)
  assert.equal(listed.value.knowledge_bases[0]?.knowledge_base_id, 'kb-1')
  assert.equal(listed.value.knowledge_bases[0]?.enable_multimodal, true)
  assert.match(listed.text, /chunk_size=700, chunk_overlap=120, multimodal=true/)
  assert.match(listed.text, /embedding_model=emb-bge-m3/)
  assert.match(listed.text, /description: Primary docs/)

  const inspected = await invoke(tools.get('weknora_admin_get_knowledge_base'), {})
  assert.equal(inspected.value.knowledge_base.chunk_size, 700)
  assert.equal(inspected.value.knowledge_base.enable_multimodal, true)
  assert.match(inspected.text, /summary_model=sum-qwen/)

  const searched = await invoke(tools.get('weknora_admin_search'), {
    query: 'ANC calibration',
    max_chunk_chars: 20,
  })
  assert.deepEqual(searchBodies[0]?.knowledge_base_ids, ['kb-1'])
  assert.equal(searched.value.count, 1)
  assert.equal(searched.value.results[0]?.truncated, true)
  assert.match(searched.text, /\(passage truncated\)/)

  await assert.rejects(
    tools.get('weknora_admin_search').execute(
      { query: 'ANC', knowledge_base_ids: ['kb-2'] },
      { signal: AbortSignal.timeout(1000) },
    ),
    /not in allowedKnowledgeBaseIds/,
  )

  // When neither defaultKnowledgeBaseId nor allow-list is set, search falls back to listKnowledgeBases.
  const openCfg = resolveConfig({ apiKey: 'sk-test' }, NO_ENV)
  const openBodies = []
  const openClient = new WeknoraAdminClient(openCfg, async (url, init) => {
    const reqUrl = new URL(String(url))
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    if (reqUrl.pathname === '/api/v1/knowledge-bases' && init.method === 'GET') {
      return jsonResponse({ success: true, data: [{ id: 'kb-a', name: 'A' }, { id: 'kb-b', name: 'B' }] })
    }
    if (reqUrl.pathname === '/api/v1/knowledge-search' && init.method === 'POST') {
      openBodies.push(body)
      return jsonResponse({ success: true, data: [] })
    }
    throw new Error(`Unhandled route: ${init.method} ${reqUrl.pathname}`)
  })
  const openTools = new Map(createTools(openClient, openCfg).map(t => [t.name, t]))
  const emptySearch = await invoke(openTools.get('weknora_admin_search'), { query: 'nothing' })
  assert.deepEqual(openBodies[0]?.knowledge_base_ids, ['kb-a', 'kb-b'])
  assert.equal(emptySearch.value.count, 0)
  assert.match(emptySearch.text, /No passages matched/)
})
