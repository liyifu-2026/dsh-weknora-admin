/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 server over NDJSON stdio,
 * reusing `WeknoraAdminClient` and `createTools` directly.
 */

import { createRequire } from 'node:module'
import { WeknoraAdminClient } from './client.ts'
import { resolveConfig, type Config, type ResolvedConfig } from './config.ts'
import type { ToolDefinition } from './harness.ts'
import { createTools, getToolAnnotations, type ToolAnnotations } from './tools.ts'

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]
const { version: packageVersion } = createRequire(import.meta.url)('../package.json') as { version: string }

type JsonRpcId = string | number | null

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: JsonRpcId
  method: string
  params?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

export interface McpToolDescriptor {
  name: string
  description: string
  inputSchema: ToolDefinition['parameters']
  annotations: ToolAnnotations
}

export interface McpServerOptions {
  config?: Config | ResolvedConfig
  client?: WeknoraAdminClient
  serverName?: string
  serverVersion?: string
}

export interface StdioOptions {
  input?: NodeJS.ReadableStream
  output?: NodeJS.WritableStream
  log?: (line: string) => void
}

function isResolvedConfig(value: Config | ResolvedConfig): value is ResolvedConfig {
  return (
    'tools' in value
    && value.tools !== undefined
    && typeof (value as ResolvedConfig).tools.listDocuments === 'boolean'
    && typeof (value as ResolvedConfig).allowPrivateImportUrls === 'boolean'
    && Array.isArray((value as ResolvedConfig).allowedKnowledgeBaseIds)
    && typeof (value as ResolvedConfig).toolPrefix === 'string'
  )
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  }
}

function requestKey(id: string | number): string {
  return `${typeof id}:${String(id)}`
}

export class McpServer {
  readonly serverName: string
  readonly serverVersion: string
  readonly config: ResolvedConfig
  readonly tools: ToolDefinition[]
  private readonly toolMap: Map<string, ToolDefinition>
  private readonly inFlight = new Map<string, AbortController>()

  constructor(options: McpServerOptions = {}) {
    const rawConfig = options.config ?? {}
    this.config = isResolvedConfig(rawConfig) ? rawConfig : resolveConfig(rawConfig)
    const client = options.client ?? new WeknoraAdminClient(this.config)
    this.serverName = options.serverName ?? 'dsh-weknora-admin'
    this.serverVersion = options.serverVersion ?? packageVersion
    // Stdio has no DSH approval channel. Markdown creation stays available.
    this.tools = createTools(client, {
      ...this.config,
      tools: { ...this.config.tools, deleteDocument: false, reparseDocument: false },
    })
    this.toolMap = new Map(this.tools.map(tool => [tool.name, tool]))
  }

  listToolDescriptors(): McpToolDescriptor[] {
    return this.tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters,
      annotations: getToolAnnotations(tool.name, this.config.toolPrefix),
    }))
  }

  async handleLine(rawLine: string): Promise<JsonRpcResponse | undefined> {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawLine)
    } catch {
      return rpcError(null, -32700, 'Parse error: invalid JSON')
    }

    if (!isPlainRecord(parsed) || parsed['jsonrpc'] !== '2.0' || typeof parsed['method'] !== 'string') {
      const id = isPlainRecord(parsed) && (typeof parsed['id'] === 'string' || typeof parsed['id'] === 'number')
        ? parsed['id']
        : null
      return rpcError(id, -32600, 'Invalid Request')
    }

    const req = parsed as unknown as JsonRpcRequest
    const hasId = req.id !== undefined && req.id !== null

    if (!hasId) {
      this.handleNotification(req)
      return undefined
    }

    const id = req.id!
    if (typeof id !== 'string' && typeof id !== 'number') {
      return rpcError(null, -32600, 'Invalid Request: id must be a string or number')
    }

    return this.handleRequest(id, req.method, req.params)
  }

  private handleNotification(req: JsonRpcRequest): void {
    if (req.method === 'notifications/cancelled' && isPlainRecord(req.params)) {
      const targetId = req.params['requestId']
      if (typeof targetId === 'string' || typeof targetId === 'number') {
        const controller = this.inFlight.get(requestKey(targetId))
        controller?.abort(new Error('Request cancelled by client'))
      }
    }
  }

  private async handleRequest(
    id: string | number,
    method: string,
    params: unknown,
  ): Promise<JsonRpcResponse> {
    switch (method) {
      case 'initialize': {
        const requested = isPlainRecord(params) && typeof params['protocolVersion'] === 'string'
          ? params['protocolVersion']
          : undefined
        const protocolVersion = requested !== undefined
          && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION
        return rpcResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: this.serverName,
            version: this.serverVersion,
          },
        })
      }

      case 'ping':
        return rpcResult(id, {})

      case 'tools/list':
        return rpcResult(id, { tools: this.listToolDescriptors() })

      case 'tools/call':
        return this.handleToolCall(id, params)

      default:
        return rpcError(id, -32601, `Method not found: ${method}`)
    }
  }

  private async handleToolCall(id: string | number, params: unknown): Promise<JsonRpcResponse> {
    if (!isPlainRecord(params) || typeof params['name'] !== 'string' || params['name'].trim() === '') {
      return rpcError(id, -32602, 'Invalid params: "name" must be a non-empty string')
    }

    const toolName = params['name']
    const tool = this.toolMap.get(toolName)
    if (!tool) {
      return rpcError(id, -32602, `Unknown tool: ${toolName}`)
    }

    const args = params['arguments'] === undefined ? {} : params['arguments']
    if (!isPlainRecord(args)) {
      return rpcError(id, -32602, 'Invalid params: "arguments" must be an object')
    }

    const key = requestKey(id)
    const controller = new AbortController()
    this.inFlight.set(key, controller)

    try {
      const value = await tool.execute(args, { signal: controller.signal })
      const content = tool.output.render(args, value)
      const result: Record<string, unknown> = {
        content,
        isError: false,
      }
      if (isPlainRecord(value)) {
        result['structuredContent'] = value
      }
      return rpcResult(id, result)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return rpcResult(id, {
        content: [{ type: 'text', text: message }],
        isError: true,
      })
    } finally {
      this.inFlight.delete(key)
    }
  }
}

export function createMcpServer(options: McpServerOptions = {}): McpServer {
  return new McpServer(options)
}

/** Attach an `McpServer` to NDJSON stdio streams until `input` closes and all calls settle. */
export async function serveStdio(server: McpServer, options: StdioOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const log = options.log

  log?.(`${server.serverName} MCP server v${server.serverVersion} ready (${server.tools.length} tools)`)

  let buffer = ''
  const pending = new Set<Promise<void>>()

  const writeResponse = (response: JsonRpcResponse) => {
    output.write(`${JSON.stringify(response)}\n`)
  }

  const dispatchLine = (line: string) => {
    const trimmed = line.replace(/\r$/, '').trim()
    if (trimmed === '') return
    const task = server.handleLine(trimmed)
      .then(response => {
        if (response !== undefined) writeResponse(response)
      })
      .catch(error => {
        const message = error instanceof Error ? error.message : String(error)
        log?.(`unhandled MCP error: ${message}`)
      })
      .finally(() => {
        pending.delete(task)
      })
    pending.add(task)
  }

  await new Promise<void>((resolve, reject) => {
    input.setEncoding('utf8')

    const onData = (chunk: string | Buffer) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        dispatchLine(line)
        newlineIndex = buffer.indexOf('\n')
      }
    }

    const onEnd = () => {
      if (buffer !== '') {
        dispatchLine(buffer)
        buffer = ''
      }
      Promise.allSettled([...pending]).then(() => resolve(), reject)
    }

    const onError = (err: Error) => {
      reject(err)
    }

    input.on('data', onData)
    input.once('end', onEnd)
    input.once('error', onError)
  })
}
