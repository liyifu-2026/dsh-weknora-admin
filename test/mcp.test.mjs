import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { WeknoraAdminClient, resolveConfig } from '../dist/index.js'
import { createMcpServer, serveStdio } from '../dist/mcp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const mcpBinPath = join(__dirname, '..', 'dist', 'mcp-bin.js')
const { version: packageVersion } = createRequire(import.meta.url)('../package.json')
const NO_ENV = { env: false }

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('MCP server handles initialize, ping, tools/list, tools/call, errors, and cancellation', async () => {
  const cfg = resolveConfig({
    apiKey: 'sk-test',
    defaultKnowledgeBaseId: 'kb-1',
    allowedKnowledgeBaseIds: ['kb-1'],
    tools: { listTags: true, deleteDocument: true, reparseDocument: true },
  }, NO_ENV)
  const client = new WeknoraAdminClient(cfg, async (url, init) => {
    const u = new URL(String(url))
    if (u.pathname === '/api/v1/knowledge-bases/kb-1/tags' && init.method === 'GET') {
      return jsonResponse({
        success: true,
        data: { total: 1, page: 1, page_size: 50, data: [{ id: 'tag-1', seq_id: 1, name: 'ops', knowledge_count: 2 }] },
      })
    }
    if (u.pathname === '/api/v1/knowledge/doc-slow' && init.method === 'GET') {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
    }
    if (u.pathname === '/api/v1/knowledge/doc-1' && init.method === 'GET') {
      return jsonResponse({ success: true, data: { id: 'doc-1', knowledge_base_id: 'kb-1' } })
    }
    throw new Error(`Unexpected: ${init.method} ${u.pathname}`)
  })

  const server = createMcpServer({ config: cfg, client })

  const initRes = await server.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } },
  }))
  assert.equal(initRes.result.protocolVersion, '2025-03-26')
  assert.equal(initRes.result.serverInfo.name, 'dsh-weknora-admin')
  assert.equal(initRes.result.serverInfo.version, packageVersion)

  const notif = await server.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
  assert.equal(notif, undefined)

  const pingRes = await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }))
  assert.deepEqual(pingRes.result, {})

  const listRes = await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }))
  // 9 defaults + listTags explicitly enabled
  assert.equal(listRes.result.tools.length, 10)
  const listTagsDesc = listRes.result.tools.find(t => t.name === 'weknora_admin_list_tags')
  assert.equal(listTagsDesc.annotations.readOnlyHint, true)
  assert.equal(listRes.result.tools.some(t => /_(delete_document|reparse_document)$/.test(t.name)), false)

  const overwrite = await server.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'overwrite',
    method: 'tools/call',
    params: {
      name: 'weknora_admin_save_markdown',
      arguments: { knowledge_id: 'doc-1', content: '# Replacement', confirm: true },
    },
  }))
  assert.equal(overwrite.result.isError, true)
  assert.match(overwrite.result.content[0].text, /requires an interactive DSH approval/)

  const callOk = await server.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'weknora_admin_list_tags', arguments: {} },
  }))
  assert.equal(callOk.result.isError, false)
  assert.equal(callOk.result.structuredContent.total, 1)
  assert.match(callOk.result.content[0].text, /ops/)

  const callToolErr = await server.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'weknora_admin_list_tags', arguments: { knowledge_base_id: 'kb-forbidden' } },
  }))
  assert.equal(callToolErr.result.isError, true)
  assert.match(callToolErr.result.content[0].text, /not in allowedKnowledgeBaseIds/)

  const unknownTool = await server.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'no_such_tool', arguments: {} },
  }))
  assert.equal(unknownTool.error.code, -32602)

  const unknownMethod = await server.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 7,
    method: 'resources/list',
  }))
  assert.equal(unknownMethod.error.code, -32601)

  const parseErr = await server.handleLine('{broken json')
  assert.equal(parseErr.error.code, -32700)

  // Cancellation notification aborts an in-flight tool call.
  const slowPromise = server.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'slow-1',
    method: 'tools/call',
    params: { name: 'weknora_admin_get_document', arguments: { knowledge_id: 'doc-slow' } },
  }))
  await new Promise(resolve => setTimeout(resolve, 15))
  await server.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 'slow-1' },
  }))
  const slowRes = await slowPromise
  assert.equal(slowRes.result.isError, true)
})

test('serveStdio handles fragmented NDJSON chunks across PassThrough streams', async () => {
  const cfg = resolveConfig({ apiKey: 'sk-test' }, NO_ENV)
  const server = createMcpServer({ config: cfg })
  const input = new PassThrough()
  const output = new PassThrough()
  let collected = ''
  output.setEncoding('utf8')
  output.on('data', chunk => {
    collected += chunk
  })

  const done = serveStdio(server, { input, output })
  const msg1 = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`
  const msg2 = `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`
  input.write(msg1.slice(0, 10))
  input.write(msg1.slice(10) + msg2.slice(0, 15))
  input.end(msg2.slice(15))
  await done

  const lines = collected.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].id, 1)
  assert.equal(lines[1].id, 2)
  assert.equal(lines[1].result.tools.length, 9)
})

test('dist/mcp-bin.js serves stdio NDJSON over real child process and exits 0 on EOF', async () => {
  const child = spawn(process.execPath, [mcpBinPath], {
    env: {
      ...process.env,
      WEKNORA_BASE_URL: 'https://kb.example.com',
      WEKNORA_ADMIN_API_KEY: 'sk-child-test',
      WEKNORA_ADMIN_ENABLE_DESTRUCTIVE: 'true',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    stdout += chunk
  })
  child.stderr.on('data', chunk => {
    stderr += chunk
  })

  const exitPromise = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })}\n`)
  child.stdin.end()

  const { code } = await exitPromise
  assert.equal(code, 0, `stderr:\n${stderr}`)
  const replies = stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(replies.length, 3)
  assert.equal(replies[0].result.protocolVersion, '2025-06-18')
  // 9 defaults + tag/chunk deletes. Document deletion needs DSH.
  assert.equal(replies[1].result.tools.length, 11)
  assert.deepEqual(replies[2].result, {})
})
