#!/usr/bin/env node
// 存储层边界回归探针（第 3 轮审计固化的永久回归资产）。
//   node scripts/probe-storage.mjs
// 覆盖：同名库（TeleAgent 多账号）一次清理的备份不互相覆盖、按份恢复；
//       不同根下同名文件会话的隔离/恢复（内容不互换）；原路径被重新占用时
//       逐项失败、其余照常恢复、未恢复副本留在批次里；损坏的 settings.json
//       回退默认值；日志里的坏行（坏 JSON / 非对象 / 缺字段 / BOM）被跳过，
//       带 BOM 的好行仍能按 id 删除。

import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const execFileAsync = promisify(execFile)
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const engine = path.join(root, 'bin', 'engine.mjs')

let passed = 0
const failures = []
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`) }
}

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-probe-storage-'))
// 子进程的 HOME 也指到一次性目录：引擎里任何漏掉 --home 的路径只会落在临时
// 目录，绝不会碰真实用户的 agent 数据。
const childEnv = (dir) => ({ ...process.env, HOME: dir })
async function ej(dir, args) {
  const { stdout } = await execFileAsync(process.execPath, [engine, ...args, '--home', dir], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: childEnv(dir),
  })
  return JSON.parse(stdout)
}
const exists = async (p) => { try { await fsp.stat(p); return true } catch { return false } }
const past = new Date(Date.now() - 3 * 3_600_000)
const age = async (file) => { await fsp.utimes(file, past, past) }
const flatItems = async (dir) =>
  (await ej(dir, ['inventory', '--json', '--all'])).sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts))

try {
  // ── A：同名库（TeleAgent 两个账号各一份 teleagent.db）────────────────────
  // 备份按完整路径哈希分目录；不这样做后一份会覆盖前一份，先删的会话永久丢失。
  console.log('[A] 同名库的备份与按份恢复')
  const mkDb = async (file, sessionId, title) => {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const db = new DatabaseSync(file)
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER)')
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)')
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run(sessionId, title, '/tmp/proj', 1, 2)
    db.prepare('INSERT INTO message VALUES (?,?,?)').run(sessionId + '-m', sessionId, '{"text":"hi"}')
    db.close()
    await age(file)
  }
  const dbA = path.join(home, '.local/share/TeleAgent/users/acc-a/teleagent.db')
  const dbB = path.join(home, '.local/share/TeleAgent/users/acc-b/teleagent.db')
  await mkDb(dbA, 'sa', 'A 的会话')
  await mkDb(dbB, 'sb', 'B 的会话')
  const itemsA = await flatItems(home)
  const itemA = itemsA.find((i) => i.dbSessionId === 'sa')
  const itemB = itemsA.find((i) => i.dbSessionId === 'sb')
  check('同名库的两个会话都被列出', Boolean(itemA && itemB), `a=${Boolean(itemA)} b=${Boolean(itemB)}`)
  if (itemA && itemB) {
    const sel = path.join(home, 'sel-db.json')
    await fsp.writeFile(sel, JSON.stringify({ ids: [itemA.id, itemB.id] }))
    const clean = await ej(home, ['clean', '--selection', sel, '--json', '--apply', '--yes', '--all'])
    check('一次清理两个同名库成功', clean.dbDeleted === 2, JSON.stringify(clean).slice(0, 160))
    const backups = (await ej(home, ['backups', '--json'])).backups
    check('两份备份都在（没有互相覆盖）', backups.length === 2, `backups=${backups.length}`)
    for (const backup of backups) {
      const restored = await ej(home, ['restore-db', '--file', backup.file, '--json'])
      check(`按份恢复 ${path.basename(path.dirname(backup.file))}/teleagent.db 只补 1 个会话`,
            restored.restored === 1, JSON.stringify(restored).slice(0, 160))
    }
  }

  // ── B：不同根下同名文件会话 ───────────────────────────────────────────────
  console.log('[B] 同名文件会话的隔离与恢复')
  const c1 = path.join(home, '.claude/projects/p1/abc.jsonl')
  const c2 = path.join(home, '.claude/projects/p2/abc.jsonl')
  const mkSession = async (file, sid, text) => {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, JSON.stringify({ type: 'user', sessionId: sid, cwd: '/tmp/x', message: { role: 'user', content: text } }) + '\n')
    await age(file)
  }
  await mkSession(c1, 'abc', '第一个')
  await mkSession(c2, 'abc', '第二个')
  const itemsB = (await flatItems(home)).filter((i) => i.kind === 'session' && i.primary.startsWith(path.join(home, '.claude')))
  check('两个同名文件会话都被列出', itemsB.length === 2, `files=${itemsB.length}`)
  if (itemsB.length === 2) {
    const sel = path.join(home, 'sel-file.json')
    await fsp.writeFile(sel, JSON.stringify({ ids: itemsB.map((i) => i.id) }))
    await ej(home, ['clean', '--selection', sel, '--json', '--apply', '--yes', '--all'])
    const batch = (await ej(home, ['batches', '--json']))[0]
    check('隔离清单里两个条目都在', batch?.items?.length === 2, `items=${batch?.items?.length}`)
    const restored = await ej(home, ['restore', '--batch', batch.batchId, '--json'])
    check('两个同名文件会话都恢复成功', restored.restored === 2, JSON.stringify(restored).slice(0, 160))
    check('恢复后两个文件都在', (await exists(c1)) && (await exists(c2)))
    const t1 = await fsp.readFile(c1, 'utf8')
    const t2 = await fsp.readFile(c2, 'utf8')
    check('恢复内容没有互换', t1.includes('第一个') && t2.includes('第二个'))
  }

  // ── C：原路径被重新占用 ───────────────────────────────────────────────────
  console.log('[C] 原路径被占用时的逐项恢复')
  const x1 = path.join(home, '.claude/projects/p3/x1.jsonl')
  const x2 = path.join(home, '.claude/projects/p3/x2.jsonl')
  await mkSession(x1, 'x1', 'x1')
  await mkSession(x2, 'x2', 'x2')
  const itemsC = (await flatItems(home)).filter((i) => i.primary === x1 || i.primary === x2)
  const selC = path.join(home, 'sel-c.json')
  await fsp.writeFile(selC, JSON.stringify({ ids: itemsC.map((i) => i.id) }))
  await ej(home, ['clean', '--selection', selC, '--json', '--apply', '--yes', '--all'])
  // 取最新批次（按 createdAt 排序的第一个就是它）
  const batchC = (await ej(home, ['batches', '--json'])).find((b) => b.items.some((i) => i.primary === x1))
  await fsp.writeFile(x1, '用户又建了一个同名文件')
  const resC = await ej(home, ['restore', '--batch', batchC.batchId, '--json'])
  check('原路径被占用时整体不算失败', resC.restored === 1 && resC.failed?.length === 1, JSON.stringify(resC).slice(0, 200))
  check('冲突项带明确原因', /已存在/.test(resC.failed?.[0]?.error || ''), resC.failed?.[0]?.error || '')
  check('其余项照常恢复', resC.restored === 1, `restored=${resC.restored}`)
  const batchAfter = (await ej(home, ['batches', '--json'])).find((b) => b.batchId === batchC.batchId)
  check('未恢复项的隔离副本仍留在批次里',
        Boolean(batchAfter && batchAfter.items.some((i) => !i.restoredAt && i.paths.some((p) => p.to))))

  // ── D：损坏的 settings.json ───────────────────────────────────────────────
  console.log('[D] 设置文件损坏时的降级')
  const settingsFile = path.join(home, '.agent-session-cleaner/settings.json')
  await fsp.mkdir(path.dirname(settingsFile), { recursive: true })
  await fsp.writeFile(settingsFile, '{ 这不是 JSON')
  const invD = await ej(home, ['inventory', '--json', '--all'])
  check('settings.json 损坏时 inventory 仍正常', Array.isArray(invD.sources))
  const sD = await ej(home, ['settings', '--json'])
  check('损坏的设置读回默认值', sD.backup === true && sD.backupKeep === 20,
        `backup=${sD.backup} keep=${sD.backupKeep}`)

  // ── E：日志坏行 ───────────────────────────────────────────────────────────
  console.log('[E] 运行日志的坏行处理')
  const logs = path.join(home, '.agent-session-cleaner/logs')
  await fsp.mkdir(logs, { recursive: true })
  const month = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`
  const good = JSON.stringify({ time: new Date().toISOString(), action: 'clean', quarantined: 1 })
  await fsp.writeFile(path.join(logs, `activity-${month}.jsonl`), [
    '\uFEFF' + good,
    '{坏行',
    '[1,2]',
    JSON.stringify({ action: 5 }),
    good.replace('"clean"', '"restore"'),
  ].join('\n') + '\n')
  const logE = await ej(home, ['log', '--json', '--limit', '50'])
  check('坏行被跳过、好行保留', logE.entries.length === 2, `entries=${logE.entries?.length}`)
  if (logE.entries.length === 2) {
    const del = await ej(home, ['log-delete', '--ids', logE.entries[0].id, '--json'])
    check('带 BOM 的好行仍能按 id 删除', del.removed === 1, JSON.stringify(del).slice(0, 160))
  }
} finally {
  await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n通过 ${passed} · 失败 ${failures.length}`)
if (failures.length > 0) {
  console.log(`失败项：${failures.join('；')}`)
  process.exitCode = 1
} else {
  console.log('存储层探针全部通过 ✓')
}