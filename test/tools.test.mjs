import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WeknoraAdminClient, apply, createTools, getToolAnnotations, resolveConfig } from '../dist/index.js'
import { assertLosslessJson, assertSupportedSchema, validate } from './helpers/json-schema.mjs'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function invoke(tool, args) {
  const value = await tool.execute(args, { signal: AbortSignal.timeout(2000) })
  assertLosslessJson(value, tool.name)
  assert.deepEqual(validate(tool.output.schema, value), [])
  const blocks = tool.output.render(args, value)
  assert.equal(Array.isArray(blocks), true)
  assert.equal(blocks[0]?.type, 'text')
  return { value, text: blocks.map(b => b.text).join('\n') }
}

const ALL_20_TOOLS = {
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

test('default config registers 14 non-destructive tools; full opt-in registers all 20 within DSH schema subset', () => {
  const defaultCfg = resolveConfig({})
  const defaultTools = createTools(new WeknoraAdminClient(defaultCfg), defaultCfg)
  assert.equal(defaultTools.length, 14)

  const fullCfg = resolveConfig({ tools: ALL_20_TOOLS })
  const allTools = createTools(new WeknoraAdminClient(fullCfg), fullCfg)
  assert.equal(allTools.length, 20)
  for (const tool of allTools) {
    assertSupportedSchema(tool.parameters, `${tool.name}.parameters`)
    assertSupportedSchema(tool.output.schema, `${tool.name}.output`)
  }
})

test('read/write concurrency safety and MCP tool annotations match tool semantics', () => {
  const cfg = resolveConfig({ tools: ALL_20_TOOLS })
  const tools = new Map(createTools(new WeknoraAdminClient(cfg), cfg).map(t => [t.name, t]))

  for (const readName of [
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
  const cfg = resolveConfig({ allowedKnowledgeBaseIds: ['kb-1'] })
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

test('v0.1 + v0.2 tools validate outputs, enforce allow-lists, confirm flags, and KB delete confirm_name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weknora-tools-upload-'))
  try {
    const filePath = join(root, 'spec.md')
    await writeFile(filePath, '# Spec', 'utf8')

    const cfg = resolveConfig({
      defaultKnowledgeBaseId: 'kb-allowed',
      allowedKnowledgeBaseIds: ['kb-allowed'],
      allowedUploadRoots: [root],
      pollIntervalMs: 5,
      pollTimeoutMs: 50,
      tools: ALL_20_TOOLS,
    })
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
      if (reqUrl.pathname === '/api/v1/knowledge-bases/kb-allowed' && init.method === 'PATCH') {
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

    const tools = new Map(createTools(client, cfg).map(t => [t.name, t]))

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

    // Confirm guards must reject without confirm: true
    await assert.rejects(
      tools.get('weknora_admin_delete_document').execute({ knowledge_ids: ['doc-md'], confirm: false }, { signal: AbortSignal.timeout(1000) }),
      /requires explicit confirm: true/,
    )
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
      tools.get('weknora_admin_delete_document').execute({ knowledge_ids: ['doc-foreign'], confirm: true }, { signal: AbortSignal.timeout(1000) }),
      /not in allowedKnowledgeBaseIds/,
    )

    await invoke(tools.get('weknora_admin_delete_document'), { knowledge_ids: ['doc-md'], confirm: true })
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
    toolPrefix: 'kb_write',
    tools: {
      listDocuments: false,
      getDocument: false,
      uploadFile: true,
      importUrl: false,
      saveMarkdown: false,
      reparseDocument: false,
      listTags: false,
      createTag: false,
      updateTag: false,
      setDocumentTags: false,
      listChunks: false,
      getChunk: false,
      updateChunk: false,
      getKnowledgeBase: false,
    },
  })
  assert.deepEqual(registered, ['kb_write_upload_file'])
})
