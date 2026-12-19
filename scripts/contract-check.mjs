#!/usr/bin/env node
// Swift↔engine JSON contract smoke test.
//
//   node scripts/contract-check.mjs
//
// Drives the real engine against a throwaway HOME, captures every command's
// JSON output, then decodes it with the exact Codable models the GUI uses
// (macapp/Sources/EngineClient.swift is compiled into the test binary — no
// hand-maintained copy that can drift away from the real thing).
//
// The driver (macapp/Tools/ContractSmoke/main.swift) also decodes outputs with
// optional fields stripped (older engine / older journal entries) and checks a
// few semantic shapes the windows rely on.

import { execFile, execFileSync } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { buildFixtures, ageFixtures } from './fixtures.mjs'

const execFileAsync = promisify(execFile)
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const engine = path.join(root, 'bin', 'engine.mjs')
const driverSwift = path.join(root, 'macapp', 'Tools', 'ContractSmoke', 'main.swift')
// 驱动直接拿界面层的模型与时间解析函数来解码（不依赖窗口代码）。
const guiSources = ['EngineClient.swift', 'Helpers.swift'].map((f) => path.join(root, 'macapp', 'Sources', f))

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-contract-'))
const outDir = path.join(home, 'contract')
await fsp.mkdir(outDir, { recursive: true })
// HOME 也指到临时目录：引擎内部若有哪条路径漏掉 --home，也不会碰真实用户数据。
const env = { ...process.env, HOME: home }

function runEngine(args) {
  return execFileAsync(process.execPath, [engine, ...args, '--home', home], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env,
  })
}

async function capture(name, args) {
  const { stdout } = await runEngine(args)
  await fsp.writeFile(path.join(outDir, `${name}.json`), stdout, 'utf8')
  console.log(`captured ${name}`)
}

try {
  const fx = await buildFixtures(home)
  // 回拨 mtime：否则刚写出的夹具全部命中"活跃会话"判定而被默认隐藏。
  await ageFixtures(fx)
  const listFlags = ['--all', '--include-subagents', '--include-aux']
  const inv = JSON.parse((await runEngine(['inventory', '--json', ...listFlags])).stdout)
  const allItems = inv.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts))
  const ids = allItems.filter((item) => item.selectable).map((item) => item.id)
  const selectionFile = path.join(home, 'selection.json')
  await fsp.writeFile(selectionFile, JSON.stringify({ ids }))

  await capture('inventory', ['inventory', '--json', ...listFlags])
  await capture('clean', ['clean', '--selection', selectionFile, '--json', '--apply', '--yes', ...listFlags])
  await capture('batches', ['batches', '--json'])
  await capture('backups', ['backups', '--json'])
  await capture('restore', ['restore', '--last', '--json'])

  // 部分失败的恢复：两个文件会话的批次，其中一个的原路径被外部重建 →
  // restored 1 / failed 1。GUI 靠 failed 明细把"为什么这一项没回来"显示出来。
  const fileItems = allItems.filter((item) => item.kind === 'session' && item.selectable && !item.isDir)
  if (fileItems.length >= 2) {
    const [keep, blocked] = fileItems
    const selection2 = path.join(home, 'selection2.json')
    await fsp.writeFile(selection2, JSON.stringify({ ids: [keep.id, blocked.id] }))
    await runEngine(['clean', '--selection', selection2, '--json', '--apply', '--yes', ...listFlags])
    await fsp.writeFile(blocked.primary, '外部重建的文件，占住原路径\n')
    await capture('restore-partial', ['restore', '--last', '--json'])
  } else {
    throw new Error(`夹具缺少两个可选的文件会话（只有 ${fileItems.length} 个），无法覆盖部分失败的恢复`)
  }

  await capture('protect', ['protect', '--ids', ids[0], '--json'])
  // 预览不带任何筛选参数（GUI 就这么调）：界面上列得出的会话必须预览得出。
  await capture('preview', ['preview', '--id', ids[0], '--json'])
  await capture('stats', ['stats', '--json'])
  await capture('restore-db', ['restore-db', '--last', '--json'])
  await capture('purge', ['purge', '--older-than', '0', '--apply', '--yes', '--json'])
  await capture('doctor', ['doctor', '--json'])
  await capture('settings', ['settings', '--json'])
  await capture('log', ['log', '--limit', '20', '--json'])
  // 含已恢复 / 部分恢复批次的列表形状
  await capture('batches-after', ['batches', '--json'])
  // 日志删除/清空的真实输出也纳入契约验证
  const logJson = JSON.parse(await fsp.readFile(path.join(outDir, 'log.json'), 'utf8'))
  const firstId = logJson.entries[0]?.id
  if (firstId) await capture('log-delete', ['log-delete', '--ids', firstId, '--json'])
  await capture('log-clear', ['log-clear', '--yes', '--json'])

  // Compile the driver + the real models, then decode every captured output.
  const binary = path.join(os.tmpdir(), `asc-contract-smoke-${process.pid}`)
  execFileSync('swiftc', ['-O', '-o', binary, driverSwift, ...guiSources], { stdio: 'inherit' })
  try {
    const result = execFileSync(binary, [outDir], { encoding: 'utf8' })
    process.stdout.write(result)
    if (!result.includes('CONTRACT_OK')) {
      console.error('契约解码失败')
      process.exitCode = 1
    } else {
      console.log('Swift JSON 契约全部通过 ✓')
    }
  } finally {
    await fsp.rm(binary, { force: true }).catch(() => {})
  }
} finally {
  await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
}
