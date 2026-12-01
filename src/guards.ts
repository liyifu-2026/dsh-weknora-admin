/** Safety guardrails: knowledge-base allow-list, local upload path confinement, and URL safety checks. */

import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { ResolvedConfig } from './config.ts'

/** Reject an operation targeting a knowledge base outside `allowedKnowledgeBaseIds`. */
export function assertKnowledgeBaseAllowed(kbId: string, config: ResolvedConfig): void {
  if (config.allowedKnowledgeBaseIds.length === 0) return
  if (!config.allowedKnowledgeBaseIds.includes(kbId)) {
    throw new Error(
      `knowledge base "${kbId}" is not in allowedKnowledgeBaseIds (${config.allowedKnowledgeBaseIds.join(', ')})`,
    )
  }
}

/**
 * Resolve the target knowledge base ID from tool args, falling back to
 * `defaultKnowledgeBaseId` or a single-entry `allowedKnowledgeBaseIds`.
 */
export function resolveKnowledgeBaseId(
  argKbId: string | undefined,
  config: ResolvedConfig,
  toolName: string,
): string {
  const candidate = argKbId?.trim() || config.defaultKnowledgeBaseId || (
    config.allowedKnowledgeBaseIds.length === 1 ? config.allowedKnowledgeBaseIds[0] : undefined
  )
  if (!candidate) {
    throw new Error(
      `${toolName}: "knowledge_base_id" is required when defaultKnowledgeBaseId is not configured`,
    )
  }
  assertKnowledgeBaseAllowed(candidate, config)
  return candidate
}

function normalizeForComparison(targetPath: string): string {
  return process.platform === 'win32' ? targetPath.toLowerCase() : targetPath
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(normalizeForComparison(rootPath), normalizeForComparison(candidatePath))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

async function resolveRoot(root: string): Promise<string> {
  try {
    return await realpath(root)
  } catch {
    return path.resolve(root)
  }
}

/** A download may only write to an existing directory inside the active workspace. */
export async function resolveDownloadDirectory(inputPath: string, sessionCwd?: string): Promise<string> {
  const root = await realpath(sessionCwd || process.cwd())
  const directory = await realpath(path.resolve(root, inputPath))
  if (!isWithinRoot(root, directory) || !(await stat(directory)).isDirectory()) {
    throw new Error('dir must be an existing directory inside the current workspace')
  }
  return directory
}

/**
 * Resolve a local upload path, checking that it exists, is a regular file within
 * `maxUploadBytes`, and stays inside `allowedUploadRoots` (or `sessionCwd`, or
 * `process.cwd()` outside a session).
 *
 * Note: this runs `realpath -> stat -> readFile` sequentially, so a concurrent
 * local attacker with write access to the upload tree could theoretically race
 * between `stat` and `readFile` (TOCTOU).
 */
export async function resolveSafeUploadPath(
  inputPath: string,
  config: ResolvedConfig,
  sessionCwd?: string,
): Promise<{ resolvedPath: string, sizeBytes: number }> {
  const trimmed = inputPath.trim()
  if (trimmed === '') {
    throw new Error('file_path must be a non-empty path')
  }

  const trimmedSessionCwd = sessionCwd?.trim()
  const fallbackBase = trimmedSessionCwd && trimmedSessionCwd !== '' ? path.resolve(trimmedSessionCwd) : process.cwd()
  const candidatePath = path.isAbsolute(trimmed) ? trimmed : path.resolve(fallbackBase, trimmed)

  let resolvedPath: string
  try {
    resolvedPath = await realpath(candidatePath)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`cannot access upload file "${trimmed}": ${detail}`)
  }

  const info = await stat(resolvedPath)
  if (!info.isFile()) {
    throw new Error(`upload path "${trimmed}" is not a regular file`)
  }
  if (info.size > config.maxUploadBytes) {
    throw new Error(
      `upload file "${trimmed}" is ${info.size} bytes, exceeding maxUploadBytes (${config.maxUploadBytes})`,
    )
  }

  let configuredRoots: string[]
  let rootSource: string
  if (config.allowedUploadRoots.length > 0) {
    configuredRoots = config.allowedUploadRoots
    rootSource = 'allowedUploadRoots'
  } else if (trimmedSessionCwd && trimmedSessionCwd !== '') {
    configuredRoots = [path.resolve(trimmedSessionCwd)]
    rootSource = 'session workspace'
  } else {
    configuredRoots = [process.cwd()]
    rootSource = 'process.cwd()'
  }

  const resolvedRoots = await Promise.all(configuredRoots.map(resolveRoot))
  if (!resolvedRoots.some(root => isWithinRoot(root, resolvedPath))) {
    throw new Error(
      `upload file "${resolvedPath}" is outside ${rootSource} (${resolvedRoots.join(', ')}); configure allowedUploadRoots to permit this directory`,
    )
  }

  return { resolvedPath, sizeBytes: info.size }
}

function parseIpv4Tuple(host: string): [number, number, number, number] | undefined {
  const parts = host.split('.')
  if (parts.length !== 4) return undefined
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return undefined
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
    nums.push(n)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function isPrivateIpv4Tuple(a: number, b: number, _c: number, _d: number): boolean {
  if (a === 0) return true // 0.0.0.0/8 ("this" network)
  if (a === 10) return true // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true // 192.168.0.0/16 (RFC1918)
  return false
}

function parseIpv6Hextets(host: string): number[] | undefined {
  const withoutZone = host.split('%')[0] ?? host
  const parts = withoutZone.split('::')
  if (parts.length > 2) return undefined

  const parseSegment = (segment: string): number[] | undefined => {
    if (segment === '') return []
    const items = segment.split(':')
    const out: number[] = []
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!
      if (item.includes('.') && i === items.length - 1) {
        const ipv4 = parseIpv4Tuple(item)
        if (!ipv4) return undefined
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3])
        continue
      }
      if (!/^[0-9a-f]{1,4}$/i.test(item)) return undefined
      out.push(Number.parseInt(item, 16))
    }
    return out
  }

  const head = parseSegment(parts[0] ?? '')
  if (!head) return undefined

  if (parts.length === 1) {
    return head.length === 8 ? head : undefined
  }

  const tail = parseSegment(parts[1] ?? '')
  if (!tail) return undefined
  const zerosNeeded = 8 - (head.length + tail.length)
  if (zerosNeeded < 0) return undefined
  return [...head, ...Array<number>(zerosNeeded).fill(0), ...tail]
}

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const unwrapped = rawHostname.startsWith('[') && rawHostname.endsWith(']')
    ? rawHostname.slice(1, -1)
    : rawHostname
  const host = unwrapped.replace(/\.+$/, '').toLowerCase()
  if (host === '') return true

  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host === 'ip6-localhost'
    || host === 'ip6-loopback'
  ) {
    return true
  }

  const ipv4 = parseIpv4Tuple(host)
  if (ipv4) {
    return isPrivateIpv4Tuple(ipv4[0], ipv4[1], ipv4[2], ipv4[3])
  }

  if (host.includes(':')) {
    const hextets = parseIpv6Hextets(host)
    if (!hextets) return true // Fail closed on unparseable bracketed IPv6 literal.
    const h0 = hextets[0]!
    const allZeroPrefix6 = hextets.slice(0, 6).every(h => h === 0)
    const allZeroPrefix5 = hextets.slice(0, 5).every(h => h === 0)

    // Unspecified (::) and loopback (::1)
    if (allZeroPrefix6 && hextets[6] === 0 && (hextets[7] === 0 || hextets[7] === 1)) {
      return true
    }
    // Unique local IPv6 (fc00::/7) and link-local IPv6 (fe80::/10)
    if ((h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80) {
      return true
    }
    // IPv4-mapped IPv6 (::ffff:0:0/96) and deprecated IPv4-compatible IPv6 (::/96)
    if ((allZeroPrefix5 && hextets[5] === 0xffff) || allZeroPrefix6) {
      const g6 = hextets[6]!
      const g7 = hextets[7]!
      return isPrivateIpv4Tuple(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff)
    }
  }

  return false
}

/**
 * Validate a URL passed to `import_url`: requires `http:` or `https:`, and
 * rejects loopback/link-local/RFC1918 literal addresses unless
 * `config.allowPrivateImportUrls` is `true`.
 *
 * Note: DNS resolution and DNS-rebinding SSRF enforcement remain the
 * responsibility of the WeKnora server.
 */
export function assertSafeImportUrl(rawUrl: string, config: ResolvedConfig, toolName: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`${toolName}: "url" must be a valid absolute URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${toolName}: "url" must use http or https`)
  }
  if (!config.allowPrivateImportUrls && isPrivateOrLoopbackHost(parsed.hostname)) {
    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '')
    throw new Error(
      `${toolName}: "url" host "${cleanHost}" is a private or loopback address (set allowPrivateImportUrls: true to allow intranet URLs)`,
    )
  }
  return parsed.toString()
}
