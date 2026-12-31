#!/usr/bin/env node
// 边界场景回归探针（多轮审计固化的永久回归资产）。
//   node scripts/probe-edge.mjs
// 覆盖：prefs 驱动的 purge 默认值、purge-days 校验、跨批次同 id 歧义（双 live
//       / 混合已恢复副本）、恢复覆盖守卫、跨月日志批量删除、--home 指向文件时的
//       优雅降级、Codex 根目录索引与索引清空、恢复日志的批次关联、目录迁移失败
//       不留半迁移、数据目录迁移后的恢复、日志缺失时的按批恢复、没有隔离批次时
//       的库内恢复、幽灵条目的逐条恢复与字节口径、隔离区/备份目录互斥、清单归一、
//       日志写入失败告警、迁移同名冲突报告。

import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { quarantineArtifacts, restoreArtifacts, listBatches } from '../src/quarantine.mjs'

const execFileAsync = promisify(execFile)
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const engine = path.join(root, 'bin', 'engine.mjs')

let passed = 0
const failures = []
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`) }
}
// 子进程的 HOME 也指到临时目录：引擎内部若有哪条路径漏掉 --home，os.homedir()
// 只会落在一次性目录里，绝不会碰真实用户的 agent 数据。
const childEnv = (home) => ({ ...process.env, HOME: home })
async function ej(home, args) {
  const { stdout } = await execFileAsync(process.execPath, [engine, ...args, '--home', home], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: childEnv(home),
  })
  return JSON.parse(stdout)
}
const exists = async (p) => { try { await fsp.stat(p); return true } catch { return false } }
const fails = async (home, args) => {
  try { await execFileAsync(process.execPath, [engine, ...args, '--home', home], { encoding: 'utf8', env: childEnv(home) }); return false }
  catch { return true }
}
/** 命令失败时的 stderr（成功返回空串）：断言报错原因用。 */
const errOf = async (home, args) => {
  try {
    await execFileAsync(process.execPath, [engine, ...args, '--home', home], { encoding: 'utf8', env: childEnv(home) })
    return ''
  } catch (e) { return String(e.stderr || e.message || e) }
}
const flatItems = async (home, extra = []) =>
  (await ej(home, ['inventory', '--json', '--all', ...extra])).sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts))
/** "文件会话 + opencode 库内会话"夹具：两者一起清理得到混合批次（有库备份）。 */
async function seedMixed(home, tag = 'm') {
  const past = new Date(Date.now() - 2 * 3_600_000)
  const claude = path.join(home, '.claude', 'projects', tag, `${tag}.jsonl`)
  await fsp.mkdir(path.dirname(claude), { recursive: true })
  await fsp.writeFile(claude, JSON.stringify({ type: 'user', sessionId: tag, message: { role: 'user', content: 'mixed' } }) + '\n')
  await fsp.utimes(claude, past, past)
  const db = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  await fsp.mkdir(path.dirname(db), { recursive: true })
  const sdb = new DatabaseSync(db)
  sdb.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT); CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)')
  const old = Date.now() - 40 * 86_400_000
  sdb.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run(`${tag}-db`, '库内会话', '/tmp/w', old, old, null)
  sdb.prepare('INSERT INTO message VALUES (?,?,?)').run(`m-${tag}`, `${tag}-db`, '{}')
  sdb.close()
  const flat = await flatItems(home)
  return {
    claude,
    db,
    fileItem: flat.find((i) => i.primary === claude),
    dbItem: flat.find((i) => i.kind === 'db-session' && i.dbSessionId === `${tag}-db`),
  }
}
const cleanIds = async (home, ids, name = 'sel.json') => {
  const file = path.join(home, name)
  await fsp.writeFile(file, JSON.stringify({ ids }))
  return ej(home, ['clean', '--selection', file, '--json', '--apply', '--yes', '--all'])
}

// ── A：prefs 驱动的 purge 默认值 + 批次时间边界 ──────────────────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-a-'))
  try {
    const qdir = path.join(home, '.agent-session-cleaner', 'quarantine')
    const mkBatch = async (id, hoursAgo) => {
      const dir = path.join(qdir, id)
      await fsp.mkdir(dir, { recursive: true })
      const manifest = {
        version: 1, batchId: id,
        createdAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
        mode: 'quarantine', platform: 'darwin', home, items: [],
      }
      await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    }
    await mkBatch('b-2days', 48)
    await mkBatch('b-12h', 12)
    const settingsDir = path.join(home, '.agent-session-cleaner')
    await fsp.mkdir(settingsDir, { recursive: true })
    await fsp.writeFile(path.join(settingsDir, 'settings.json'), JSON.stringify({ purgeDays: 1 }, null, 2))
    const purged = await ej(home, ['purge', '--apply', '--yes', '--json'])
    check('P1 purge 默认取 prefs.purgeDays（1 天）', purged.removed === 1, JSON.stringify(purged))
    const after = await ej(home, ['batches', '--json'])
    check('P2 超龄批次被删、新鲜批次保留', after.length === 1 && after[0].batchId === 'b-12h', JSON.stringify(after.map((b) => b.batchId)))
    check('P3 --purge-days 0.5 报错', await fails(home, ['settings', '--purge-days', '0.5', '--json']))
    check('P4 --purge-days -3 报错', await fails(home, ['settings', '--purge-days', '-3', '--json']))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── B：跨批次同 id 歧义 / 覆盖守卫 / 跨月日志批量删除 ────────────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-b-'))
  try {
    const dir = path.join(home, '.claude', 'projects', 'p')
    await fsp.mkdir(dir, { recursive: true })
    const file = path.join(dir, 'dup.jsonl')
    const payload = JSON.stringify({ type: 'user', sessionId: 'dup', message: { role: 'user', content: 'dup' } }) + '\n'
    await fsp.writeFile(file, payload)
    const inv = await ej(home, ['inventory', '--json', '--all', '--force'])
    const id = inv.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts)).find((i) => i.sessionId === 'dup').id
    await fsp.writeFile(path.join(home, 'sel.json'), JSON.stringify({ ids: [id] }))
    const cleanArgs = ['clean', '--selection', path.join(home, 'sel.json'), '--json', '--apply', '--yes', '--all', '--force']
    await ej(home, cleanArgs)
    const b1 = (await ej(home, ['batches', '--json']))[0].batchId
    // 批次1 未恢复时同名会话再次出现 → 再清一次 → 两个批次各持一份 live 副本
    await fsp.writeFile(file, payload)
    await ej(home, cleanArgs)
    const b2 = (await ej(home, ['batches', '--json'])).find((x) => x.batchId !== b1).batchId
    let ambiguous = false
    try { await ej(home, ['restore', id, '--json']) } catch (e) { ambiguous = String(e).includes('不唯一') }
    check('B1 双 live 副本同 id 恢复必须报歧义', ambiguous)
    const byBatch = await ej(home, ['restore', '--batch', b2, '--json'])
    check('B2 --batch 形式不受歧义影响', byBatch.restored === 1)
    let guardBlocked = false
    try { await ej(home, ['restore', '--batch', b1, '--json']) } catch (e) { guardBlocked = String(e).includes('拒绝覆盖') }
    check('B3 原路径已存在时拒绝覆盖', guardBlocked)
    await fsp.rm(file, { force: true })
    const back = await ej(home, ['restore', '--batch', b1, '--json'])
    check('B4 原路径清空后可恢复另一副本', back.restored === 1)
    // 混合场景：旧副本均已恢复、新批次 live，单 id 应直接命中 live 副本（不误报歧义）
    await ej(home, cleanArgs)
    let mixed = -1
    try { mixed = (await ej(home, ['restore', id, '--json'])).restored } catch { mixed = -1 }
    check('B5 已恢复副本不再计入歧义，直接恢复 live 副本', mixed === 1, `restored=${mixed}`)

    // 跨月日志批量删除
    const logDir = path.join(home, '.agent-session-cleaner', 'logs')
    await fsp.mkdir(logDir, { recursive: true })
    const mk = (time, action) => JSON.stringify({ time, action }) + '\n'
    await fsp.writeFile(path.join(logDir, 'activity-2026-11.jsonl'),
      mk('2026-11-01T00:00:00Z', 'clean') + mk('2026-11-02T00:00:00Z', 'restore'))
    await fsp.writeFile(path.join(logDir, 'activity-2026-12.jsonl'),
      mk('2026-12-01T00:00:00Z', 'purge'))
    const log = await ej(home, ['log', '--limit', '10', '--json'])
    const eNov = log.entries.find((e) => e.time.startsWith('2026-11-01'))
    const eDec = log.entries.find((e) => e.time.startsWith('2026-12-01'))
    const del = await ej(home, ['log-delete', '--ids', `${eNov.id},${eDec.id}`, '--json'])
    check('L1 跨月双条一次删除', del.removed === 2, JSON.stringify(del))
    const afterDel = await ej(home, ['log', '--limit', '10', '--json'])
    check('L2 删除后仅剩中间一条', afterDel.entries.length === 1 && afterDel.entries[0].time.startsWith('2026-11-02'),
      JSON.stringify(afterDel.entries.map((e) => e.time)))

    // 日志删除是读-改-写：删除期间另一个清理进程往同一个月度日志追加记录时，
    // 追加的行不能被旧快照覆盖掉。
    {
      const raceFile = path.join(logDir, 'activity-2026-10.jsonl')
      const targetLine = JSON.stringify({ time: '2026-10-01T00:00:00Z', action: 'clean' }) + '\n'
      const appendLine = JSON.stringify({ time: '2026-10-02T00:00:00Z', action: 'purge' }) + '\n'
      await fsp.writeFile(raceFile, targetLine)
      const raceLog = await ej(home, ['log', '--limit', '10', '--json'])
      const raceId = raceLog.entries.find((e) => e.time.startsWith('2026-10-01')).id
      const hook = path.join(home, 'append-hook.mjs')
      await fsp.writeFile(hook, [
        "import { promises as fsp } from 'node:fs'",
        `const target = ${JSON.stringify(raceFile)}`,
        `const extra = ${JSON.stringify(appendLine)}`,
        'const real = fsp.readFile.bind(fsp)',
        'let done = false',
        'fsp.readFile = async function (file, ...args) {',
        '  const text = await real(file, ...args)',
        '  if (!done && String(file) === target) {',
        '    done = true',
        '    await fsp.appendFile(target, extra)',
        '  }',
        '  return text',
        '}',
      ].join('\n') + '\n')
      const env = { ...childEnv(home), NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` }
      const { stdout } = await execFileAsync(process.execPath,
        [engine, 'log-delete', '--ids', raceId, '--json', '--home', home],
        { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env })
      const delRace = JSON.parse(stdout)
      const lines = (await fsp.readFile(raceFile, 'utf8')).split('\n').filter((l) => l.trim())
      check('L3 日志删除期间并发追加的记录不丢失',
        delRace.removed === 1 && lines.length === 1 && lines[0] === appendLine.trim(),
        JSON.stringify({ removed: delRace.removed, lines }))
    }
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── C：--home 指向文件时的优雅降级 ────────────────────────────────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-c-'))
  try {
    const fileHome = path.join(home, 'not-a-dir')
    await fsp.writeFile(fileHome, 'x')
    let graceful = true
    try {
      const inv = await ej(fileHome, ['inventory', '--json', '--all', '--force'])
      graceful = Array.isArray(inv.sources) && inv.sources.length === 0
    } catch { graceful = false }
    check('C1 inventory 对文件 home 优雅降级为空', graceful)
    let docOk = false
    try {
      const doc = await ej(fileHome, ['doctor', '--json'])
      docOk = doc.sqliteAvailable === true && Array.isArray(doc.errors)
    } catch { docOk = false }
    check('C2 doctor 对文件 home 不崩溃', docOk)
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── D：Codex 根目录索引 / 索引清空 / 恢复日志批次 / 目录迁移失败不留半迁移 ──────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-d-'))
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    const codexDir = path.join(home, '.codex', 'sessions', '2026', '12', '01')
    await fsp.mkdir(codexDir, { recursive: true })
    const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const rollout = path.join(codexDir, `rollout-2026-12-01T00-00-00-${uuid}.jsonl`)
    await fsp.writeFile(rollout, [
      JSON.stringify({ type: 'session_meta', payload: { id: uuid, cwd: '/tmp/w' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'text', text: 'D1' }] } }),
    ].join('\n') + '\n')
    // 真实 Codex 把索引放在 CODEX_HOME 根目录；sessions/ 下没有索引文件。
    const indexFile = path.join(home, '.codex', 'session_index.jsonl')
    await fsp.writeFile(indexFile, JSON.stringify({ id: uuid, thread_name: '唯一条目' }) + '\n')
    await fsp.utimes(rollout, past, past)
    const inv = await ej(home, ['inventory', '--json', '--all', '--include-indexed'])
    const item = inv.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts)).find((i) => i.primary === rollout)
    check('D1 Codex 标题取自 CODEX_HOME 根目录索引', item?.title === '唯一条目', item?.title)
    await fsp.writeFile(path.join(home, 'sel.json'), JSON.stringify({ ids: [item.id] }))
    await ej(home, ['clean', '--selection', path.join(home, 'sel.json'), '--json', '--apply', '--yes', '--all', '--include-indexed'])
    check('D2 索引条目全部清掉后是空文件（不是单个换行）', (await fsp.stat(indexFile)).size === 0)
    const restored = await ej(home, ['restore', '--last', '--json'])
    const log = await ej(home, ['log', '--limit', '5', '--json'])
    const restoreEntry = log.entries.find((e) => e.action === 'restore')
    check('D3 恢复日志记录真实批次 id', Boolean(restored.batch) && restoreEntry?.batch === restored.batch,
      JSON.stringify(restoreEntry))
    check('D3b 恢复后批次条目标记为已恢复',
      (await ej(home, ['batches', '--json']))[0]?.items?.every((i) => i.restoredAt) === true)

    // 目录迁移：第一个目标就是个普通文件。全部目标目录先建好再搬——此前按顺序
    // 逐个迁移，日志目录搬走后才在隔离区目录上失败，prefs 仍指向旧位置。
    const blocker = path.join(home, 'blocker')
    await fsp.writeFile(blocker, 'x')
    const before = await ej(home, ['settings', '--json'])
    let rejected = ''
    try {
      await ej(home, ['settings', '--log-dir', path.join(home, 'logs2'), '--quarantine-dir', blocker, '--json'])
    } catch (e) { rejected = String(e.stderr || e) }
    check('D4 目标目录无法创建时整个迁移被拒绝', rejected.includes('未做任何改动'), rejected.slice(0, 160))
    const after = await ej(home, ['settings', '--json'])
    check('D5 被拒绝的迁移不改变任何目录设置',
      after.quarantineDir === before.quarantineDir && after.journalDir === before.journalDir, JSON.stringify(after))
    check('D6 被拒绝的迁移不搬动任何数据', await exists(path.join(home, '.agent-session-cleaner', 'quarantine')))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── E：恢复与库内删除的关联——旧格式日志（无 dbDeletions）/ 完全没有日志 ─────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-e-'))
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    const claude = path.join(home, '.claude', 'projects', 'p', 'abc.jsonl')
    await fsp.mkdir(path.dirname(claude), { recursive: true })
    await fsp.writeFile(claude, JSON.stringify({ type: 'user', sessionId: 'abc', message: { role: 'user', content: 'E' } }) + '\n')
    await fsp.utimes(claude, past, past)
    const db = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
    await fsp.mkdir(path.dirname(db), { recursive: true })
    const odb = new DatabaseSync(db)
    odb.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT); CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)')
    const old = Date.now() - 40 * 86_400_000
    odb.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('lg-a', '旧日志会话', '/tmp/w', old, old, null)
    odb.prepare('INSERT INTO message VALUES (?,?,?)').run('m-lg', 'lg-a', '{}')
    odb.close()
    const inv = await ej(home, ['inventory', '--json', '--all'])
    const flat = inv.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts))
    const fileItem = flat.find((i) => i.primary === claude)
    const dbItem = flat.find((i) => i.kind === 'db-session' && i.dbSessionId === 'lg-a')
    await fsp.writeFile(path.join(home, 'sel.json'), JSON.stringify({ ids: [fileItem.id, dbItem.id] }))
    await ej(home, ['clean', '--selection', path.join(home, 'sel.json'), '--json', '--apply', '--yes', '--all'])
    const batchId = (await ej(home, ['batches', '--json']))[0].batchId
    // 把日志改写成旧格式（本版之前的 clean 记录没有 dbDeletions 字段）
    const logDir = path.join(home, '.agent-session-cleaner', 'logs')
    for (const name of await fsp.readdir(logDir)) {
      const file = path.join(logDir, name)
      const lines = (await fsp.readFile(file, 'utf8')).split('\n').filter((l) => l.trim())
      const rewritten = lines.map((line) => {
        const rec = JSON.parse(line)
        if (rec.action === 'clean') delete rec.dbDeletions
        return JSON.stringify(rec)
      })
      await fsp.writeFile(file, rewritten.join('\n') + '\n')
    }
    const legacy = await ej(home, ['restore', '--batch', batchId, '--json'])
    check('E1 旧格式日志：恢复批次仍能连带补回库内会话', legacy.restored === 1 && legacy.dbRestored === 1, JSON.stringify(legacy))
    check('E2 补回的库内会话确实回到主库', await exists(db))
    const odb2 = new DatabaseSync(db)
    const back = odb2.prepare('SELECT COUNT(*) AS n FROM message WHERE session_id = ?').get('lg-a').n
    odb2.close()
    check('E3 库内会话的消息行一并补回', back === 1, String(back))

    // 完全没有活动日志：清理 → 删掉日志 → 「恢复最近清理」退回"最新批次 + 最新库备份"
    await ej(home, ['settings', '--activity-log', 'off', '--json'])
    await ej(home, ['clean', '--selection', path.join(home, 'sel.json'), '--json', '--apply', '--yes', '--all'])
    const noLog = await ej(home, ['restore', '--last', '--json'])
    check('E4 没有日志时「恢复最近清理」仍恢复文件与库内会话', noLog.restored === 1 && noLog.dbRestored === 1, JSON.stringify(noLog))
    check('E4b 没有日志时「恢复最近清理」保留"恢复了全部缺失会话"的范围提示',
      /所有缺失的会话/.test(noLog.note ?? ''), JSON.stringify(noLog))
    check('E5 两次恢复后主库不出现重复会话', await exists(db))
    const odb3 = new DatabaseSync(db)
    const n = odb3.prepare('SELECT COUNT(*) AS n FROM session WHERE id = ?').get('lg-a').n
    odb3.close()
    check('E6 库内会话只有一行', n === 1, String(n))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── F：批量隔离中途失败的回滚——搬不回去的副本必须留在隔离区（直接驱动模块）────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-f-'))
  const root = path.join(home, '.claude', 'projects', 'p')
  await fsp.mkdir(root, { recursive: true })
  const fileA = path.join(root, 'a.jsonl')
  await fsp.writeFile(fileA, 'A')
  const fileBad = path.join(root, 'gone.jsonl')
  const describe = (primary, id) => ({
    kind: 'session', role: 'main', paths: [primary], primary, root, isDir: false,
    source: 'claude', sourceLabel: 'Claude Code', sizeBytes: 1, id,
  })
  const artifactA = describe(fileA, 'artifact-a')
  const artifactBad = describe(fileBad, 'artifact-bad')   // 路径不存在：第二个工件校验失败
  try {
    // (1) 回滚全部成功：批次目录整个移除，文件回原位
    let message = ''
    try { await quarantineArtifacts([artifactA, artifactBad], { home, platform: 'darwin' }) } catch (e) { message = String(e.message) }
    check('F1 中途失败会报错', message.includes('路径不存在'), message.slice(0, 120))
    check('F2 已搬走的文件回到原位', await exists(fileA))
    const quarantineRootDir = path.join(home, '.agent-session-cleaner', 'quarantine')
    check('F3 回滚成功后不残留批次目录',
      (await listBatches({ home, platform: 'darwin' })).length === 0
      && (await fsp.readdir(quarantineRootDir).catch(() => [])).length === 0)

    // (2) 回滚时原路径搬不回去（模拟 EACCES）：隔离副本是唯一一份。此前回滚后
    //     无条件删除整个批次目录，会把这份唯一副本一起删掉。
    const realRename = fsp.rename
    fsp.rename = async (from, to) => {
      if (to === fileA) throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' })
      return realRename(from, to)
    }
    let message2 = ''
    try {
      await quarantineArtifacts([artifactA, artifactBad], { home, platform: 'darwin' })
    } catch (e) {
      message2 = String(e.message)
    } finally {
      fsp.rename = realRename
    }
    check('F4 模拟的回滚失败确实发生了（原路径仍为空）', !(await exists(fileA)))
    const batches = await listBatches({ home, platform: 'darwin' })
    check('F5 搬不回去的副本留在隔离区并出现在批次里',
      batches.length === 1 && batches[0].items.length === 1 && batches[0].items[0].primary === fileA,
      JSON.stringify(batches.map((b) => b.items.map((i) => i.primary))))
    check('F6 错误信息说明副本仍在隔离区、可恢复',
      message2.includes('未能搬回原位') && message2.includes('隔离区'), message2.split('\n').pop().slice(0, 160))
    const restored = await restoreArtifacts({ home, platform: 'darwin', batchId: batches[0]?.batchId })
    check('F7 保留下来的副本可以恢复回原位', restored.filter((r) => r.restored).length === 1 && await exists(fileA))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── G：目录迁移后的恢复 / 无日志的按批恢复 / 无批次的「恢复最近清理」 ─────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-g-'))
  try {
    const { claude, db, fileItem, dbItem } = await seedMixed(home, 'g')
    await cleanIds(home, [fileItem.id, dbItem.id])
    const batch1 = (await ej(home, ['batches', '--json']))[0].batchId

    // 三个数据目录一起搬家。日志里记的仍是清理当时的绝对路径（备份、批次目录）。
    const q2 = path.join(home, 'data-q')
    const b2 = path.join(home, 'data-b')
    const l2 = path.join(home, 'data-l')
    await ej(home, ['settings', '--quarantine-dir', q2, '--backup-dir', b2, '--log-dir', l2, '--json'])
    const prefs = await ej(home, ['settings', '--json'])
    check('G1 迁移后设置指向新目录',
      prefs.quarantineDir === q2 && prefs.backupDir === b2 && prefs.journalDir === l2, JSON.stringify(prefs))
    check('G2 隔离批次随目录迁移', (await ej(home, ['batches', '--json'])).some((b) => b.batchId === batch1))
    // 此前：恢复按日志里的旧路径找库备份 → 找不到 → 库内会话补不回来。
    const restored = await ej(home, ['restore', '--last', '--json'])
    check('G3 备份目录迁移后「恢复最近清理」仍补回库内会话',
      restored.restored === 1 && restored.dbRestored === 1, JSON.stringify(restored))
    check('G3b 迁移后恢复不留下"找不到备份"之类的提示', !restored.note, restored.note ?? '')

    // 日志记录被删掉后的按批恢复：库内部分无从得知，必须明说，而不是悄悄跳过。
    await cleanIds(home, [fileItem.id, dbItem.id], 'sel2.json')
    const batch2 = (await ej(home, ['batches', '--json'])).find((b) => b.batchId !== batch1).batchId
    const latest = (await ej(home, ['log', '--limit', '5', '--json'])).entries[0]
    await ej(home, ['log-delete', '--ids', latest.id, '--json'])
    const noLog = await ej(home, ['restore', '--batch', batch2, '--json'])
    check('G4 日志缺失的按批恢复：文件照常恢复、库内部分给出提示',
      noLog.restored === 1 && noLog.dbRestored === 0 && /找不到这次清理的运行日志/.test(noLog.note ?? ''),
      JSON.stringify(noLog))
    const byBackup = await ej(home, ['restore-db', '--last', '--json'])
    check('G5 提示所指的「恢复此备份」确实能补回库内会话', byBackup.restored === 1, JSON.stringify(byBackup))

    // 一个隔离批次都没有、也没有日志的「恢复最近清理」（最近只删过库内会话）。
    // 此前：文件部分直接抛"没有可恢复的隔离批次"，有备份的库内会话恢复不了。
    await ej(home, ['settings', '--activity-log', 'off', '--json'])
    await ej(home, ['purge', '--all', '--apply', '--yes', '--json'])
    check('G6 前置：隔离批次已全部清空', (await ej(home, ['batches', '--json'])).length === 0)
    await cleanIds(home, [dbItem.id], 'sel3.json')
    const dbOnly = await ej(home, ['restore', '--last', '--json'])
    check('G7 没有隔离批次时「恢复最近清理」仍恢复库内会话', dbOnly.dbRestored === 1, JSON.stringify(dbOnly))
    check('G8 没有指定目标的 restore 被拒绝',
      /需要指定恢复目标/.test(await errOf(home, ['restore', '--json'])))
    check('G9 清空不存在的批次报错，而不是回报成功',
      /找不到批次/.test(await errOf(home, ['purge', '--batch', 'no-such-batch', '--apply', '--yes', '--json'])))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── H：幽灵条目（隔离副本被外部删掉）——逐条恢复、字节口径 ──────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-h-'))
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    const dir = path.join(home, '.claude', 'projects', 'h')
    await fsp.mkdir(dir, { recursive: true })
    // 文件名主干必须等于首行的 sessionId，否则不会被识别成主会话。
    const fileA = path.join(dir, 'ha.jsonl')
    const fileB = path.join(dir, 'hb.jsonl')
    for (const [file, id] of [[fileA, 'ha'], [fileB, 'hb']]) {
      await fsp.writeFile(file, JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: id } }) + '\n')
      await fsp.utimes(file, past, past)
    }
    const flat = await flatItems(home)
    await cleanIds(home, flat.filter((i) => i.primary === fileA || i.primary === fileB).map((i) => i.id))
    const batch = (await ej(home, ['batches', '--json']))[0]
    const copyB = batch.items.find((i) => i.primary === fileB).paths[0].to
    await fsp.rm(copyB)      // 用户在访达里手动删掉了这一份隔离副本

    // 此前：循环在第一个失败处中断，同批次其余会话也恢复不了。
    const partial = await ej(home, ['restore', '--last', '--json'])
    check('H1 幽灵条目不影响同批次其余会话恢复', partial.restored === 1 && await exists(fileA), JSON.stringify(partial))
    check('H2 失败明细带原路径与原因',
      partial.failed?.length === 1 && partial.failed[0].primary === fileB && /隔离区文件缺失/.test(partial.failed[0].error),
      JSON.stringify(partial.failed))
    check('H3 note 说明有未能恢复的项', /未能恢复/.test(partial.note ?? ''), partial.note ?? '')

    // 只剩幽灵条目：一项都没恢复成，必须按失败报出，不能回报"恢复 0 项"的成功。
    check('H4 一项都没恢复成时整体报错', /隔离区文件缺失/.test(await errOf(home, ['restore', '--last', '--json'])))

    // 此前：幽灵条目永远删不掉；释放字节数把它和已恢复的条目也算进去。
    const preview = await ej(home, ['purge', '--batch', batch.batchId, '--json'])
    check('H5 预览不把幽灵 / 已恢复条目算成可释放空间',
      preview.dryRun === true && preview.bytes === 0 && preview.removedItems === 0, JSON.stringify(preview))
    const done = await ej(home, ['purge', '--batch', batch.batchId, '--apply', '--yes', '--json'])
    check('H6 含幽灵条目的批次可以清空', done.removed === 1 && (await ej(home, ['batches', '--json'])).length === 0,
      JSON.stringify(done))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── I：隔离区目录与备份目录互斥 ────────────────────────────────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-i-'))
  try {
    const before = await ej(home, ['settings', '--json'])
    check('I1 备份目录不能与隔离区目录相同',
      /不能相同或互相嵌套/.test(await errOf(home, ['settings', '--backup-dir', before.quarantineDir, '--json'])))
    check('I2 备份目录不能嵌在隔离区目录里',
      /不能相同或互相嵌套/.test(await errOf(home, ['settings', '--backup-dir', path.join(before.quarantineDir, 'nested'), '--json'])))
    check('I3 隔离区目录不能嵌在备份目录里',
      /不能相同或互相嵌套/.test(await errOf(home, ['settings', '--quarantine-dir', path.join(before.backupDir, 'inner'), '--json'])))
    const after = await ej(home, ['settings', '--json'])
    check('I4 被拒绝的设置不改动任何目录',
      after.quarantineDir === before.quarantineDir && after.backupDir === before.backupDir, JSON.stringify(after))
    // 此前两者可以设成同一个目录：按保留策略裁剪备份时会把隔离批次一并删掉。
    await ej(home, ['settings', '--backup-dir', path.join(home, 'backups-own'), '--json'])
    check('I5 各自独立的目录被接受',
      (await ej(home, ['settings', '--json'])).backupDir === path.join(home, 'backups-own'))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── J：手改过 / 早期版本的隔离清单——归一后仍可列出与恢复 ───────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-j-'))
  try {
    const qdir = path.join(home, '.agent-session-cleaner', 'quarantine')
    const dirName = 'hand-made-batch'
    const copy = path.join(qdir, dirName, 'copy.jsonl')
    await fsp.mkdir(path.dirname(copy), { recursive: true })
    await fsp.writeFile(copy, '{}\n')
    const target = path.join(home, '.claude', 'projects', 'j', 'back.jsonl')
    // 缺 batchId / mode，条目缺 id / kind / sizeBytes，还混进一个没有原路径的坏条目。
    await fsp.writeFile(path.join(qdir, dirName, 'manifest.json'), JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      items: [
        { source: 'claude', primary: target, paths: [{ from: target, to: copy }] },
        { source: 'codex', primary: '/gone/already.jsonl', restoredAt: new Date().toISOString(), paths: [] },
        { source: 'codex' },
      ],
    }))
    // 此前：整份批次列表按固定形状解码，一份这样的清单让整个隔离区窗口解码失败。
    const batches = await ej(home, ['batches', '--json'])
    const batch = batches.find((b) => b.batchId === dirName)
    check('J1 归一后的批次用目录名作 batchId、模式默认为隔离区',
      Boolean(batch) && batch.mode === 'quarantine', JSON.stringify(batches.map((b) => b.batchId)))
    check('J2 缺字段的条目取安全默认值、坏条目被丢弃',
      batch?.items.length === 2 && batch.items[0].id && batch.items[0].kind === 'session' && batch.items[0].sizeBytes === 0
        && batch.items.every((i) => i.source && Array.isArray(i.paths)),
      JSON.stringify(batch?.items))
    const restored = await ej(home, ['restore', '--batch', dirName, '--json'])
    check('J3 归一后的批次可以恢复', restored.restored === 1 && await exists(target), JSON.stringify(restored))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── K：运行日志写不进去时必须在 stderr 警告 ─────────────────────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-k-'))
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    const file = path.join(home, '.claude', 'projects', 'k', 'k.jsonl')
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, JSON.stringify({ type: 'user', sessionId: 'k', message: { role: 'user', content: 'k' } }) + '\n')
    await fsp.utimes(file, past, past)
    const logDir = path.join(home, '.agent-session-cleaner', 'logs')
    await fsp.mkdir(logDir, { recursive: true })
    await fsp.chmod(logDir, 0o500)
    const item = (await flatItems(home)).find((i) => i.primary === file)
    await fsp.writeFile(path.join(home, 'sel.json'), JSON.stringify({ ids: [item.id] }))
    let stderr = ''
    try {
      ({ stderr } = await execFileAsync(process.execPath,
        [engine, 'clean', '--selection', path.join(home, 'sel.json'), '--json', '--apply', '--yes', '--all', '--home', home],
        { encoding: 'utf8', env: childEnv(home) }))
    } catch (e) { stderr = String(e.stderr || e) }
    // 「恢复最近清理」靠日志把文件批次与库内删除关联起来：写不进去用户必须知道。
    check('K1 日志写不进去时发 ⚠ 警告', stderr.includes('运行日志写入失败'), stderr.slice(0, 160))
    check('K2 日志失败不影响清理本身完成', (await ej(home, ['batches', '--json'])).length === 1)
    await fsp.chmod(logDir, 0o755)
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── L：目录迁移遇到同名项——不覆盖、如实报告 ─────────────────────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-l-'))
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    const file = path.join(home, '.claude', 'projects', 'l', 'l.jsonl')
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, JSON.stringify({ type: 'user', sessionId: 'l', message: { role: 'user', content: 'l' } }) + '\n')
    await fsp.utimes(file, past, past)
    const item = (await flatItems(home)).find((i) => i.primary === file)
    await cleanIds(home, [item.id])
    const batchId = (await ej(home, ['batches', '--json']))[0].batchId
    const oldManifest = path.join(home, '.agent-session-cleaner', 'quarantine', batchId, 'manifest.json')
    // 新目录里已经有一个同名批次目录（比如上次迁移到一半留下的）。
    const newQ = path.join(home, 'q-new')
    await fsp.mkdir(path.join(newQ, batchId), { recursive: true })
    const sentinel = path.join(newQ, batchId, 'mine.txt')
    await fsp.writeFile(sentinel, 'not ours')
    let stderr = ''
    try {
      ({ stderr } = await execFileAsync(process.execPath,
        [engine, 'settings', '--quarantine-dir', newQ, '--json', '--home', home], { encoding: 'utf8', env: childEnv(home) }))
    } catch (e) { stderr = String(e.stderr || e) }
    check('L1 同名冲突在 stderr 上如实报告', stderr.includes('未覆盖'), stderr.slice(0, 200))
    check('L2 目标目录里的同名项没有被覆盖', (await fsp.readFile(sentinel, 'utf8')) === 'not ours')
    check('L3 冲突的批次仍留在旧目录、内容完好', await exists(oldManifest))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── M：应用自己的数据目录不可写——扫描缓存写不进去不能拖垮扫描 / 预览 ────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-m-'))
  const appDir = path.join(home, '.agent-session-cleaner')
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    const file = path.join(home, '.claude', 'projects', 'm', 'm.jsonl')
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, JSON.stringify({ type: 'user', sessionId: 'm', message: { role: 'user', content: 'm' } }) + '\n')
    await fsp.utimes(file, past, past)
    await fsp.mkdir(appDir, { recursive: true })
    await fsp.chmod(appDir, 0o500)
    // 此前：扫描缓存（纯展示用的优化）写盘一抛，inventory 整体失败，界面只剩
    // 一条 "EACCES … scan-cache.json.tmp-…"。
    let stderr = ''
    let item = null
    try {
      const run = await execFileAsync(process.execPath, [engine, 'inventory', '--json', '--all', '--home', home],
        { encoding: 'utf8', env: childEnv(home) })
      stderr = run.stderr
      item = (await flatItems(home)).find((i) => i.primary === file)
    } catch (e) { stderr = String(e.stderr || e) }
    check('M1 数据目录不可写时扫描照常完成并列出会话', Boolean(item), stderr.slice(0, 160))
    check('M2 缓存写不进去只在 stderr 留一条 ⚠ 说明', stderr.includes('扫描缓存未能写入'), stderr.slice(0, 160))
    const preview = await ej(home, ['preview', '--id', item.id, '--json'])
    check('M3 预览不受影响', Array.isArray(preview.messages) && preview.messages.length === 1, JSON.stringify(preview))
    // 清理需要往隔离区写：必须带着清楚的原因失败，且不动任何文件。
    const cleanError = await errOf(home, ['clean', '--selection', await (async () => {
      const f = path.join(home, 'sel.json')
      await fsp.writeFile(f, JSON.stringify({ ids: [item.id] }))
      return f
    })(), '--json', '--apply', '--yes', '--all'])
    check('M4 清理带原因失败', /EACCES|permission denied/.test(cleanError) && /quarantine/.test(cleanError), cleanError.slice(0, 200))
    check('M5 失败的清理不动任何文件', await exists(file))
  } finally {
    await fsp.chmod(appDir, 0o755).catch(() => {})
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── N：clean 失败回滚——搬不回去的副本必须留下，全部搬回才移除批次 ───────────
// 注入 rename 失败用 NODE_OPTIONS=--import <shim>：shim 放在临时 home 里，
// 只对 ASC_FAIL_RENAME_TO 指定的目标路径抛 EACCES（模拟原路径被占用 / 权限不足）。
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-n-'))
  try {
    const shim = path.join(home, 'shim-rename.mjs')
    await fsp.writeFile(shim, [
      "import fs from 'node:fs'",
      "const target = process.env.ASC_FAIL_RENAME_TO",
      "if (target) {",
      "  const real = fs.promises.rename",
      "  fs.promises.rename = async (from, to, ...rest) => {",
      "    if (to === target) throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' })",
      "    return real.call(fs.promises, from, to, ...rest)",
      "  }",
      "  const realLink = fs.promises.link",
      "  fs.promises.link = async (from, to, ...rest) => {",
      "    if (to === target) throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' })",
      "    return realLink.call(fs.promises, from, to, ...rest)",
      "  }",
      "  const realCopy = fs.promises.copyFile",
      "  fs.promises.copyFile = async (from, to, ...rest) => {",
      "    if (to === target) throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' })",
      "    return realCopy.call(fs.promises, from, to, ...rest)",
      "  }",
      "}",
    ].join('\n'))
    const past = new Date(Date.now() - 2 * 3_600_000)
    const dir = path.join(home, '.claude', 'projects', 'n')
    await fsp.mkdir(dir, { recursive: true })
    const files = []
    for (const id of ['n1', 'n2']) {
      const f = path.join(dir, `${id}.jsonl`)
      await fsp.writeFile(f, JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: id } }) + '\n')
      await fsp.utimes(f, past, past)
      files.push(f)
    }
    // 库内删除必然失败（触发器），逼出 clean 的失败回滚路径。
    const db = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
    await fsp.mkdir(path.dirname(db), { recursive: true })
    const sdb = new DatabaseSync(db)
    sdb.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      CREATE TRIGGER boom BEFORE DELETE ON message BEGIN SELECT RAISE(ABORT,'boom'); END;`)
    const old = Date.now() - 40 * 86_400_000
    sdb.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('n-db', '库内会话', '/tmp/w', old, old, null)
    sdb.prepare('INSERT INTO message VALUES (?,?,?)').run('m-n', 'n-db', '{}')
    sdb.close()
    const flat = await flatItems(home)
    const sel = path.join(home, 'sel.json')
    await fsp.writeFile(sel, JSON.stringify({
      ids: [
        ...flat.filter((i) => i.primary === files[0] || i.primary === files[1]).map((i) => i.id),
        flat.find((i) => i.kind === 'db-session' && i.dbSessionId === 'n-db').id,
      ],
    }))
    const cleanArgs = ['clean', '--selection', sel, '--json', '--apply', '--yes', '--all']
    const runClean = async (extraEnv = {}) => {
      try {
        await execFileAsync(process.execPath, [engine, ...cleanArgs, '--home', home],
          { encoding: 'utf8', env: { ...childEnv(home), ...extraEnv } })
        return ''
      } catch (e) { return String(e.stderr || e.message || e) }
    }
    const qroot = path.join(home, '.agent-session-cleaner', 'quarantine')

    // (1) 注入"n1 搬不回原位"：批次目录与清单必须留下，n1 的副本可以恢复。
    const stderr1 = await runClean({
      NODE_OPTIONS: `--import ${shim}`,
      ASC_FAIL_RENAME_TO: files[0],
    })
    check('N1 搬不回去的副本不随批次目录被删（文件仍在隔离区）',
      !(await exists(files[0])) && (await fsp.readdir(qroot).catch(() => [])).length === 1,
      JSON.stringify(await fsp.readdir(qroot).catch(() => [])))
    const keptBatches = await ej(home, ['batches', '--json'])
    const keptItem = keptBatches[0]?.items.find((i) => i.primary === files[0])
    const keptCopy = keptItem?.paths?.find((p) => p.to)?.to
    check('N2 保留的副本出现在隔离区批次里', Boolean(keptCopy) && await exists(keptCopy),
      JSON.stringify(keptBatches.map((b) => b.items.map((i) => i.primary))))
    check('N3 失败说明不再宣称"已完全撤销"、并指出副本仍在隔离区',
      !stderr1.includes('本次清理已完全撤销') && stderr1.includes('未能搬回原位') && stderr1.includes('隔离区'),
      stderr1.split('\n').slice(-1)[0].slice(0, 200))
    // 修复前批次已被删掉（keptBatches 为空）：这里必须如实报失败，而不是让整个
    // 探针因为 undefined 崩掉——否则后面的用例全都没跑。
    let back = { restored: 0 }
    if (keptBatches[0]?.batchId) back = await ej(home, ['restore', '--batch', keptBatches[0].batchId, '--json'])
    check('N4 保留的副本可以恢复回原位', back.restored === 1 && await exists(files[0]), JSON.stringify(back))

    // (2) 对照：不注入故障，文件全部搬回、批次目录整个移除。
    await fsp.rm(path.join(home, '.agent-session-cleaner'), { recursive: true, force: true })
    const stderr2 = await runClean()
    check('N5 全部搬回原位时批次目录被移除、失败说明是"已完全撤销"',
      stderr2.includes('本次清理已完全撤销')
      && (await fsp.readdir(qroot).catch(() => [])).length === 0
      && await exists(files[0]) && await exists(files[1]),
      JSON.stringify(await fsp.readdir(qroot).catch(() => [])))

    // (3) 补偿不完整（有副本搬不回）时备份必须保留：它是用户仅有的恢复路径。
    //     此前这里和"完全撤销"走同一条路径，备份被当成垃圾清掉。
    await fsp.rm(path.join(home, '.agent-session-cleaner'), { recursive: true, force: true })
    // 修复前 N1–N4 可能已经把文件弄丢：按原样写回，保证这一段的前置条件成立
    // （这一段要验证的是备份去留，不是文件去留）。
    for (const [i, f] of files.entries()) {
      if (await exists(f)) continue
      const id = `n${i + 1}`
      await fsp.writeFile(f, JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: id } }) + '\n')
      await fsp.utimes(f, past, past)
    }
    const stderr3 = await runClean({ NODE_OPTIONS: `--import ${shim}`, ASC_FAIL_RENAME_TO: files[0] })
    const keptBackups = (await ej(home, ['backups', '--json'])).backups
    check('N6 补偿不完整时保留备份、并如实说明有改动已生效',
      keptBackups.length === 1 && !stderr3.includes('本次清理已完全撤销')
      && stderr3.includes('未能完全撤销'),
      JSON.stringify({ backups: keptBackups.map((b) => path.basename(b.file)), tail: stderr3.split('\n')[0] }))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── O：目录迁移只搬工具自己的条目 / 备份目录不能用内部目录名 ─────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-o-'))
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    const claude = path.join(home, '.claude', 'projects', 'o', 'o.jsonl')
    await fsp.mkdir(path.dirname(claude), { recursive: true })
    await fsp.writeFile(claude, JSON.stringify({ type: 'user', sessionId: 'o', message: { role: 'user', content: 'o' } }) + '\n')
    await fsp.utimes(claude, past, past)
    const item = (await flatItems(home)).find((i) => i.primary === claude)
    await cleanIds(home, [item.id])
    const batchId = (await ej(home, ['batches', '--json']))[0].batchId

    // 日志目录里放工具自己的日志 + 用户自己的文档
    const docs = path.join(home, 'Documents')
    await fsp.mkdir(path.join(docs, 'photos'), { recursive: true })
    await fsp.writeFile(path.join(docs, 'report.docx'), 'doc')
    await fsp.writeFile(path.join(docs, 'notes.txt'), 'notes')
    await fsp.writeFile(path.join(docs, 'photos', 'a.jpg'), 'jpg')
    const logDir = path.join(home, '.agent-session-cleaner', 'logs')
    await fsp.mkdir(logDir, { recursive: true })
    await fsp.writeFile(path.join(logDir, 'activity-2026-12.jsonl'), '{"action":"clean"}\n')
    await ej(home, ['settings', '--log-dir', docs, '--json'])

    let stderr = ''
    try {
      ({ stderr } = await execFileAsync(process.execPath,
        [engine, 'settings', '--log-dir', 'default', '--json', '--home', home],
        { encoding: 'utf8', env: childEnv(home) }))
    } catch (e) { stderr = String(e.stderr || e) }
    check('O1 迁移只搬走工具自己的日志、用户文件原样留在旧目录',
      (await fsp.readdir(docs)).sort().join() === 'notes.txt,photos,report.docx'
      && await exists(path.join(docs, 'photos', 'a.jpg')),
      JSON.stringify(await fsp.readdir(docs)))
    check('O2 工具自己的日志确实迁到了新目录',
      await exists(path.join(home, '.agent-session-cleaner', 'logs', 'activity-2026-12.jsonl')))
    check('O3 留在旧目录的用户文件在 stderr 上被点名', /不是本工具的数据/.test(stderr) && /report\.docx/.test(stderr),
      stderr.slice(0, 240))

    // 备份目录迁移：只搬时间戳快照目录，用户的散文件留下
    const bdir = path.join(home, 'Backups')
    await fsp.mkdir(path.join(bdir, '2026-12-01T00-00-00-000Z-abc', 'hash'), { recursive: true })
    await fsp.writeFile(path.join(bdir, '2026-12-01T00-00-00-000Z-abc', 'hash', 'x.db'), 'snap')
    await fsp.writeFile(path.join(bdir, 'my-taxes.pdf'), 'mine')
    await ej(home, ['settings', '--backup-dir', bdir, '--json'])
    await ej(home, ['settings', '--backup-dir', 'default', '--json'])
    check('O4 备份目录迁移只搬时间戳快照目录',
      (await fsp.readdir(bdir)).join() === 'my-taxes.pdf'
      && await exists(path.join(home, '.agent-session-cleaner', 'db-backups', '2026-12-01T00-00-00-000Z-abc', 'hash', 'x.db')),
      JSON.stringify(await fsp.readdir(bdir)))

    // 隔离区目录迁移：只搬带 manifest.json 的批次目录
    // （先清空现有批次，免得真实批次随目录一起迁进来混淆断言）
    await ej(home, ['purge', '--all', '--apply', '--yes', '--json'])
    const qdir = path.join(home, 'Quarantine')
    const handBatch = 'hand-made-batch'
    await fsp.mkdir(path.join(qdir, handBatch), { recursive: true })
    await fsp.writeFile(path.join(qdir, handBatch, 'manifest.json'), JSON.stringify({
      version: 1, batchId: handBatch, createdAt: new Date().toISOString(), mode: 'quarantine', platform: 'darwin', home, items: [],
    }))
    await fsp.mkdir(path.join(qdir, 'not-a-batch'), { recursive: true })
    await fsp.writeFile(path.join(qdir, 'keep.txt'), 'mine')
    await ej(home, ['settings', '--quarantine-dir', qdir, '--json'])
    await ej(home, ['settings', '--quarantine-dir', 'default', '--json'])
    check('O5 隔离区迁移只搬带清单的批次目录',
      (await fsp.readdir(qdir)).sort().join() === 'keep.txt,not-a-batch'
      && await exists(path.join(home, '.agent-session-cleaner', 'quarantine', handBatch, 'manifest.json')),
      JSON.stringify(await fsp.readdir(qdir)))

    // 备份目录不能用工具自己的内部目录名
    check('O6 备份目录不能用 index-backups',
      /不能使用 index-backups/.test(await errOf(home, ['settings', '--backup-dir', path.join(home, 'x', 'index-backups'), '--json'])))
    check('O7 备份目录不能用 quarantine（大小写不敏感）',
      /不能使用 quarantine/.test(await errOf(home, ['settings', '--backup-dir', path.join(home, 'y', 'QUARANTINE'), '--json'])))

    // 符号链接别名：指向隔离区目录的链接必须被识别成同一个目录
    const qReal = path.join(home, '.agent-session-cleaner', 'quarantine')
    await fsp.mkdir(qReal, { recursive: true })
    const alias = path.join(home, 'alias-to-quarantine')
    await fsp.symlink(qReal, alias)
    check('O8 指向隔离区目录的符号链接被识别为重叠',
      /不能相同或互相嵌套/.test(await errOf(home, ['settings', '--backup-dir', alias, '--json'])))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── P：完全撤销的失败清理不留备份 / 按快照恢复只补该快照删掉的会话 ────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-p-'))
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    const claude = path.join(home, '.claude', 'projects', 'p', 'p.jsonl')
    await fsp.mkdir(path.dirname(claude), { recursive: true })
    await fsp.writeFile(claude, JSON.stringify({ type: 'user', sessionId: 'p', message: { role: 'user', content: 'p' } }) + '\n')
    await fsp.utimes(claude, past, past)
    const db = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
    await fsp.mkdir(path.dirname(db), { recursive: true })
    const old = Date.now() - 40 * 86_400_000
    const seed = (ids) => {
      const sdb = new DatabaseSync(db)
      sdb.exec('CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT); CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)')
      for (const id of ids) {
        sdb.prepare('INSERT OR REPLACE INTO session VALUES (?,?,?,?,?,?)').run(id, id, '/tmp/w', old, old, null)
        sdb.prepare('INSERT OR REPLACE INTO message VALUES (?,?,?)').run(`m-${id}`, id, '{}')
      }
      sdb.close()
    }
    const liveIds = async () => {
      const sdb = new DatabaseSync(db)
      const ids = sdb.prepare('SELECT id FROM session ORDER BY id').all().map((r) => r.id)
      sdb.close()
      return ids
    }
    seed(['db-a'])
    const flat = await flatItems(home)
    const fileItem = flat.find((i) => i.primary === claude)
    const itemA = flat.find((i) => i.kind === 'db-session' && i.dbSessionId === 'db-a')
    await fsp.writeFile(path.join(home, 'sel1.json'), JSON.stringify({ ids: [fileItem.id, itemA.id] }))
    const c1 = await ej(home, ['clean', '--selection', path.join(home, 'sel1.json'), '--json', '--apply', '--yes', '--all'])
    const s1 = c1.backups[0]
    // 记录写在清理收尾（备份生成之后）：留 1 秒余量给文件系统时间戳精度。
    await new Promise((r) => setTimeout(r, 1200))

    // 第二次清理：db-b，库内删除必然失败并被完全撤销
    seed(['db-b'])
    const sdb = new DatabaseSync(db)
    sdb.exec("CREATE TRIGGER boom BEFORE DELETE ON message BEGIN SELECT RAISE(ABORT,'boom'); END;")
    sdb.close()
    const itemB = (await flatItems(home)).find((i) => i.kind === 'db-session' && i.dbSessionId === 'db-b')
    await fsp.writeFile(path.join(home, 'sel2.json'), JSON.stringify({ ids: [itemB.id] }))
    const err2 = await errOf(home, ['clean', '--selection', path.join(home, 'sel2.json'), '--json', '--apply', '--yes', '--all'])
    check('P1 前置：第二次清理完全撤销', err2.includes('本次清理已完全撤销'), err2.slice(0, 160))
    const backupsNow = (await ej(home, ['backups', '--json'])).backups
    check('P2 完全撤销的清理不留下自己的备份快照', backupsNow.length === 1 && backupsNow[0].file === s1,
      JSON.stringify(backupsNow.map((b) => b.file)))
    check('P3 备份目录里没有残留的空时间戳目录',
      (await fsp.readdir(path.join(home, '.agent-session-cleaner', 'db-backups')))
        .filter((n) => /^\d{4}-\d{2}-\d{2}T/.test(n)).length === 1,
      JSON.stringify(await fsp.readdir(path.join(home, '.agent-session-cleaner', 'db-backups'))))

    // 「恢复最近清理」必须恢复第一次清理删掉的会话（不被失败清理的备份带偏）
    const restored = await ej(home, ['restore', '--last', '--json'])
    check('P4 失败的清理不影响「恢复最近清理」补回上一次的库内会话',
      restored.restored === 1 && restored.dbRestored === 1, JSON.stringify(restored))
    check('P5 恢复后库内会话确实回到主库', (await liveIds()).includes('db-a'), JSON.stringify(await liveIds()))

    // 对照组：删掉触发器后，同一流程（清理 + 恢复）也得到 dbRestored:1，
    // 证明 P4 不是"什么都没恢复"的假阳性。
    await ej(home, ['restore', '--last', '--json'])
    const clearTrigger = new DatabaseSync(db)
    clearTrigger.exec('DROP TRIGGER IF EXISTS boom')
    clearTrigger.close()
    await fsp.writeFile(path.join(home, 'sel3.json'), JSON.stringify({ ids: [fileItem.id, itemA.id] }))
    let c3 = { dbDeleted: 0 }
    try {
      c3 = await ej(home, ['clean', '--selection', path.join(home, 'sel3.json'), '--json', '--apply', '--yes', '--all'])
    } catch { c3 = { dbDeleted: 0 } }
    let r3 = { dbRestored: 0 }
    try { r3 = await ej(home, ['restore', '--last', '--json']) } catch { r3 = { dbRestored: 0 } }
    check('P6 对照：没有失败清理时清理 + 恢复同样得到 dbRestored:1',
      c3.dbDeleted === 1 && r3.dbRestored === 1, JSON.stringify({ deleted: c3.dbDeleted, restored: r3 }))

    // restore-db --file S1 只补回该快照删掉的会话（不复活更晚一次清理删掉的）
    // 修复前 P4/P5 已失败、主库状态不同：这一段整体降级为"报失败而不崩"，让后面
    // 的用例照常跑完，失败原因仍逐条记下来。
    const liveBefore = await liveIds()
    let p7ok = false
    let p8 = { ok: false, detail: '前置失败' }
    let p9 = { ok: false, detail: '前置失败' }
    try {
      const itemAnow = (await flatItems(home)).find((i) => i.kind === 'db-session' && i.dbSessionId === 'db-a')
      await fsp.writeFile(path.join(home, 'sel4.json'), JSON.stringify({ ids: [itemAnow.id] }))
      const c4 = await ej(home, ['clean', '--selection', path.join(home, 'sel4.json'), '--json', '--apply', '--yes', '--all'])
      const s4 = c4.backups[0]
      seed(['db-b'])
      const itemB2 = (await flatItems(home)).find((i) => i.kind === 'db-session' && i.dbSessionId === 'db-b')
      await fsp.writeFile(path.join(home, 'sel5.json'), JSON.stringify({ ids: [itemB2.id] }))
      await ej(home, ['clean', '--selection', path.join(home, 'sel5.json'), '--json', '--apply', '--yes', '--all'])
      p7ok = !(await liveIds()).includes('db-a') && !(await liveIds()).includes('db-b')
      const byFile = await ej(home, ['restore-db', '--file', s4, '--json'])
      const afterFile = await liveIds()
      p8 = {
        ok: byFile.restored === 1 && afterFile.includes('db-a') && !afterFile.includes('db-b'),
        detail: JSON.stringify({ restored: byFile.restored, live: afterFile, before: liveBefore }),
      }
      // 日志里没有这份快照的记录时：退回"补回全部缺失会话"，并把范围说明白
      const orphanDir = path.join(home, '.agent-session-cleaner', 'db-backups', '2026-01-01T00-00-00-000Z-orphan', 'h')
      await fsp.mkdir(orphanDir, { recursive: true })
      const orphan = path.join(orphanDir, 'opencode.db')
      await fsp.copyFile(db, orphan)
      await fsp.writeFile(orphan + '.source', db)
      const orphanRes = await ej(home, ['restore-db', '--file', orphan, '--json'])
      p9 = {
        ok: orphanRes.restored === 0
          && /所有缺失的会话/.test(orphanRes.note ?? '')
          && /所有缺失的会话/.test(orphanRes.message ?? ''),
        detail: JSON.stringify(orphanRes),
      }
    } catch (err) {
      p8 = { ok: false, detail: String(err && err.message ? err.message : err).slice(0, 200) }
    }
    check('P7 前置：两次清理后两个会话都不在主库', p7ok, JSON.stringify(await liveIds()))
    check('P8 restore-db --file 只补回该快照删掉的会话', p8.ok, p8.detail)
    check('P9 没有日志记录的快照说明"恢复了全部缺失会话"', p9.ok, p9.detail)
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── P2：Cline 索引同步失败的补偿路径同样不留本次清理的备份 ────────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-p2-'))
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    // Cline 现代布局：data/sessions/<id>/<id>.messages.json + data/db/sessions.db
    const taskDir = path.join(home, '.cline', 'data', 'sessions', 'task1')
    await fsp.mkdir(taskDir, { recursive: true })
    const taskFile = path.join(taskDir, 'task1.messages.json')
    await fsp.writeFile(taskFile, JSON.stringify([{ role: 'user', content: 'cline 任务' }]))
    await fsp.utimes(taskFile, past, past)
    await fsp.utimes(taskDir, past, past)
    const indexDb = path.join(home, '.cline', 'data', 'db', 'sessions.db')
    await fsp.mkdir(path.dirname(indexDb), { recursive: true })
    const sdb = new DatabaseSync(indexDb)
    sdb.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, task_id TEXT, session_id TEXT)')
    sdb.prepare('INSERT INTO sessions VALUES (?,?,?)').run('task1', 'task1', 'task1')
    sdb.close()
    const item = (await flatItems(home, ['--include-indexed'])).find((i) => i.primary === taskDir)
    check('P2-1 前置：Cline 会话条目被发现', Boolean(item), JSON.stringify(item?.primary))
    // 索引库删除必然失败：clean 在动库内会话之前就要回滚
    const trig = new DatabaseSync(indexDb)
    trig.exec("CREATE TRIGGER boom BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'boom'); END;")
    trig.close()
    await fsp.writeFile(path.join(home, 'sel.json'), JSON.stringify({ ids: [item.id] }))
    const err = await errOf(home, ['clean', '--selection', path.join(home, 'sel.json'), '--json',
      '--apply', '--yes', '--all', '--include-indexed'])
    check('P2-2 Cline 索引失败时清理被完全撤销', err.includes('本次清理已完全撤销'), err.slice(0, 200))
    check('P2-3 完全撤销后不残留索引快照目录',
      (await fsp.readdir(path.join(home, '.agent-session-cleaner', 'index-backups')).catch(() => [])).length === 0,
      JSON.stringify(await fsp.readdir(path.join(home, '.agent-session-cleaner', 'index-backups')).catch(() => [])))
    check('P2-4 完全撤销后不残留隔离批次', (await ej(home, ['batches', '--json'])).length === 0)
    check('P2-5 Cline 会话文件仍在原位', await exists(taskFile))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── Q：WorkBuddy 索引按文件主干同步——子代理 transcript 不删父会话行 ──────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-q-'))
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    const dir = path.join(home, '.workbuddy', 'projects', 'q')
    await fsp.mkdir(dir, { recursive: true })
    const parent = path.join(dir, 'parent1.jsonl')
    const child = path.join(dir, 'child1.jsonl')
    await fsp.writeFile(parent, JSON.stringify({ type: 'user', sessionId: 'parent1', message: { role: 'user', content: 'p' } }) + '\n')
    // 子代理 / 分叉文件：头部 sessionId 写着父会话的 id，文件名主干才是自己的。
    await fsp.writeFile(child, JSON.stringify({ type: 'user', sessionId: 'parent1', message: { role: 'user', content: 'c' } }) + '\n')
    await fsp.utimes(parent, past, past)
    await fsp.utimes(child, past, past)
    const db = path.join(home, '.workbuddy', 'workbuddy.db')
    const sdb = new DatabaseSync(db)
    sdb.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, created_at INTEGER, updated_at INTEGER)')
    sdb.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run('parent1', '/tmp/w', '父会话', past.getTime(), past.getTime())
    sdb.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run('child1', '/tmp/w', '子会话', past.getTime(), past.getTime())
    sdb.close()
    const childItem = (await flatItems(home, ['--include-subagents'])).find((i) => i.primary === child)
    await cleanIds(home, [childItem.id])
    const chk = new DatabaseSync(db)
    const left = chk.prepare('SELECT id FROM sessions ORDER BY id').all().map((r) => r.id)
    chk.close()
    check('Q1 子代理 transcript 只删自己的索引行，父会话行保留',
      left.length === 1 && left[0] === 'parent1', JSON.stringify(left))
    check('Q2 父会话文件仍在磁盘上', await exists(parent))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── R：参数校验 / 恢复降级 / 保护计数 / 预览截断口径 ─────────────────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-r-'))
  try {
    const past = new Date(Date.now() - 2 * 3_600_000)
    const claude = path.join(home, '.claude', 'projects', 'r', 'r.jsonl')
    await fsp.mkdir(path.dirname(claude), { recursive: true })
    const lines = [JSON.stringify({ type: 'user', sessionId: 'r', message: { role: 'user', content: 'r0' } })]
    for (let i = 1; i <= 12; i++) {
      lines.push(JSON.stringify({ type: 'assistant', sessionId: 'r', message: { role: 'assistant', content: `r${i}` } }))
    }
    await fsp.writeFile(claude, lines.join('\n') + '\n')
    await fsp.utimes(claude, past, past)
    const item = (await flatItems(home)).find((i) => i.primary === claude)

    // preview.truncated 只在"消息比预览多"时为真（此前按记录数比较：记录里混着
    // 摘要、快照等非消息记录，单条消息的会话也被报成"已截断"）
    const preview = await ej(home, ['preview', '--id', item.id, '--json'])
    check('R1 预览消息被截断时 truncated 为真',
      preview.messages.length === 8 && preview.recordCount > 8 && preview.truncated === true,
      JSON.stringify({ n: preview.messages.length, records: preview.recordCount, truncated: preview.truncated }))
    check('R1b 预览取首尾消息（不只取头部）',
      preview.messages[0]?.text === 'r0' && preview.messages[preview.messages.length - 1]?.text === 'r12',
      JSON.stringify(preview.messages.map((m) => m.text)))
    const short = path.join(home, '.claude', 'projects', 'r', 'short.jsonl')
    // 1 条消息 + 4 条非消息记录（摘要 / 文件历史快照）：记录数远多于消息数，
    // 但消息并没有被截断。
    await fsp.writeFile(short, [
      JSON.stringify({ type: 'summary', summary: '摘要不是消息' }),
      JSON.stringify({ type: 'user', sessionId: 'short', message: { role: 'user', content: 'only' } }),
      JSON.stringify({ type: 'file-history-snapshot', snapshot: {} }),
      JSON.stringify({ type: 'system', content: '非消息' }),
      JSON.stringify({ type: 'file-history-snapshot', snapshot: {} }),
    ].join('\n') + '\n')
    await fsp.utimes(short, past, past)
    const shortItem = (await flatItems(home)).find((i) => i.primary === short)
    const shortPreview = await ej(home, ['preview', '--id', shortItem.id, '--json'])
    check('R2 消息没被截断时 truncated 为假（非消息记录不计入）',
      shortPreview.messages.length === 1 && shortPreview.recordCount > 1 && shortPreview.truncated === false,
      JSON.stringify({ n: shortPreview.messages.length, records: shortPreview.recordCount, truncated: shortPreview.truncated }))

    // 空 --items 的 purge 必须拒绝，不能落到批次级
    await cleanIds(home, [item.id])
    const batchId = (await ej(home, ['batches', '--json']))[0].batchId
    check('R3 purge --items "" 被拒绝', /--items 没有指定任何条目/.test(
      await errOf(home, ['purge', '--items', '', '--all', '--apply', '--yes', '--json'])))
    check('R4 被拒绝的 purge 不动任何批次', (await ej(home, ['batches', '--json'])).length === 1)

    // 未知 --key=value 必须拒绝
    check('R5 未知 --foo=1 被拒绝', /未知选项/.test(await errOf(home, ['settings', '--foo=1', '--json'])))
    // 空数值不能当成 0
    check('R6 --backup-keep "" 被拒绝', /--backup-keep/.test(await errOf(home, ['settings', '--backup-keep', '', '--json'])))
    // 纯空白同理（trim 后为空）
    check('R6b --backup-keep "   " 被拒绝', /--backup-keep/.test(await errOf(home, ['settings', '--backup-keep', '   ', '--json'])))
    check('R7 --purge-days "" 被拒绝', /--purge-days/.test(await errOf(home, ['settings', '--purge-days', '', '--json'])))
    check('R8 --older-than "" 被拒绝', /--older-than/.test(await errOf(home, ['inventory', '--json', '--older-than', '', '--all'])))

    // protect --off 报告真实删除条数
    const pOn = await ej(home, ['protect', '--ids', item.id, '--json'])
    const pOff = await ej(home, ['protect', '--ids', item.id, '--off', '--json'])
    const pOffAgain = await ej(home, ['protect', '--ids', item.id, '--off', '--json'])
    check('R9 protect --off 报告真实删除条数', pOn.changed === 1 && pOff.changed === 1 && pOffAgain.changed === 0,
      JSON.stringify({ on: pOn.changed, off: pOff.changed, again: pOffAgain.changed }))

    // 批次已被清空时，restore --batch 仍按日志补回库内会话
    await fsp.rm(path.join(home, '.agent-session-cleaner'), { recursive: true, force: true })
    const { db, fileItem, dbItem } = await seedMixed(home, 'r2')
    await cleanIds(home, [fileItem.id, dbItem.id], 'sel-r2.json')
    const mixedBatch = (await ej(home, ['batches', '--json']))[0].batchId
    await ej(home, ['purge', '--batch', mixedBatch, '--apply', '--yes', '--json'])
    check('R10 前置：隔离批次已清空', (await ej(home, ['batches', '--json'])).length === 0)
    // 修复前这里直接抛"没有可恢复的隔离批次"：按失败上报，别让整条探针中断。
    let degraded = { restored: 0, dbRestored: 0, note: '' }
    try { degraded = await ej(home, ['restore', '--batch', mixedBatch, '--json']) } catch (e) {
      degraded = { restored: 0, dbRestored: 0, note: String(e.stderr || e.message || e) }
    }
    check('R11 批次已被清空时 restore --batch 仍补回库内会话并给出说明',
      degraded.restored === 0 && degraded.dbRestored === 1 && /已不存在/.test(degraded.note ?? ''),
      JSON.stringify(degraded))
    check('R12 库内会话确实回到主库', await exists(db))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

// ── S：.source 旁车指向 home 之外的库（TELEAGENT_HOME）仍能定位主库 ────────────
{
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-s-'))
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-edge-s-out-'))
  try {
    const accountDir = path.join(outside, 'users', 'acct')
    await fsp.mkdir(accountDir, { recursive: true })
    const liveDb = path.join(accountDir, 'teleagent.db')
    const old = Date.now() - 40 * 86_400_000
    const mk = (ids) => {
      const sdb = new DatabaseSync(liveDb)
      sdb.exec('CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT); CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)')
      for (const id of ids) {
        sdb.prepare('INSERT OR REPLACE INTO session VALUES (?,?,?,?,?,?)').run(id, id, '/tmp/w', old, old, null)
      }
      sdb.close()
    }
    mk(['t-1'])
    const bdir = path.join(home, '.agent-session-cleaner', 'db-backups', '2026-01-01T00-00-00-000Z-t', 'h')
    await fsp.mkdir(bdir, { recursive: true })
    const backup = path.join(bdir, 'teleagent.db')
    await fsp.copyFile(liveDb, backup)
    await fsp.writeFile(backup + '.source', liveDb)
    // 主库里的会话被删掉（模拟一次清理之后）
    const del = new DatabaseSync(liveDb)
    del.prepare('DELETE FROM session').run()
    del.close()
    const env = { ...childEnv(home), TELEAGENT_HOME: outside }
    const run = async (args) => {
      const { stdout } = await execFileAsync(process.execPath, [engine, ...args, '--home', home],
        { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env })
      return JSON.parse(stdout)
    }
    const res = await run(['restore-db', '--file', backup, '--json']).catch((e) => ({ restored: 0, error: String(e) }))
    const chk = new DatabaseSync(liveDb)
    const back = chk.prepare('SELECT id FROM session').all().map((r) => r.id)
    chk.close()
    check('S1 home 之外的库按 .source 旁车定位并恢复', res.restored === 1 && back.includes('t-1'),
      JSON.stringify({ restored: res.restored, live: back, error: res.error ?? null }))
    // 对照：旁车指向一个既不存在的路径时仍要拒绝（不能因此放宽到任意路径）
    const stray = path.join(bdir, 'stray.db')
    await fsp.copyFile(liveDb, stray)
    await fsp.writeFile(stray + '.source', path.join(outside, 'no-such-dir', 'teleagent.db'))
    check('S2 旁车指向不存在的路径时仍拒绝猜测', /无法确定该备份对应的主库/.test(
      await errOf(home, ['restore-db', '--file', stray, '--json'])))
  } finally {
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
    await fsp.rm(outside, { recursive: true, force: true }).catch(() => {})
  }
}

console.log(`\n通过 ${passed} · 失败 ${failures.length}`)
if (failures.length) { for (const f of failures) console.log('  ✗', f); process.exit(1) }
console.log('边界探针全部通过 ✓')
