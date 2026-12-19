#!/usr/bin/env node
// 无界面 GUI 冒烟：用真实的视图模型与窗口控制器（macapp/Sources）跑一遍
// 启动 / 勾选 / 恢复 / 各窗口刷新。
//
//   node scripts/vm-check.mjs
//
// 在一次性 HOME 上准备夹具并预置一个"文件 + 库内会话"的清理批次，把
// macapp/Tools/ViewModelSmoke/main.swift 与全部界面源码（除 main.swift）编成一个
// 命令行程序执行。引擎子进程的 HOME 也指向这个一次性目录。

import { execFileSync } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'
import { buildFixtures, ageFixtures } from './fixtures.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const sourcesDir = path.join(root, 'macapp', 'Sources')
const smokeSwift = path.join(root, 'macapp', 'Tools', 'ViewModelSmoke', 'main.swift')
const engineEntry = path.join(root, 'bin', 'engine.mjs')

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-vm-'))
const buildDir = path.join(home, 'build')
await fsp.mkdir(buildDir, { recursive: true })
const env = { ...process.env, HOME: home }
const engineArgs = (...args) => [path.join(root, 'bin', 'engine.mjs'), ...args, '--home', home]

try {
  const fx = await buildFixtures(home)
  // 同一项目下的第二个会话：验证搜索过滤时项目行复选框只作用于显示中的会话。
  const second = path.join(path.dirname(fx.claudeFile), 'def456.jsonl')
  await fsp.writeFile(second,
    JSON.stringify({ type: 'user', sessionId: 'def456', cwd: '/tmp/work/myproj', message: { role: 'user', content: '另一个会话' } }) + '\n')
  await ageFixtures(fx)
  const past = new Date(Date.now() - 2 * 3_600_000)
  await fsp.utimes(second, past, past)

  // 预置一个"文件 + 库内会话"的清理批次，供恢复流程使用。
  const inv = JSON.parse(execFileSync(process.execPath, engineArgs('inventory', '--json', '--all'), { encoding: 'utf8', env }))
  const items = inv.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts))
  const file = items.find((i) => i.primary === fx.claudeFile)
  const db = items.find((i) => i.kind === 'db-session' && i.selectable)
  if (!file || !db) throw new Error('夹具缺少可选的文件/库内会话')
  const selection = path.join(home, 'pre-sel.json')
  await fsp.writeFile(selection, JSON.stringify({ ids: [file.id, db.id] }))
  execFileSync(process.execPath, engineArgs('clean', '--selection', selection, '--json', '--apply', '--yes', '--all'), { encoding: 'utf8', env })

  await esbuild.build({
    entryPoints: [engineEntry],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    outfile: path.join(buildDir, 'engine.cjs'),
    logLevel: 'silent',
  })
  const swiftFiles = (await fsp.readdir(sourcesDir))
    .filter((f) => f.endsWith('.swift') && f !== 'main.swift')
    .map((f) => path.join(sourcesDir, f))
  const binary = path.join(buildDir, 'vm-smoke')
  // stderr 直接透传：编译警告要能被看到。
  execFileSync('swiftc', ['-O', '-o', binary, smokeSwift, ...swiftFiles], { stdio: ['ignore', 'inherit', 'inherit'] })
  const result = execFileSync(binary, [], {
    encoding: 'utf8',
    env: { ...env, ASC_TEST_HOME: home },
    timeout: 10 * 60 * 1000,
    maxBuffer: 32 * 1024 * 1024,
  })
  process.stdout.write(result)
  if (!result.includes('失败 0')) {
    console.error('视图模型冒烟失败')
    process.exitCode = 1
  } else {
    console.log('视图模型冒烟全部通过 ✓')
  }
} finally {
  await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
}
