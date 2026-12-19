#!/usr/bin/env node
// 清单层边界回归探针（第 3 轮审计固化的永久回归资产）。
//   node scripts/probe-inventory.mjs
// 覆盖：孤立代理项的标题（引擎输出必须是合法 JSON——Foundation 的
//       JSONSerialization 会拒绝整份含 "\ud800" 的文档，界面一条会话都看不到）；
//       非法 UTF-8 / 零字节 / 8MB 单行 / 目录名像会话文件 / 符号链接会话；
//       控制字符标题；损坏的扫描缓存；预览输出同样清洗；不同项目目录不并组；
//       --tool 未知来源明确报错。

import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const engine = path.join(root, 'bin', 'engine.mjs')

let passed = 0
const failures = []
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`) }
}

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-probe-inventory-'))
const childEnv = (dir) => ({ ...process.env, HOME: dir })
async function run(dir, args, timeout = 120_000) {
  const started = Date.now()
  const { stdout, stderr } = await execFileAsync(process.execPath, [engine, ...args, '--home', dir], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: childEnv(dir), timeout,
  }).catch((e) => ({ stdout: '', stderr: String(e.stderr || e.message) }))
  let json = null
  try { json = JSON.parse(stdout) } catch { /* 断言里区分 */ }
  return { json, stdout, stderr, ms: Date.now() - started }
}
const past = new Date(Date.now() - 3 * 3_600_000)
const proj = path.join(home, '.claude', 'projects', 'weird')
await fsp.mkdir(proj, { recursive: true })
const session = (sid, content) =>
  JSON.stringify({ type: 'user', sessionId: sid, cwd: '/tmp/weird', message: { role: 'user', content } }) + '\n'
const put = async (name, text) => {
  const file = path.join(proj, name)
  await fsp.writeFile(file, text)
  await fsp.utimes(file, past, past)
  return file
}
const flat = (inv) => inv?.sources?.flatMap((s) => s.projects.flatMap((p) => p.artifacts)) || []

try {
  // ── A：孤立代理项 ─────────────────────────────────────────────────────────
  console.log('[A] 孤立代理项的标题')
  await put('surrogate.jsonl', session('surrogate', 'bad \ud800 title'))
  const invA = await run(home, ['inventory', '--json', '--all'])
  check('孤立代理项：inventory 正常退出', Boolean(invA.json), invA.stderr.slice(0, 200))
  check('孤立代理项：输出里没有孤立代理项转义', !/\\ud[89ab][0-9a-f]{2}/i.test(invA.stdout),
        '仍含 \\ud8xx')
  const itemA = flat(invA.json).find((i) => i.primary.endsWith('surrogate.jsonl'))
  check('孤立代理项：标题替换成 U+FFFD', Boolean(itemA && itemA.title.includes('\uFFFD')),
        JSON.stringify(itemA?.title))

  // ── B：异常文件混合 ───────────────────────────────────────────────────────
  console.log('[B] 异常文件')
  // 非法 UTF-8 字节
  const badUtf8 = path.join(proj, 'badutf8.jsonl')
  await fsp.writeFile(badUtf8, Buffer.concat([
    Buffer.from('{"type":"user","sessionId":"badutf8","message":{"role":"user","content":"'),
    Buffer.from([0xC3, 0x28, 0xFF, 0xFE]),
    Buffer.from('"}}\n'),
  ]))
  await fsp.utimes(badUtf8, past, past)
  // 零字节
  await put('empty.jsonl', '')
  // 8MB 单行（超出头部窗口）
  await put('huge.jsonl', JSON.stringify({
    type: 'user', sessionId: 'huge',
    message: { role: 'user', content: 'x'.repeat(8 * 1024 * 1024) },
  }) + '\n')
  // 目录名像会话文件 / 符号链接会话 / 控制字符标题
  await fsp.mkdir(path.join(proj, 'dirnamed.jsonl'))
  const outside = path.join(home, 'outside.jsonl')
  await fsp.writeFile(outside, session('outside', '外面'))
  await fsp.symlink(outside, path.join(proj, 'link.jsonl'))
  await put('ctrl.jsonl', session('ctrl', '前\u0000后\u001f中\u200b间'))

  const invB = await run(home, ['inventory', '--json', '--all'])
  const itemsB = flat(invB.json)
  check('异常文件混合时 inventory 仍正常', Boolean(invB.json), invB.stderr.slice(0, 200))
  check('8MB 单行在 3 秒内返回', invB.ms < 3000, `ms=${invB.ms}`)
  check('目录名像会话文件时不被当成会话', !itemsB.some((i) => i.primary.endsWith('dirnamed.jsonl')))
  check('符号链接会话不被认领', !itemsB.some((i) => i.primary.endsWith('link.jsonl')))
  check('控制字符标题正常列出', itemsB.some((i) => i.primary.endsWith('ctrl.jsonl')))

  // ── C：损坏的扫描缓存 ─────────────────────────────────────────────────────
  console.log('[C] 扫描缓存损坏')
  const cacheFile = path.join(home, '.agent-session-cleaner', 'scan-cache.json')
  await fsp.mkdir(path.dirname(cacheFile), { recursive: true })
  await fsp.writeFile(cacheFile, '{ "entries": [坏掉的内容')
  const invC = await run(home, ['inventory', '--json', '--all'])
  check('扫描缓存损坏时 inventory 仍正常', Boolean(invC.json), invC.stderr.slice(0, 200))

  // ── C2：旧版本的扫描缓存 ───────────────────────────────────────────────────
  // 条目的命中判定只看会话文件的 mtime+size。标题 / cwd / 项目的提取规则变了以后，
  // 文件没动的会话会一直复用旧条目——旧版本的缓存必须整体作废。
  console.log('[C2] 旧版本的扫描缓存')
  {
    const target = path.join(proj, 'ctrl.jsonl')
    const st = await fsp.stat(target)
    const key = `claude|${target}`
    const stamp = { mtimeMs: st.mtimeMs, sizeBytes: st.size, index: '' }
    await fsp.writeFile(cacheFile, JSON.stringify({
      version: 1,
      entries: { [key]: { ...stamp, title: '旧规则算出的标题', cwd: '/旧/项目', project: '旧项目', at: new Date().toISOString() } },
    }))
    const invOld = await run(home, ['inventory', '--json', '--all'])
    const row = flat(invOld.json).find((i) => i.primary === target)
    check('旧版本缓存里的标题 / 项目不被复用', Boolean(invOld.json) && row && !row.title.includes('旧规则') && row.project !== '旧项目',
      JSON.stringify(row && [row.title, row.project]))
    const saved = JSON.parse(await fsp.readFile(cacheFile, 'utf8'))
    check('重新写出的缓存带当前版本号', saved.version === 2, JSON.stringify(saved.version))
    // 对照：版本号与指纹都一致的条目照常命中——证明上一条不是因为指纹对不上才没复用。
    await fsp.writeFile(cacheFile, JSON.stringify({
      version: 2,
      entries: { [key]: { ...stamp, title: '缓存命中的标题', cwd: '/tmp/weird', project: 'weird', at: new Date().toISOString() } },
    }))
    const invHit = await run(home, ['inventory', '--json', '--all'])
    const hit = flat(invHit.json).find((i) => i.primary === target)
    check('对照：当前版本、指纹一致的缓存条目照常复用', hit?.title === '缓存命中的标题', JSON.stringify(hit?.title))
  }

  // ── D：预览输出同样清洗 ───────────────────────────────────────────────────
  console.log('[D] 预览输出')
  const previewTarget = flat(invC.json).find((i) => i.primary.endsWith('surrogate.jsonl'))
  if (previewTarget) {
    const pv = await run(home, ['preview', '--id', previewTarget.id, '--json'])
    check('预览：正常返回', Boolean(pv.json), pv.stderr.slice(0, 200))
    check('预览：输出里没有孤立代理项转义', !/\\ud[89ab][0-9a-f]{2}/i.test(pv.stdout))
  } else {
    check('预览：找到目标会话', false)
  }

  // ── E：项目分组与来源过滤 ─────────────────────────────────────────────────
  console.log('[E] 分组与过滤')
  const proj2 = path.join(home, '.claude', 'projects', 'other')
  await fsp.mkdir(proj2, { recursive: true })
  const other = path.join(proj2, 'o1.jsonl')
  await fsp.writeFile(other, session('o1', '另一个项目'))
  await fsp.utimes(other, past, past)
  const invE = await run(home, ['inventory', '--json', '--all'])
  const claude = invE.json?.sources.find((s) => s.id === 'claude')
  check('不同项目目录分成两组', claude?.projects?.length === 2, `groups=${claude?.projects?.length}`)
  const bad = await run(home, ['inventory', '--json', '--tool', 'nope'])
  check('未知来源明确报错', !bad.json && /未知来源/.test(bad.stderr), bad.stderr.slice(0, 160))
} finally {
  await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n通过 ${passed} · 失败 ${failures.length}`)
if (failures.length > 0) {
  console.log(`失败项：${failures.join('；')}`)
  process.exitCode = 1
} else {
  console.log('清单层探针全部通过 ✓')
}