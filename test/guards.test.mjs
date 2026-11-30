import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertKnowledgeBaseAllowed,
  assertSafeImportUrl,
  resolveConfig,
  resolveKnowledgeBaseId,
  resolveSafeUploadPath,
} from '../dist/index.js'

const NO_ENV = { env: false }

test('resolveKnowledgeBaseId uses arg, default, or single allow-listed KB and enforces allow-list', () => {
  const single = resolveConfig({ apiKey: 'sk-test', allowedKnowledgeBaseIds: ['kb-only'] }, NO_ENV)
  assert.equal(resolveKnowledgeBaseId(undefined, single, 'test'), 'kb-only')
  assert.throws(() => resolveKnowledgeBaseId('kb-other', single, 'test'), /not in allowedKnowledgeBaseIds/)
  assert.throws(() => assertKnowledgeBaseAllowed('kb-other', single), /not in allowedKnowledgeBaseIds/)

  const multi = resolveConfig({
    apiKey: 'sk-test',
    defaultKnowledgeBaseId: 'kb-a',
    allowedKnowledgeBaseIds: ['kb-a', 'kb-b'],
  }, NO_ENV)
  assert.equal(resolveKnowledgeBaseId(undefined, multi, 'test'), 'kb-a')
  assert.equal(resolveKnowledgeBaseId('kb-b', multi, 'test'), 'kb-b')

  const open = resolveConfig({ apiKey: 'sk-test' }, NO_ENV)
  assert.throws(() => resolveKnowledgeBaseId(undefined, open, 'weknora_admin_upload_file'), /"knowledge_base_id" is required/)
})

test('resolveSafeUploadPath confines files to allowedUploadRoots, checks size, and blocks symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weknora-admin-root-'))
  const outside = await mkdtemp(join(tmpdir(), 'weknora-admin-outside-'))
  try {
    const insideFile = join(root, 'guide.md')
    const outsideFile = join(outside, 'secret.txt')
    await writeFile(insideFile, 'hello weknora', 'utf8')
    await writeFile(outsideFile, 'outside', 'utf8')

    const cfg = resolveConfig({ apiKey: 'sk-test', allowedUploadRoots: [root], maxUploadBytes: 100 }, NO_ENV)
    const ok = await resolveSafeUploadPath(insideFile, cfg)
    assert.equal(ok.sizeBytes, 13)

    await assert.rejects(resolveSafeUploadPath(outsideFile, cfg), /outside allowedUploadRoots/)
    await assert.rejects(resolveSafeUploadPath(root, cfg), /not a regular file/)
    await assert.rejects(resolveSafeUploadPath(join(root, 'missing.md'), cfg), /cannot access upload file/)

    const tiny = resolveConfig({ apiKey: 'sk-test', allowedUploadRoots: [root], maxUploadBytes: 4 }, NO_ENV)
    await assert.rejects(resolveSafeUploadPath(insideFile, tiny), /exceeding maxUploadBytes/)

    // Symlink escaping allowedUploadRoots must also be blocked when symlinks are supported.
    const linkPath = join(root, 'escape-link.txt')
    let symlinkCreated = false
    try {
      await symlink(outsideFile, linkPath)
      symlinkCreated = true
    } catch {
      // Unprivileged Windows accounts may not have SeCreateSymbolicLinkPrivilege.
    }
    if (symlinkCreated) {
      await assert.rejects(resolveSafeUploadPath(linkPath, cfg), /outside allowedUploadRoots/)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('resolveSafeUploadPath falls back to sessionCwd when allowedUploadRoots is empty and honors explicit roots first', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'weknora-session-ws-'))
  const explicitRoot = await mkdtemp(join(tmpdir(), 'weknora-explicit-root-'))
  try {
    const wsFile = join(workspace, 'daily.md')
    const explicitFile = join(explicitRoot, 'manual.md')
    await writeFile(wsFile, '# Workspace doc', 'utf8')
    await writeFile(explicitFile, '# Explicit doc', 'utf8')

    const noRootsCfg = resolveConfig({ apiKey: 'sk-test' }, NO_ENV)
    const relResolved = await resolveSafeUploadPath('daily.md', noRootsCfg, workspace)
    assert.equal(relResolved.resolvedPath, await realpath(wsFile))

    await assert.rejects(
      resolveSafeUploadPath(explicitFile, noRootsCfg, workspace),
      /outside session workspace/,
    )

    const explicitCfg = resolveConfig({ apiKey: 'sk-test', allowedUploadRoots: [explicitRoot] }, NO_ENV)
    const allowedFromExplicit = await resolveSafeUploadPath(explicitFile, explicitCfg, workspace)
    assert.equal(allowedFromExplicit.resolvedPath, await realpath(explicitFile))

    await assert.rejects(
      resolveSafeUploadPath('daily.md', explicitCfg, workspace),
      /outside allowedUploadRoots/,
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(explicitRoot, { recursive: true, force: true })
  }
})

test('assertSafeImportUrl validates schemes and blocks loopback/private/metadata addresses unless opted in', () => {
  const strictCfg = resolveConfig({ apiKey: 'sk-test' }, NO_ENV)

  assert.equal(
    assertSafeImportUrl('https://example.com/docs/guide.pdf', strictCfg, 'import_url'),
    'https://example.com/docs/guide.pdf',
  )
  assert.equal(
    assertSafeImportUrl('http://[2606:4700:4700::1111]/doc', strictCfg, 'import_url'),
    'http://[2606:4700:4700::1111]/doc',
  )

  for (const badScheme of ['not a url', 'ftp://example.com/file', 'file:///etc/passwd']) {
    assert.throws(
      () => assertSafeImportUrl(badScheme, strictCfg, 'import_url'),
      /must be a valid absolute URL|must use http or https/,
    )
  }

  for (const privateUrl of [
    'http://localhost:8080/page',
    'http://app.localhost/page',
    'http://printer.local/status',
    'http://127.0.0.1:8080/admin',
    'http://0.0.0.0/status',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/internal',
    'http://100.64.0.1/cgnat',
    'http://172.16.0.10/intranet',
    'http://192.168.1.50/wiki',
    'http://[::]/',
    'http://[::1]:8080/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
  ]) {
    assert.throws(
      () => assertSafeImportUrl(privateUrl, strictCfg, 'import_url'),
      /private or loopback address/,
      `Expected ${privateUrl} to be blocked`,
    )
  }

  const intranetCfg = resolveConfig({ apiKey: 'sk-test', allowPrivateImportUrls: true }, NO_ENV)
  assert.equal(
    assertSafeImportUrl('http://127.0.0.1:8080/internal', intranetCfg, 'import_url'),
    'http://127.0.0.1:8080/internal',
  )
  assert.equal(
    assertSafeImportUrl('http://192.168.1.50/wiki', intranetCfg, 'import_url'),
    'http://192.168.1.50/wiki',
  )
})
