// 目录被占用时的降级移动：整目录 rename 必然 EPERM（目录内有文件被进程持有），
// 必须降级为逐文件移动——能移走的进隔离区，被锁定的跳过并上报。
//
// 真实占用用 PowerShell 以 FileShare.None 打开文件模拟；环境不支持时跳过该用例。

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { quarantineArtifacts, restoreArtifacts } from '../src/quarantine.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 用 PowerShell 独占打开文件一段时间；返回 { proc, ok } */
async function holdFileLock(file) {
  if (process.platform !== 'win32') return { proc: null, ok: false }
  const quoted = String(file).replace(/'/g, "''")
  const proc = spawn('powershell.exe', ['-NoProfile', '-Command',
    `$f=[IO.File]::Open('${quoted}','Open','ReadWrite','None'); Start-Sleep -Seconds 12; $f.Close()`],
  { stdio: 'ignore' })
  await sleep(2500)
  if (proc.exitCode !== null) return { proc: null, ok: false } // 起不来（无 PowerShell）→ 跳过
  return { proc, ok: true }
}

async function makeLogsDir() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-busy-'))
  const logs = path.join(home, '.workbuddy', 'logs')
  await fsp.mkdir(logs, { recursive: true })
  for (const n of ['app-1.log', 'app-2.log', 'app-3.log']) {
    await fsp.writeFile(path.join(logs, n), 'x'.repeat(1024))
  }
  const live = path.join(logs, 'app-live.log')
  await fsp.writeFile(live, 'y'.repeat(512))
  const artifact = {
    id: 'busy-test',
    source: 'aux',
    sourceLabel: 'WorkBuddy logs',
    kind: 'aux',
    paths: [logs],
    primary: logs,
    root: path.join(home, '.workbuddy'),
    isDir: true,
    sizeBytes: 4 * 1024,
    mtimeMs: Date.now(),
  }
  return { home, logs, live, artifact }
}

test('占用降级：整目录被占用时逐文件移动，锁定项跳过并上报', async () => {
  const { home, logs, live, artifact } = await makeLogsDir()
  const lock = await holdFileLock(live)
  if (!lock.ok) return // 环境无法模拟文件占用（非 Windows / 无 PowerShell）
  try {
    const result = await quarantineArtifacts([artifact], { home, platform: 'win32', mode: 'quarantine' })
    // 不再整批失败
    assert.equal(result.lockedCount, 1, 'exactly one file reported as locked')
    assert.equal(result.skippedBusy.length, 0, 'artifact itself is not fully skipped')
    assert.equal(result.manifest.items.length, 1, 'item recorded')

    const item = result.manifest.items[0]
    assert.equal(item.paths.length, 3, 'three movable files went to quarantine')
    assert.equal(item.locked.length, 1, 'locked file recorded on the item')
    assert.match(item.locked[0].path, /app-live\.log$/)

    // 源目录只剩被占用的那一个
    const left = await fsp.readdir(logs)
    assert.deepEqual(left, ['app-live.log'], 'locked file stays, the rest moved')
  } finally {
    lock.proc.kill()
    await sleep(300)
  }

  // 恢复：已移动的三个能还原（被占用的那个一直在原地，不应冲突）
  const restored = await restoreArtifacts({ home, platform: 'win32', last: true })
  assert.ok(restored.some((r) => r.restored), 'partial-move item restores its moved files')
  const after = (await fsp.readdir(logs)).sort()
  assert.deepEqual(after, ['app-1.log', 'app-2.log', 'app-3.log', 'app-live.log'], 'all four files present again')
})

test('占用降级：整条都被占用时跳过该条目、不中断整批清理', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-busy2-'))
  const a = path.join(home, 'A', 'logs')
  const b = path.join(home, 'B', 'logs')
  await fsp.mkdir(a, { recursive: true })
  await fsp.mkdir(b, { recursive: true })
  const aLive = path.join(a, 'only-live.log')
  await fsp.writeFile(aLive, 'a'.repeat(256))
  await fsp.writeFile(path.join(b, 'ok.log'), 'b'.repeat(256))

  const mk = (dir, id) => ({
    id, source: 'aux', sourceLabel: 'logs', kind: 'aux',
    paths: [dir], primary: dir, root: path.dirname(dir),
    isDir: true, sizeBytes: 256, mtimeMs: Date.now(),
  })

  const lock = await holdFileLock(aLive)
  if (!lock.ok) return
  try {
    const result = await quarantineArtifacts([mk(a, 'item-a'), mk(b, 'item-b')], {
      home, platform: 'win32', mode: 'quarantine',
    })
    assert.equal(result.skippedBusy.length, 1, 'fully-locked artifact skipped, not fatal')
    assert.equal(result.skippedBusy[0].id, 'item-a')
    assert.equal(result.manifest.items.length, 1, 'the other artifact still cleaned')
    assert.equal(result.manifest.items[0].id, 'item-b')
    // A 仍在原处，B 整个目录已移入隔离区（未占用的走整目录 rename）
    assert.ok(await fsp.stat(aLive), 'locked artifact stays untouched')
    assert.equal(await fsp.stat(b).then(() => true).catch(() => false), false, 'clean artifact moved away as a whole')
  } finally {
    lock.proc.kill()
    await sleep(300)
  }
})

test('全部条目都被占用时不留空批次目录', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-busy3-'))
  const dir = path.join(home, 'C', 'logs')
  await fsp.mkdir(dir, { recursive: true })
  const live = path.join(dir, 'only.log')
  await fsp.writeFile(live, 'c'.repeat(128))
  const artifact = {
    id: 'only', source: 'aux', sourceLabel: 'logs', kind: 'aux',
    paths: [dir], primary: dir, root: path.dirname(dir),
    isDir: true, sizeBytes: 128, mtimeMs: Date.now(),
  }
  const lock = await holdFileLock(live)
  if (!lock.ok) return
  try {
    const result = await quarantineArtifacts([artifact], { home, platform: 'win32', mode: 'quarantine' })
    assert.equal(result.skippedBusy.length, 1)
    assert.equal(result.manifest.items.length, 0)
    // 空批次目录已清理
    const qroot = path.join(home, '.agent-session-cleaner', 'quarantine')
    const batches = await fsp.readdir(qroot).catch(() => [])
    assert.equal(batches.length, 0, 'no empty batch directory left behind')
  } finally {
    lock.proc.kill()
    await sleep(300)
  }
})
