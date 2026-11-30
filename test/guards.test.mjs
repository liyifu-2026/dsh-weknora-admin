import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertKnowledgeBaseAllowed,
  resolveConfig,
  resolveKnowledgeBaseId,
  resolveSafeUploadPath,
} from '../dist/index.js'

test('resolveKnowledgeBaseId uses arg, default, or single allow-listed KB and enforces allow-list', () => {
  const single = resolveConfig({ allowedKnowledgeBaseIds: ['kb-only'] })
  assert.equal(resolveKnowledgeBaseId(undefined, single, 'test'), 'kb-only')
  assert.throws(() => resolveKnowledgeBaseId('kb-other', single, 'test'), /not in allowedKnowledgeBaseIds/)
  assert.throws(() => assertKnowledgeBaseAllowed('kb-other', single), /not in allowedKnowledgeBaseIds/)

  const multi = resolveConfig({
    defaultKnowledgeBaseId: 'kb-a',
    allowedKnowledgeBaseIds: ['kb-a', 'kb-b'],
  })
  assert.equal(resolveKnowledgeBaseId(undefined, multi, 'test'), 'kb-a')
  assert.equal(resolveKnowledgeBaseId('kb-b', multi, 'test'), 'kb-b')

  const open = resolveConfig({})
  assert.throws(() => resolveKnowledgeBaseId(undefined, open, 'weknora_admin_upload_file'), /"knowledge_base_id" is required/)
})

test('resolveSafeUploadPath confines files to allowedUploadRoots and checks size', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weknora-admin-root-'))
  const outside = await mkdtemp(join(tmpdir(), 'weknora-admin-outside-'))
  try {
    const insideFile = join(root, 'guide.md')
    const outsideFile = join(outside, 'secret.txt')
    await writeFile(insideFile, 'hello weknora', 'utf8')
    await writeFile(outsideFile, 'outside', 'utf8')

    const cfg = resolveConfig({ allowedUploadRoots: [root], maxUploadBytes: 100 })
    const ok = await resolveSafeUploadPath(insideFile, cfg)
    assert.equal(ok.sizeBytes, 13)

    await assert.rejects(resolveSafeUploadPath(outsideFile, cfg), /outside allowedUploadRoots/)
    await assert.rejects(resolveSafeUploadPath(root, cfg), /not a regular file/)
    await assert.rejects(resolveSafeUploadPath(join(root, 'missing.md'), cfg), /cannot access upload file/)

    const tiny = resolveConfig({ allowedUploadRoots: [root], maxUploadBytes: 4 })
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
