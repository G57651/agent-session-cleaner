import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validateArtifact } from '../src/safety.mjs'
import { quarantineArtifacts, listBatches, restoreArtifacts, purgeQuarantine, restoreQuarantineItems, purgeQuarantineItems, quarantineVault } from '../src/quarantine.mjs'
import { scan } from '../src/scan.mjs'

async function makeArtifact() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-q-'))
  const root = path.join(home, '.claude', 'projects')
  const file = path.join(root, 'proj', 's.jsonl')
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, '{"sessionId":"s"}\nhello session')
  return {
    home,
    root,
    file,
    artifact: {
      id: 'test-artifact',
      source: 'claude',
      sourceLabel: 'Claude Code',
      kind: 'session',
      paths: [file],
      primary: file,
      root,
      sizeBytes: 13,
      mtimeMs: Date.now(),
    },
  }
}

test('safety rejects outside paths, roots themselves and symlinks', async () => {
  const { home, root, file } = await makeArtifact()
  const outside = path.join(home, 'outside.txt')
  await fsp.writeFile(outside, 'nope')

  await assert.rejects(
    validateArtifact({ paths: [outside], root }),
    /安全根之外/,
  )
  await assert.rejects(
    validateArtifact({ paths: [root], root }),
    /安全根本身/,
  )

  // Windows refuses symlink creation without admin/developer mode (EPERM).
  // The symlink guard itself is platform-independent; this suite exercises it
  // only when the current environment permits creating symlinks.
  const link = path.join(root, 'link.jsonl')
  let linkCreated = false
  try {
    await fsp.symlink(file, link)
    linkCreated = true
  } catch (err) {
    if (!['EPERM', 'EACCES', 'ENOENT'].includes(err.code)) throw err
  }
  if (linkCreated) {
    await assert.rejects(
      validateArtifact({ paths: [link], root }),
      /符号链接/,
    )
  }
})

test('quarantine moves an artifact and restore puts it back', async () => {
  const { home, file, artifact } = await makeArtifact()
  const result = await quarantineArtifacts([artifact], {
    home,
    platform: process.platform,
    mode: 'quarantine',
  })
  assert.equal(result.manifest.items.length, 1)
  assert.equal(await fsp.readFile(file, 'utf8').catch(() => null), null)

  const batches = await listBatches({ home, platform: process.platform })
  assert.equal(batches.length, 1)
  assert.equal(batches[0].items[0].id, 'test-artifact')

  const restored = await restoreArtifacts({ home, platform: process.platform, last: true })
  assert.equal(restored.length, 1)
  assert.equal(restored[0].restored, true)
  assert.equal(await fsp.readFile(file, 'utf8'), '{"sessionId":"s"}\nhello session')
})

test('restore refuses to overwrite an existing original path', async () => {
  const { home, file, artifact } = await makeArtifact()
  await quarantineArtifacts([artifact], {
    home,
    platform: process.platform,
    mode: 'quarantine',
  })
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, 'new file')
  await assert.rejects(
    restoreArtifacts({ home, platform: process.platform, last: true }),
    /拒绝覆盖/,
  )
})

test('permanent mode deletes the artifact and records history', async () => {
  const { home, file, artifact } = await makeArtifact()
  const result = await quarantineArtifacts([artifact], {
    home,
    platform: process.platform,
    mode: 'permanent',
  })
  assert.equal(result.mode, 'permanent')
  assert.equal(await fsp.readFile(file, 'utf8').catch(() => null), null)
  const history = path.join(home, '.agent-session-cleaner', 'history', result.batchId, 'manifest.json')
  assert.ok(await fsp.stat(history))
})

test('purge removes quarantine batches and frees their data', async () => {
  const { home, file, artifact } = await makeArtifact()
  const cleaned = await quarantineArtifacts([artifact], {
    home,
    platform: process.platform,
    mode: 'quarantine',
  })
  assert.equal(await fsp.readFile(file, 'utf8').catch(() => null), null)

  const preview = await purgeQuarantine({ home, platform: process.platform, all: true, dryRun: true })
  assert.equal(preview.batches.length, 1)
  assert.ok(preview.bytes > 0)
  assert.ok(await fsp.stat(cleaned.dir))

  const purged = await purgeQuarantine({ home, platform: process.platform, all: true, dryRun: false })
  assert.equal(purged.removed, 1)
  await assert.rejects(fsp.stat(cleaned.dir))
  assert.equal((await listBatches({ home, platform: process.platform })).length, 0)
})

test('end-to-end scan -> quarantine -> restore on a fake home', async () => {
  const { home } = await makeArtifact()
  const file = path.join(home, '.claude', 'projects', 'proj', 's.jsonl')
  const old = new Date(Date.now() - 200 * 86_400_000)
  await fsp.utimes(file, old, old)

  const result = await scan({
    home,
    platform: process.platform,
    env: {},
    olderThanDays: 90,
    minSize: 0,
    all: false,
  })
  assert.equal(result.candidates.length, 1)
  const clean = await quarantineArtifacts(result.candidates, {
    home,
    platform: process.platform,
    mode: 'quarantine',
  })
  assert.equal(clean.manifest.items.length, 1)
  assert.equal(await fsp.readFile(file, 'utf8').catch(() => null), null)
  await restoreArtifacts({ home, platform: process.platform, last: true })
  assert.equal(await fsp.readFile(file, 'utf8'), '{"sessionId":"s"}\nhello session')
})

test('item-level restore/purge results carry item info (activity log depends on it)', async () => {
  const { home, file, artifact } = await makeArtifact()
  await quarantineArtifacts([artifact], { home, platform: process.platform, mode: 'quarantine' })
  const batches = await listBatches({ home, platform: process.platform })
  const batchId = batches[0].batchId
  const itemId = batches[0].items[0].id

  // 条目级恢复：结果必须带 item（GUI/活动日志展示条目信息）
  const restored = await restoreQuarantineItems({
    home, platform: process.platform, batchId, itemIds: [itemId],
  })
  assert.equal(restored.length, 1)
  assert.equal(restored[0].restored, true)
  assert.ok(restored[0].item, 'restore 结果缺 item')
  assert.equal(restored[0].item.primary, file)
  assert.ok(restored[0].item.restoredAt)

  // vault 列表里该条目已标记 restoredAt（GUI 靠它过滤已恢复条目）
  const vault = await quarantineVault({ home, platform: process.platform })
  const vaultItem = vault.batches.flatMap((b) => b.items).find((i) => i.id === itemId)
  assert.ok(vaultItem && vaultItem.restoredAt)

  // 再次隔离同一工件 → 条目级永久删除：结果必须带 item 且 sizeBytes 完整
  // （活动日志按 item.sizeBytes 统计释放字节数——历史上缺 item 导致恒记 0 B）
  const clean2 = await quarantineArtifacts([artifact], { home, platform: process.platform, mode: 'quarantine' })
  const batches2 = await listBatches({ home, platform: process.platform })
  const target = batches2.find((b) => b.batchId === clean2.batchId)
  const purged = await purgeQuarantineItems({
    home, platform: process.platform, batchId: clean2.batchId, itemIds: [target.items[0].id],
  })
  assert.equal(purged.length, 1)
  assert.equal(purged[0].purged, true)
  assert.ok(purged[0].item, 'purge 结果缺 item')
  assert.equal(purged[0].item.sizeBytes, artifact.sizeBytes)
  // 条目删除后文件从隔离区消失
  await assert.rejects(fsp.stat(clean2.dir))
})
