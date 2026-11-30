#!/usr/bin/env node
/** Stdio MCP Server binary entrypoint (`dsh-weknora-admin-mcp`). */

import { readFile } from 'node:fs/promises'
import { configFromEnv, ConfigError, type Config } from './config.ts'
import { createMcpServer, serveStdio } from './mcp.ts'

function printHelp(): void {
  process.stderr.write(
    [
      'Usage: dsh-weknora-admin-mcp [--config <path>] [--help]',
      '',
      'Runs the WeKnora Admin MCP server over NDJSON stdio (JSON-RPC 2.0).',
      '',
      'Environment variables:',
      '  WEKNORA_BASE_URL                    WeKnora API root (default http://localhost:8080/api/v1)',
      '  WEKNORA_ADMIN_API_KEY               Required API key with retrieve + ingest (+ manage_kbs)',
      '  WEKNORA_ADMIN_TENANT_ID             Optional workspace tenant ID (X-Tenant-ID)',
      '  WEKNORA_ADMIN_DEFAULT_KB_ID         Default target knowledge base ID',
      '  WEKNORA_ADMIN_ALLOWED_KB_IDS        Comma-separated KB write allow-list',
      '  WEKNORA_ADMIN_ALLOWED_UPLOAD_ROOTS  Comma-separated local upload root directories',
      '  WEKNORA_ADMIN_ALLOW_PRIVATE_URLS    Set "true" to allow import_url to target private/loopback IPs',
      '  WEKNORA_ADMIN_TOOL_PREFIX           Tool prefix (default weknora_admin)',
      '  WEKNORA_ADMIN_ENABLE_TAGS           Set "true" to enable list/create/update_tag + set_document_tags',
      '  WEKNORA_ADMIN_ENABLE_MAINTENANCE    Set "true" to enable update_chunk/get_knowledge_base',
      '  WEKNORA_ADMIN_ENABLE_DESTRUCTIVE    Set "true" to enable delete_chunk/delete_tag',
      '  WEKNORA_ADMIN_ENABLE_KB_MANAGEMENT  Set "true" to enable get/create/update_knowledge_base',
      '  WEKNORA_ADMIN_ENABLE_DELETE_KB      Set "true" to enable delete_knowledge_base',
      '  WEKNORA_ADMIN_TOOLS_JSON            Optional JSON object overriding any of the 22 tool toggles',
      '',
      'By default 9 core discovery/search/ingestion/inspection tools are registered.',
      'Document deletion, reparsing, and overwriting require interactive DSH approval.',
      '',
    ].join('\n'),
  )
}

async function loadConfig(argv: string[]): Promise<Config | undefined> {
  let configPath: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      printHelp()
      return undefined
    }
    if (arg === '--config') {
      const next = argv[i + 1]
      if (!next) throw new Error('--config requires a file path')
      configPath = next
      i += 1
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }

  const envConfig = configFromEnv(process.env)
  if (configPath === undefined) return envConfig

  const raw = await readFile(configPath, 'utf8')
  const parsed = JSON.parse(raw) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(['--config file must contain a JSON object'])
  }
  const fileConfig = parsed as Config
  const mergedTools = {
    ...(fileConfig.tools ?? {}),
    ...(envConfig.tools ?? {}),
  }
  const merged: Config = {
    ...fileConfig,
    ...envConfig,
  }
  if (Object.keys(mergedTools).length > 0) {
    merged.tools = mergedTools
  }
  return merged
}

async function main(): Promise<void> {
  const cfg = await loadConfig(process.argv.slice(2))
  if (cfg === undefined) return
  const server = createMcpServer({ config: cfg })
  await serveStdio(server, {
    log: line => process.stderr.write(`[dsh-weknora-admin] ${line}\n`),
  })
}

main().catch(error => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`[dsh-weknora-admin] fatal: ${message}\n`)
  process.exitCode = 1
})
