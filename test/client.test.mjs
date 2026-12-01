import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WeknoraAdminClient, WeknoraApiError, resolveConfig } from '../dist/index.js'

const config = resolveConfig({
  baseUrl: 'https://kb.example.com',
  apiKey: 'sk-admin-secret',
  tenantId: '42',
  pollIntervalMs: 5,
  pollTimeoutMs: 50,
})

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('sends auth headers and lists documents with expected query params', async () => {
  const calls = []
  const client = new WeknoraAdminClient(config, async (url, init) => {
    calls.push({ url: String(url), init })
    return jsonResponse({
      success: true,
      data: [{ id: 'doc-1', knowledge_base_id: 'kb-1', title: 'Runbook', parse_status: 'completed' }],
      total: 1,
      page: 2,
      page_size: 10,
    })
  })

  const page = await client.listDocuments('kb-1', {
    page: 2,
    pageSize: 10,
    parseStatus: 'failed',
    tagIds: ['tag-1', 'tag-2'],
    folderPath: '',
    folderRecursive: true,
  }, AbortSignal.timeout(1000))

  assert.equal(page.total, 1)
  assert.equal(page.items[0]?.id, 'doc-1')
  const reqUrl = new URL(calls[0].url)
  assert.equal(reqUrl.pathname, '/api/v1/knowledge-bases/kb-1/knowledge')
  assert.equal(reqUrl.searchParams.get('parse_status'), 'failed')
  assert.equal(reqUrl.searchParams.get('tag_ids'), 'tag-1,tag-2')
  assert.equal(reqUrl.searchParams.get('folder_path'), '')
  assert.equal(reqUrl.searchParams.get('folder_recursive'), 'true')
  assert.equal(calls[0].init.headers['X-API-Key'], 'sk-admin-secret')
  assert.equal(calls[0].init.headers['X-Tenant-ID'], '42')
})

test('uploadFile sends multipart FormData without forcing Content-Type and handles 409 duplicate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weknora-client-upload-'))
  try {
    const filePath = join(dir, 'notes.md')
    await writeFile(filePath, '# Hello', 'utf8')

    let seenForm = null
    let seenHeaders = null
    const client = new WeknoraAdminClient(config, async (_url, init) => {
      seenForm = init.body
      seenHeaders = init.headers
      return jsonResponse({
        success: false,
        message: 'file already exists',
        code: 'duplicate_file',
        data: { id: 'doc-existing', knowledge_base_id: 'kb-1', title: 'notes.md', parse_status: 'completed' },
      }, 409)
    })

    const res = await client.uploadFile('kb-1', {
      filePath,
      fileName: 'docs/notes.md',
      tagIds: ['t1', 't2'],
      enableMultimodel: true,
      metadata: { source: 'local' },
    }, AbortSignal.timeout(1000))

    assert.equal(res.duplicate, true)
    assert.equal(res.document.id, 'doc-existing')
    assert.equal('Content-Type' in seenHeaders, false)
    assert.equal(seenForm instanceof FormData, true)
    assert.equal(seenForm.get('fileName'), 'docs/notes.md')
    assert.equal(seenForm.get('tag_ids'), 't1,t2')
    assert.equal(seenForm.get('enable_multimodel'), 'true')
    assert.equal(seenForm.get('metadata'), '{"source":"local"}')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('listTags unpacks nested PageResult inside data', async () => {
  const client = new WeknoraAdminClient(config, async () => jsonResponse({
    success: true,
    data: {
      total: 1,
      page: 1,
      page_size: 50,
      data: [{ id: 'tag-1', seq_id: 7, name: 'ops', knowledge_count: 3 }],
    },
  }))

  const page = await client.listTags('kb-1', {}, AbortSignal.timeout(1000))
  assert.equal(page.total, 1)
  assert.equal(page.items[0]?.id, 'tag-1')
  assert.equal(page.items[0]?.seq_id, 7)
  assert.equal(page.items[0]?.knowledge_count, 3)
})

test('waitForDocument polls until terminal state or times out', async () => {
  let count = 0
  const client = new WeknoraAdminClient(config, async () => {
    count += 1
    return jsonResponse({
      success: true,
      data: {
        id: 'doc-1',
        knowledge_base_id: 'kb-1',
        parse_status: count >= 3 ? 'completed' : 'processing',
      },
    })
  })

  const done = await client.waitForDocument('doc-1', {}, AbortSignal.timeout(1000))
  assert.equal(done.timedOut, false)
  assert.equal(done.document.parse_status, 'completed')
  assert.equal(count, 3)

  const stuckClient = new WeknoraAdminClient(config, async () => jsonResponse({
    success: true,
    data: { id: 'doc-1', knowledge_base_id: 'kb-1', parse_status: 'processing' },
  }))
  const timedOut = await stuckClient.waitForDocument('doc-1', { intervalMs: 5, timeoutMs: 12 }, AbortSignal.timeout(1000))
  assert.equal(timedOut.timedOut, true)
  assert.equal(timedOut.document.parse_status, 'processing')
})

test('v0.2 chunk endpoints support repeated chunk_type, optimistic lock 409, and deletion', async () => {
  const calls = []
  const client = new WeknoraAdminClient(config, async (url, init) => {
    const u = new URL(String(url))
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method: init.method, path: u.pathname, query: u.searchParams.getAll('chunk_type'), body })
    if (init.method === 'GET' && u.pathname === '/api/v1/chunks/doc-1') {
      return jsonResponse({
        success: true,
        data: [{ id: 'chk-1', knowledge_id: 'doc-1', content: 'abc', content_revision: 2, is_enabled: true }],
        total: 1,
        page: 1,
        page_size: 20,
      })
    }
    if (init.method === 'GET' && u.pathname === '/api/v1/chunks/by-id/chk-1') {
      return jsonResponse({
        success: true,
        data: { id: 'chk-1', knowledge_id: 'doc-1', knowledge_base_id: 'kb-1', content: 'abc', content_revision: 2 },
      })
    }
    if (init.method === 'PUT' && u.pathname === '/api/v1/chunks/doc-1/chk-1') {
      if (body.expected_revision !== 2) {
        return jsonResponse({ error: { message: 'Chunk was modified by another user' } }, 409)
      }
      return jsonResponse({
        success: true,
        summary_status: 'completed',
        data: { id: 'chk-1', knowledge_id: 'doc-1', content: body.content ?? 'abc', content_revision: 3, is_enabled: body.is_enabled ?? true },
      })
    }
    if (init.method === 'DELETE' && u.pathname === '/api/v1/chunks/doc-1/chk-1') {
      return jsonResponse({ success: true, message: 'Chunk deleted' })
    }
    throw new Error(`Unexpected: ${init.method} ${u.pathname}`)
  })

  const page = await client.listChunks('doc-1', { chunkTypes: ['text', 'image_ocr'] }, AbortSignal.timeout(1000))
  assert.equal(page.items[0]?.id, 'chk-1')
  assert.deepEqual(calls[0].query, ['text', 'image_ocr'])

  const chunk = await client.getChunk('chk-1', AbortSignal.timeout(1000))
  assert.equal(chunk.content_revision, 2)

  await assert.rejects(
    client.updateChunk('doc-1', 'chk-1', { content: 'stale', expectedRevision: 1 }, AbortSignal.timeout(1000)),
    err => err instanceof WeknoraApiError && err.status === 409,
  )

  const updated = await client.updateChunk('doc-1', 'chk-1', {
    content: 'new text',
    isEnabled: false,
    expectedRevision: 2,
  }, AbortSignal.timeout(1000))
  assert.equal(updated.chunk.content_revision, 3)
  assert.equal(updated.summaryStatus, 'completed')

  await client.deleteChunk('doc-1', 'chk-1', AbortSignal.timeout(1000))
  assert.equal(calls.at(-1).method, 'DELETE')
})

test('v0.2 document delete, tag update/delete, and KB lifecycle endpoints send expected requests', async () => {
  const calls = []
  const client = new WeknoraAdminClient(config, async (url, init) => {
    const u = new URL(String(url))
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method: init.method, path: u.pathname, search: u.search, body })
    if (init.method === 'DELETE' && u.pathname === '/api/v1/knowledge/doc-1') {
      return jsonResponse({ success: true, message: 'Delete task submitted', data: { task_id: 'task-1' } })
    }
    if (init.method === 'POST' && u.pathname === '/api/v1/knowledge/batch-delete') {
      return jsonResponse({ success: true, message: 'Batch delete submitted', data: { task_id: 'task-2' } })
    }
    if (init.method === 'PUT' && u.pathname === '/api/v1/knowledge-bases/kb-1/tags/tag-1') {
      return jsonResponse({ success: true, data: { id: 'tag-1', seq_id: 1, name: 'renamed', color: '#111111' } })
    }
    if (init.method === 'DELETE' && u.pathname === '/api/v1/knowledge-bases/kb-1/tags/tag-1') {
      return jsonResponse({ success: true })
    }
    if (init.method === 'GET' && u.pathname === '/api/v1/knowledge-bases/kb-1') {
      return jsonResponse({ success: true, data: { id: 'kb-1', name: 'Ops', type: 'document' } })
    }
    if (init.method === 'POST' && u.pathname === '/api/v1/knowledge-bases') {
      return jsonResponse({ success: true, data: { id: 'kb-new', name: body.name, type: body.type ?? 'document' } }, 201)
    }
    if (init.method === 'GET' && u.pathname === '/api/v1/knowledge-bases/kb-new') {
      return jsonResponse({ success: true, data: { id: 'kb-new', name: 'Wiki', type: 'wiki' } })
    }
    if (init.method === 'PATCH' && u.pathname === '/api/v1/knowledge-bases/kb-new') {
      return jsonResponse({ success: true, data: { id: 'kb-new', name: body.name ?? 'Renamed KB', type: 'wiki' } })
    }
    if (init.method === 'DELETE' && u.pathname === '/api/v1/knowledge-bases/kb-new') {
      return jsonResponse({ success: true, message: 'Knowledge base deleted successfully' })
    }
    throw new Error(`Unexpected: ${init.method} ${u.pathname}`)
  })

  const delOne = await client.deleteDocument('doc-1', AbortSignal.timeout(1000))
  assert.equal(delOne.taskId, 'task-1')

  const delBatch = await client.batchDeleteDocuments('kb-1', ['doc-1', 'doc-2'], AbortSignal.timeout(1000))
  assert.equal(delBatch.taskId, 'task-2')

  const tag = await client.updateTag('kb-1', 'tag-1', { name: 'renamed', color: '#111111' }, AbortSignal.timeout(1000))
  assert.equal(tag.name, 'renamed')

  await client.deleteTag('kb-1', 'tag-1', AbortSignal.timeout(1000))
  assert.equal(calls.at(-1).search, '')

  const kb = await client.getKnowledgeBase('kb-1', AbortSignal.timeout(1000))
  assert.equal(kb.name, 'Ops')

  const createdKb = await client.createKnowledgeBase({ name: 'Wiki', type: 'wiki' }, AbortSignal.timeout(1000))
  assert.equal(createdKb.id, 'kb-new')

  const patchedKb = await client.updateKnowledgeBase('kb-new', { name: 'Renamed KB' }, AbortSignal.timeout(1000))
  assert.equal(patchedKb.name, 'Renamed KB')
  assert.equal(calls.at(-1).method, 'PATCH')
  assert.deepEqual(calls.at(-1).body, { name: 'Renamed KB' })

  await client.deleteKnowledgeBase('kb-new', AbortSignal.timeout(1000))
  assert.equal(calls.at(-1).method, 'DELETE')
})

test('KB update sends only requested nested fields and never falls back to PUT', async () => {
  const calls = []
  const client = new WeknoraAdminClient(config, async (_url, init) => {
    calls.push({ method: init.method, body: JSON.parse(init.body) })
    return jsonResponse({ message: 'route not found' }, 404)
  })
  await assert.rejects(
    client.updateKnowledgeBase('kb-1', { description: '', chunkingConfig: { chunk_size: 512 } }, AbortSignal.timeout(1000)),
    /PATCH is unavailable/,
  )
  assert.deepEqual(calls, [{ method: 'PATCH', body: { description: '', chunking_config: { chunk_size: 512 } } }])
})

test('API error redacts secret key and surfaces status and reason', async () => {
  const client = new WeknoraAdminClient(config, async () => jsonResponse({
    error: { message: 'forbidden kb scope' },
  }, 403))

  await assert.rejects(
    client.getDocument('doc-1', AbortSignal.timeout(1000)),
    error => (
      error instanceof WeknoraApiError
      && error.status === 403
      && error.message.includes('forbidden kb scope')
      && !error.message.includes('sk-admin-secret')
    ),
  )
})

test('listKnowledgeBases and search send expected HTTP requests', async () => {
  const calls = []
  const client = new WeknoraAdminClient(config, async (url, init) => {
    const u = new URL(String(url))
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method: init.method, path: u.pathname, body })
    if (init.method === 'GET' && u.pathname === '/api/v1/knowledge-bases') {
      return jsonResponse({
        success: true,
        data: [{ id: 'kb-1', name: 'Guide', type: 'document', chunking_config: { chunk_size: 700, chunk_overlap: 120, enable_multimodal: true } }],
      })
    }
    if (init.method === 'POST' && u.pathname === '/api/v1/knowledge-search') {
      return jsonResponse({
        success: true,
        data: [{ id: 'chk-1', knowledge_id: 'doc-1', knowledge_title: 'Guide.md', chunk_index: 0, score: 0.91, content: 'hit content' }],
      })
    }
    throw new Error(`Unexpected: ${init.method} ${u.pathname}`)
  })

  const bases = await client.listKnowledgeBases(AbortSignal.timeout(1000))
  assert.equal(bases.length, 1)
  assert.equal(bases[0]?.id, 'kb-1')

  const hits = await client.search({
    query: 'ANC 调试',
    knowledgeBaseIds: ['kb-1'],
    knowledgeIds: ['doc-1'],
  }, AbortSignal.timeout(1000))
  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.score, 0.91)
  assert.deepEqual(calls[1].body, {
    query: 'ANC 调试',
    knowledge_base_ids: ['kb-1'],
    knowledge_ids: ['doc-1'],
  })
})
