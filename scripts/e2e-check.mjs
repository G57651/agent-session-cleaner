#!/usr/bin/env node
// End-to-end loop test for the internal engine, run against a throwaway HOME.
//
//   node scripts/e2e-check.mjs
//
// Builds realistic agent fixtures in a temp directory, then drives every
// engine command the GUI uses and asserts the whole cycle:
//   inventory → clean → batches → restore(--batch) → clean → purge →
//   settings → doctor → log → restore-db.
// Exits non-zero on the first failed assertion.

import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { buildFixtures, ageFixtures, makeZstd } from './fixtures.mjs'
import { stableId } from '../src/util.mjs'

const execFileAsync = promisify(execFile)
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const engine = path.join(root, 'bin', 'engine.mjs')

// ── Tiny assertion harness ──────────────────────────────────────────────────
let passed = 0
const failures = []
function check(name, condition, detail = '') {
  if (condition) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failures.push(name)
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// 子进程一律把 HOME 指到临时目录：引擎内部若有哪条路径漏掉 --home，os.homedir()
// 也只会落在这个一次性目录里，绝不会碰真实用户的 agent 数据。
const childEnv = (extra = {}) => ({ ...process.env, HOME: home, ...extra })

async function engineJson(args) {
  const { stdout } = await execFileAsync(process.execPath, [engine, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: childEnv(),
  })
  return JSON.parse(stdout)
}

async function exists(p) {
  try { await fsp.stat(p); return true } catch { return false }
}

/** 断言命令失败且错误信息包含预期关键词——避免引擎崩溃也算通过的假阳性。 */
async function expectFailureContaining(name, args, keyword) {
  try {
    await execFileAsync(process.execPath, [engine, ...args, '--home', home], { encoding: 'utf8', env: childEnv() })
    check(name, false, '命令意外成功')
  } catch (e) {
    const msg = String(e.stderr || e.message || '')
    check(name, msg.includes(keyword), msg.slice(0, 160))
  }
}

// ── Helpers to locate inventory ids without hardcoding hashes ───────────────
function itemsOf(inventory) {
  const out = []
  for (const source of inventory.sources) {
    for (const project of source.projects) {
      for (const item of project.artifacts) out.push({ source, project, item })
    }
  }
  return out
}

function findItem(inventory, predicate) {
  return itemsOf(inventory).find(({ item }) => predicate(item))?.item ?? null
}

// ── Main ────────────────────────────────────────────────────────────────────
const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-e2e-'))
const fx = await buildFixtures(home)
// 夹具默认是刚写出来的（mtime = 现在）；回拨到 2 小时前，否则它们全部命中
// "活跃会话" 判定而被默认隐藏。live1 稍后单独构造并保持新鲜。
await ageFixtures(fx)
// 真实"正在使用中"的会话：无 .lock 文件，仅 transcript mtime 新鲜。
const liveFile = path.join(path.dirname(fx.claudeFile), 'live1.jsonl')
await fsp.writeFile(liveFile,
  JSON.stringify({ type: 'user', sessionId: 'live1', cwd: '/tmp/work/liveproj', message: { role: 'user', content: '正在进行中的活跃会话' } }) + '\n')
const args = (extra) => [...extra, '--home', home]
const selectionFile = path.join(home, 'selection.json')

try {
  // ── 1. Inventory (full filters) ───────────────────────────────────────────
  console.log('\n[1] inventory --all --include-subagents --include-aux')
  const inv = await engineJson(args(['inventory', '--json', '--all', '--include-subagents', '--include-aux']))
  const labels = inv.sources.map((s) => s.id).sort()
  check('发现 Claude Code', labels.includes('claude'), labels.join(','))
  check('发现 Codex', labels.includes('codex'))
  check('发现 Gemini CLI', labels.includes('gemini'))
  check('发现 Kimi', labels.includes('kimi'))
  check('发现 ZCode', labels.includes('zcode'))

  const claudeItem = findItem(inv, (i) => i.source === 'claude' && i.kind === 'session')
  const subItem = findItem(inv, (i) => i.source === 'claude' && i.kind === 'subagent')
  const codexItem = findItem(inv, (i) => i.source === 'codex' && i.kind === 'session')
  const geminiItem = findItem(inv, (i) => i.source === 'gemini' && i.kind === 'session')
  const kimiItem = findItem(inv, (i) => i.source === 'kimi' && i.kind === 'session')
  const dbItem = findItem(inv, (i) => i.source === 'zcode' && i.kind === 'db-session')
  const hotItem = findItem(inv, (i) => i.source === 'zcode' && i.kind === 'db-session' && i.dbSessionId === 'sess-hot')
  const auxItem = findItem(inv, (i) => i.kind === 'aux' && i.sourceLabel === 'ZCode CLI logs')

  check('Claude 会话标题来自首条用户消息', claudeItem?.title === '帮我重构 claude 会话', claudeItem?.title)
  check('Claude 项目目录从 cwd 推断', claudeItem?.cwd === '/tmp/work/myproj', claudeItem?.cwd)
  check('子代理被识别', Boolean(subItem) && subItem.kind === 'subagent')
  check('Codex 会话通过 session_meta 校验', Boolean(codexItem))
  // 索引在 CODEX_HOME 根目录：用户在客户端改的线程名优先于正文首问
  check('Codex 标题取自根目录 session_index.jsonl', codexItem?.title === 'Codex 索引标题', codexItem?.title)
  check('Gemini 会话通过 messages 校验', Boolean(geminiItem))
  check('Kimi 目录会话被识别', Boolean(kimiItem))
  check('ZCode 库内会话展开', Boolean(dbItem) && dbItem.dbSessionId === 'sess-old')
  check('活跃库内会话默认隐藏', !hotItem)
  check('aux 日志归入 ZCode 分类', Boolean(auxItem) && auxItem.source === 'aux', auxItem?.source)

  // 选中项（all 模式下文件会话 + 库内旧会话都可选）
  const selectable = itemsOf(inv).filter(({ item }) => item.selectable).map(({ item }) => item)
  check('全部可选项 ≥ 6（4 文件 + 1 库内 + 1 aux）', selectable.length >= 6, String(selectable.length))

  // 默认过滤（无 --all）：90 天内的全新夹具不应成为候选
  const invDefault = await engineJson(args(['inventory', '--json']))
  const defaultSelectable = itemsOf(invDefault).filter(({ item }) => item.selectable).length
  check('默认 90 天阈值过滤全部新会话', defaultSelectable === 0, String(defaultSelectable))

  // 活跃会话三态：默认隐藏 / 勾选后显示并标记 / 未勾选时拒绝清理
  console.log('\n[1.5] 活跃会话（包含活跃会话）三态')
  const invNoForce = await engineJson(args(['inventory', '--json', '--all', '--include-subagents', '--include-aux']))
  check('不勾选时隐藏正在写入的会话', !itemsOf(invNoForce).some(({ item }) => item.sessionId === 'live1'))
  check('不勾选时隐藏活跃库内会话', !itemsOf(invNoForce).some(({ item }) => item.dbSessionId === 'sess-hot'))

  const invForce = await engineJson(args(['inventory', '--json', '--all', '--include-subagents', '--include-aux', '--force']))
  const liveItem = itemsOf(invForce).find(({ item }) => item.sessionId === 'live1')?.item
  check('勾选后显示正在写入的会话', Boolean(liveItem))
  check('正在写入的会话标记为使用中', liveItem?.active === true)
  check('正在写入的会话可选', liveItem?.selectable === true)
  const hotItemForce = itemsOf(invForce).find(({ item }) => item.dbSessionId === 'sess-hot')?.item
  check('勾选后显示活跃库内会话并标记', Boolean(hotItemForce) && hotItemForce.active === true)

  // Trae 共享状态库：无会话可展开 → 文件本体可选（整库清理，进隔离区可恢复）
  const traeRow = findItem(inv, (i) => i.source === 'trae' && i.kind === 'db')
  check('Trae 状态库可勾选（整库清理）', Boolean(traeRow) && traeRow.selectable === true && traeRow.wholeFile === true,
    JSON.stringify(traeRow))
  check('Trae 状态库不展开库内会话', !itemsOf(inv).some(({ item }) => item.source === 'trae' && item.kind === 'db-session'))
  check('Trae 状态库文件仍存在', await exists(fx.traeDb))

  const traeReportOnly = itemsOf(invForce).find(({ item }) => item.kind === 'db' && item.source === 'trae')?.item
  check('关闭应用后的整库（无近期写入）不误标使用中', Boolean(traeReportOnly) && traeReportOnly.active === false, JSON.stringify(traeReportOnly?.flags))

  // 应用正在写入的整库：即便勾了「忽略时间/大小」也不可选——运行中抽走 Trae /
  // Doubao 的状态存储，应用会在已搬走的文件句柄上继续写，重启后状态全丢。
  const traeLiveDb = path.join(home, 'Library', 'Application Support', 'Trae CN', 'User', 'workspaceStorage', 'ws-live', 'state.vscdb')
  await fsp.mkdir(path.dirname(traeLiveDb), { recursive: true })
  {
    const live = new DatabaseSync(traeLiveDb)
    live.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)')
    // 库里得真有 AI 会话才会被认领；再加一个编辑器自己的键，证明认领看的是会话键。
    live.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('some.extension/state', '{"window":1}')
    live.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('memento/icube-ai-ng-chat-storage-7467774676505887760',
      JSON.stringify({ list: [{ sessionId: 'trae-live-1', messages: [{ role: 'user', content: '正在进行的对话' }] }] }))
    live.close()
  }
  // 同一应用下从没开过 AI 对话的工作区库：纯编辑器状态，不列、不可清理。
  const traePlainDb = path.join(home, 'Library', 'Application Support', 'Trae CN', 'User', 'workspaceStorage', 'ws-plain', 'state.vscdb')
  await fsp.mkdir(path.dirname(traePlainDb), { recursive: true })
  {
    const plain = new DatabaseSync(traePlainDb)
    plain.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)')
    plain.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('some.extension/state', '{"window":2}')
    plain.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('memento/icube-ai-agent-storage', JSON.stringify({ sessions: [] }))
    plain.close()
    await fsp.utimes(traePlainDb, new Date(Date.now() - 50 * 86_400_000), new Date(Date.now() - 50 * 86_400_000))
  }
  const invPlain = await engineJson(args(['inventory', '--json', '--all', '--force']))
  check('Trae：没有 AI 会话的 state.vscdb 不列出（只是编辑器自身状态）',
    !itemsOf(invPlain).some(({ item }) => item.primary === traePlainDb), JSON.stringify(itemsOf(invPlain)
      .filter(({ item }) => item.source === 'trae').map(({ item }) => item.primary)))
  check('Trae：含 AI 会话的 state.vscdb 列出', itemsOf(invPlain).some(({ item }) => item.primary === traeLiveDb))
  const invLiveDb = await engineJson(args(['inventory', '--json', '--all']))
  const traeLive = itemsOf(invLiveDb).find(({ item }) => item.primary === traeLiveDb)?.item
  check('正在写入的整库默认不可选、带使用中标记',
    Boolean(traeLive) && traeLive.active === true && traeLive.selectable === false, JSON.stringify(traeLive?.flags))
  const invLiveDbForce = await engineJson(args(['inventory', '--json', '--all', '--force']))
  const traeLiveForce = itemsOf(invLiveDbForce).find(({ item }) => item.primary === traeLiveDb)?.item
  check('勾选「包含活跃会话」后整库可选',
    Boolean(traeLiveForce) && traeLiveForce.active === true && traeLiveForce.selectable === true,
    JSON.stringify(traeLiveForce?.flags))
  await fsp.writeFile(selectionFile, JSON.stringify({ ids: [traeLive?.id] }))
  await expectFailureContaining('未勾选时清理正在写入的整库必须被拒绝',
    ['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all'], '正在使用中')
  check('被拒绝的整库仍在原位', await exists(traeLiveDb))
  await fsp.rm(path.dirname(traeLiveDb), { recursive: true, force: true })

  await fsp.writeFile(selectionFile, JSON.stringify({ ids: [liveItem.id] }))
  await expectFailureContaining('未勾选时清理活跃会话必须被拒绝',
    ['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all', '--include-subagents', '--include-aux'], '不可清理')

  // ── 1.6 Trae 共享状态库整库清理 + 恢复 ─────────────────────────────────────
  console.log('\n[1.6] Trae 共享状态库整库清理 + 恢复')
  await fsp.writeFile(selectionFile, JSON.stringify({ ids: [traeRow.id] }))
  const cleanTrae = await engineJson(args(['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all']))
  check('Trae 状态库整库移入隔离区', cleanTrae.quarantined === 1, JSON.stringify(cleanTrae))
  check('清理后 state.vscdb 文件已移走', !(await exists(fx.traeDb)))
  const traeBatches = await engineJson(args(['batches', '--json']))
  const traeBatch = traeBatches[0]
  const traeRestored = await engineJson(args(['restore', '--batch', traeBatch.batchId, '--json']))
  check('Trae 状态库从隔离区恢复', traeRestored.restored === 1 && await exists(fx.traeDb), JSON.stringify(traeRestored))
  const tdbCheck = new DatabaseSync(fx.traeDb)
  const kept = tdbCheck.prepare('SELECT value FROM ItemTable WHERE key = ?').get('memento/icube-ai-agent-storage')
  tdbCheck.close()
  check('恢复后库内数据逐字节完整', Boolean(kept) && kept.value.includes('trae-sess-1'))
  // 清掉这次循环产生的批次清单，保持后续批次计数断言成立
  await engineJson(args(['purge', '--older-than', '0', '--apply', '--yes', '--json']))

  // ── 2. Clean ──────────────────────────────────────────────────────────────
  console.log('\n[2] clean --selection --apply --yes')
  const cleanIds = [claudeItem.id, codexItem.id, geminiItem.id, kimiItem.id, dbItem.id, auxItem.id]
  // 界面上勾选不了的条目，引擎也必须拒绝：Codex 是共享索引来源，不带
  // --include-indexed 时不在候选里（复选框是禁用的）——此前只对库内会话校验
  // 可选性，文件会话被筛掉了照样能清。
  await fsp.writeFile(selectionFile, JSON.stringify({ ids: [codexItem.id] }))
  await expectFailureContaining('清理被筛选条件排除的文件会话必须被拒绝',
    ['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all', '--include-subagents', '--include-aux'], '不满足当前筛选条件')
  const cleanFlags = ['--all', '--include-subagents', '--include-aux', '--include-indexed']
  await fsp.writeFile(selectionFile, JSON.stringify({ ids: cleanIds }))
  const clean = await engineJson(args(['clean', '--selection', selectionFile, '--json', '--apply', '--yes', ...cleanFlags]))
  check('文件会话隔离 5 项', clean.quarantined === 5, JSON.stringify(clean))
  check('库内会话删除 1 项', clean.dbDeleted === 1)
  check('返回批次 id', typeof clean.batchId === 'string' && clean.batchId.length > 0)
  check('库内删除生成整库备份', clean.backups.length === 1 && await exists(clean.backups[0]), JSON.stringify(clean.backups))

  check('Claude 会话文件已移走', !(await exists(fx.claudeFile)))
  check('Gemini 会话文件已移走', !(await exists(fx.geminiFile)))
  check('Kimi 会话目录已移走', !(await exists(fx.kimiDir)))
  check('aux 日志目录已移走', !(await exists(fx.auxDir)))

  const zdb = new DatabaseSync(fx.zcodeDb)
  const rowsLeft = zdb.prepare('SELECT COUNT(*) AS n FROM session').get().n
  zdb.close()
  check('库内旧会话行已删除', rowsLeft === 1, `剩余 ${rowsLeft} 行（活跃会话保留）`)

  // Codex 索引同步：rollout 清理后 session_index.jsonl（CODEX_HOME 根目录）对应条目移除、无关条目保留
  const codexIndexFile = fx.codexIndex
  check('Codex 索引文件仍存在', await exists(codexIndexFile))
  const indexText = await fsp.readFile(codexIndexFile, 'utf8')
  check('Codex 索引对应条目已同步移除', !indexText.includes('codex-sess-1'), indexText.slice(0, 120))
  check('Codex 索引无关条目保留', indexText.includes('codex-other'))

  // ── 3. Batches ────────────────────────────────────────────────────────────
  console.log('\n[3] batches')
  const batches = await engineJson(args(['batches', '--json']))
  check('列出 1 个批次', batches.length === 1, String(batches.length))
  check('批次包含 5 个条目', batches[0]?.items?.length === 5, String(batches[0]?.items?.length))
  check('批次带创建时间', typeof batches[0]?.createdAt === 'string')

  // ── 4.5 选中项：按条恢复 / 按条删除（隔离区全选/勾选）───────────────────────
  console.log('\n[4.5] restore/purge --items（选中项）')
  const b1 = batches[0]
  const claudeBatchItem = b1.items.find((i) => i.primary === fx.claudeFile)
  const codexBatchItem = b1.items.find((i) => i.primary === fx.codexFile)
  const geminiBatchItem = b1.items.find((i) => i.primary === fx.geminiFile)
  check('批次条目可按原路径定位', Boolean(claudeBatchItem && codexBatchItem && geminiBatchItem))

  const restoreOne = await engineJson(args(['restore', '--batch', b1.batchId, '--items', claudeBatchItem.id, '--json']))
  check('按条恢复 1 项', restoreOne.restored === 1, JSON.stringify(restoreOne))
  check('按条恢复后文件回原位', await exists(fx.claudeFile))

  const purgeTwo = await engineJson(args(['purge', '--batch', b1.batchId, '--items', `${codexBatchItem.id},${geminiBatchItem.id}`, '--apply', '--yes', '--json']))
  check('按条删除 2 个隔离项', purgeTwo.removedItems === 2, JSON.stringify(purgeTwo))

  const b1After = (await engineJson(args(['batches', '--json']))).find((b) => b.batchId === b1.batchId)
  check('批次清单同步移除已删条目', b1After?.items?.length === 3, String(b1After?.items?.length))
  check('被删隔离项未回到原位', !(await exists(fx.codexFile)) && !(await exists(fx.geminiFile)))

  // ── 4. Restore by batch id ────────────────────────────────────────────────
  console.log('\n[4] restore --batch <id>（文件 + 该次清理删除的库内会话）')
  const restored = await engineJson(args(['restore', '--batch', batches[0].batchId, '--json']))
  check('按批次恢复剩余 2 项', restored.restored === 2, JSON.stringify(restored))
  check('Claude 会话文件回到原位', await exists(fx.claudeFile))
  check('Kimi 会话目录回到原位', await exists(path.join(fx.kimiDir, 'wire.jsonl')))
  check('aux 日志目录回到原位', await exists(fx.auxDir))
  // 恢复批次 = 撤销那一次清理：它删掉的库内会话从该次清理自己的备份精确补回
  check('批次关联的库内会话一并恢复', restored.dbRestored === 1, JSON.stringify(restored))
  {
    const zdbR = new DatabaseSync(fx.zcodeDb)
    const backNow = zdbR.prepare('SELECT title FROM session WHERE id = ?').get('sess-old')
    zdbR.close()
    check('恢复后的库内会话内容一致', backNow?.title === '旧库内会话')
  }

  // [4.5] 里 codex/gemini 的隔离副本被按条永久删除，重建后主循环才能继续。
  const codexDirAgain = path.dirname(fx.codexFile)
  await fsp.mkdir(codexDirAgain, { recursive: true })
  await fsp.writeFile(fx.codexFile, [
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/work/codexproj' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'text', text: 'codex 任务' }] } }),
  ].join('\n') + '\n')
  const geminiDirAgain = path.dirname(fx.geminiFile)
  await fsp.mkdir(geminiDirAgain, { recursive: true })
  await fsp.writeFile(fx.geminiFile,
    JSON.stringify({ messages: [{ role: 'user', parts: [{ text: 'gemini 提问' }] }] }))
  const pastStamp2 = new Date(Date.now() - 2 * 3_600_000)
  await fsp.utimes(fx.codexFile, pastStamp2, pastStamp2)
  await fsp.utimes(fx.geminiFile, pastStamp2, pastStamp2)

  // 库内会话已由上面的 restore --batch 补回：restore-db --last 此时无事可做（幂等）
  const restoreDb = await engineJson(args(['restore-db', '--last', '--json']))
  check('库内会话已随批次恢复（restore-db --last 幂等 = 0）', restoreDb.restored === 0, JSON.stringify(restoreDb))

  // ── 5. Clean again + purge ────────────────────────────────────────────────
  console.log('\n[5] clean + purge --older-than 0')
  await fsp.writeFile(selectionFile, JSON.stringify({ ids: cleanIds }))
  const clean2 = await engineJson(args(['clean', '--selection', selectionFile, '--json', '--apply', '--yes', ...cleanFlags]))
  check('二次清理再次隔离 5 项', clean2.quarantined === 5)

  const purge = await engineJson(args(['purge', '--older-than', '0', '--apply', '--yes', '--json']))
  check('purge 返回字符串批次数组（GUI 契约）',
    Array.isArray(purge.batches) && purge.batches.every((b) => typeof b === 'string'),
    JSON.stringify(purge.batches))
  check('purge 删除 2 个批次（#1 与 #2）', purge.removed === 2, String(purge.removed))
  check('purge 释放字节 > 0', (purge.bytes ?? 0) > 0)

  const purgePreview = await engineJson(args(['purge', '--older-than', '999', '--json']))
  check('purge 预览模式返回 dryRun', purgePreview.dryRun === true && purgePreview.removed === 0)

  // ── 6. Settings ───────────────────────────────────────────────────────────
  console.log('\n[6] settings')
  const settings1 = await engineJson(args(['settings', '--purge-days', '7', '--json']))
  check('purgeDays 持久化', settings1.purgeDays === 7)
  const customLog = path.join(home, 'custom-logs')
  const customQuarantine = path.join(home, 'custom-quarantine')
  const settings2 = await engineJson(args(['settings', '--log-dir', customLog, '--backup-dir', path.join(home, 'custom-backups'), '--json']))
  check('日志目录覆盖生效', settings2.journalDir === customLog, settings2.journalDir)
  check('备份目录覆盖生效', settings2.backupDir === path.join(home, 'custom-backups'))
  const settings3 = await engineJson(args(['settings', '--quarantine-dir', customQuarantine, '--activity-log', 'off', '--agent-view', 'rail', '--json']))
  check('隔离区覆盖生效', settings3.quarantineDir === customQuarantine)
  check('activityLog 关闭生效', settings3.activityLog === false)
  check('agentView 切换生效', settings3.agentView === 'rail')

  // doctor 必须报告覆盖后的目录（回归：journalDir 曾硬编码默认值）
  const doctor = await engineJson(args(['doctor', '--json']))
  check('doctor 日志目录跟随覆盖', doctor.journalDir === customLog, doctor.journalDir)
  check('doctor 备份目录跟随覆盖', doctor.backupDir === path.join(home, 'custom-backups'))
  check('doctor 隔离区目录跟随覆盖', doctor.quarantineDir === customQuarantine, doctor.quarantineDir)
  check('doctor SQLite 可用', doctor.sqliteAvailable === true)
  check('doctor 列出存在的根', doctor.roots.some((r) => r.source === 'claude' && r.exists))

  // ── 7. restore-db：默认备份目录下恢复 + 幂等 ────────────────────────────────
  console.log('\n[7] restore-db 恢复 + 幂等')
  // 二次清理（第 5 步）删除了 sess-old，备份 #2 在默认 db-backups 目录；
  // 先把备份目录覆盖复位回默认，再验证按备份恢复与幂等。
  const settingsBack = await engineJson(args(['settings', '--backup-dir', 'default', '--json']))
  check('备份目录覆盖可复位', settingsBack.backupDir === path.join(home, '.agent-session-cleaner', 'db-backups'), settingsBack.backupDir)
  const restoreDb3 = await engineJson(args(['restore-db', '--last', '--json']))
  check('库内会话从最新备份恢复', restoreDb3.restored === 1, JSON.stringify(restoreDb3))
  const restoreDb2 = await engineJson(args(['restore-db', '--last', '--json']))
  check('备份与主库一致时 restored=0（幂等）', restoreDb2.restored === 0, JSON.stringify(restoreDb2))

  // ── 7.5 backups 命令 + 指定备份恢复 ────────────────────────────────────────
  console.log('\n[7.5] backups 列表 + restore-db --file')
  const backups = await engineJson(args(['backups', '--json']))
  check('backups 列出整库备份', Array.isArray(backups.backups) && backups.backups.length >= 1, JSON.stringify(backups))
  const backupEntry = backups.backups[0]
  check('备份带 family / source / liveDb 元数据',
    Boolean(backupEntry.family) && Boolean(backupEntry.source) && Boolean(backupEntry.liveDb),
    JSON.stringify(backupEntry))
  // 再删一次库内会话，然后用 --file 指定旧备份恢复
  await fsp.writeFile(selectionFile, JSON.stringify({ ids: [dbItem.id] }))
  const cleanDb = await engineJson(args(['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all']))
  check('库内会话再次删除', cleanDb.dbDeleted === 1, JSON.stringify(cleanDb))
  const restoreFile = await engineJson(args(['restore-db', '--file', backupEntry.file, '--json']))
  check('restore-db --file 恢复指定备份', restoreFile.restored === 1, JSON.stringify(restoreFile))
  // --file 越界/不存在的备份必须报错，而不是被静默忽略
  await expectFailureContaining('restore-db --file 越界路径必须被拒绝',
    ['restore-db', '--file', '/tmp/asc-not-a-backup.db', '--json'], '备份文件')

  // ── 8. 自定义隔离区下的清理循环 + 消失会话护栏 ────────────────────────────────
  console.log('\n[8] 自定义隔离区下的 clean 循环')
  const settingsBack2 = await engineJson(args(['settings', '--activity-log', 'on', '--json']))
  check('activityLog 重新开启', settingsBack2.activityLog === true)

  // purge（第 5 步）已永久删除被隔离的文件会话；对已消失 id 的清理必须被拒绝。
  await fsp.writeFile(selectionFile, JSON.stringify({ ids: [geminiItem.id] }))
  await expectFailureContaining('清理已消失会话必须被拒绝',
    ['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all'], '已不存在')

  // 重建 Claude 夹具，走自定义隔离区的完整循环。
  const claudeDir2 = path.dirname(fx.claudeFile)
  await fsp.mkdir(claudeDir2, { recursive: true })
  await fsp.writeFile(fx.claudeFile,
    JSON.stringify({ type: 'user', sessionId: 'abc123', cwd: '/tmp/work/myproj', message: { role: 'user', content: '帮我重构 claude 会话' } }) + '\n')
  // 重建的文件是刚写出的（mtime=现在），会命中活跃判定；本步未勾选活跃会话，回拨 mtime。
  const pastStamp = new Date(Date.now() - 2 * 3_600_000)
  await fsp.utimes(fx.claudeFile, pastStamp, pastStamp)
  await fsp.writeFile(selectionFile, JSON.stringify({ ids: [claudeItem.id] }))
  const clean3 = await engineJson(args(['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all']))
  check('第三次清理隔离 1 项', clean3.quarantined === 1, JSON.stringify(clean3))
  const batchInCustom = await engineJson(args(['batches', '--json']))
  check('自定义隔离区里能看到新批次', batchInCustom.length === 1, String(batchInCustom.length))
  const restore3 = await engineJson(args(['restore', '--last', '--json']))
  check('自定义隔离区 --last 恢复', restore3.restored === 1, JSON.stringify(restore3))
  check('Claude 文件再次回到原位', await exists(fx.claudeFile))

  // ── 9. Journal ────────────────────────────────────────────────────────────
  console.log('\n[9] log / journal')
  // 前面的 clean/restore/purge 记录写在默认日志目录（log-dir 覆盖前），先复位。
  await engineJson(args(['settings', '--log-dir', 'default', '--json']))
  const journal = await engineJson(args(['log', '--limit', '50', '--json']))
  const actions = journal.entries.map((e) => e.action)
  check('journal 记录 clean', actions.includes('clean'))
  check('journal 记录 restore', actions.includes('restore'))
  check('journal 记录 restore-db', actions.includes('restore-db'))
  check('journal 记录 purge', actions.includes('purge'))

  // 日志删除：单条 / 多选（ids 定位）与清空
  const firstEntry = journal.entries[0]
  check('日志记录带 file/id 删除标识', Boolean(firstEntry?.file) && Boolean(firstEntry?.id))
  const delOne = await engineJson(args(['log-delete', '--ids', firstEntry.id, '--json']))
  check('单条日志删除', delOne.removed === 1, JSON.stringify(delOne))
  const afterDel = await engineJson(args(['log', '--limit', '50', '--json']))
  check('删除后记录数减一', afterDel.entries.length === journal.entries.length - 1,
    `${afterDel.entries.length} vs ${journal.entries.length}`)
  const twoIds = afterDel.entries.slice(0, 2).map((e) => e.id).join(',')
  const delTwo = await engineJson(args(['log-delete', '--ids', twoIds, '--json']))
  check('批量日志删除', delTwo.removed === 2, JSON.stringify(delTwo))
  const afterDel2 = await engineJson(args(['log', '--limit', '50', '--json']))
  check('批量删除后记录数减三', afterDel2.entries.length === journal.entries.length - 3,
    `${afterDel2.entries.length} vs ${journal.entries.length}`)
  const clear = await engineJson(args(['log-clear', '--yes', '--json']))
  check('清空日志删除月度文件', clear.removed >= 1, JSON.stringify(clear))
  const afterClear = await engineJson(args(['log', '--json']))
  check('清空后无日志记录', afterClear.entries.length === 0, String(afterClear.entries.length))

  // ── 9.5 勾选活跃会话后的强制清理循环 ──────────────────────────────────────
  console.log('\n[9.5] 强制清理活跃会话 + 恢复')
  await fsp.writeFile(selectionFile, JSON.stringify({ ids: [liveItem.id] }))
  const cleanLive = await engineJson(args(['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all', '--include-subagents', '--include-aux', '--force']))
  check('勾选后可强制清理活跃会话', cleanLive.quarantined === 1, JSON.stringify(cleanLive))
  const liveBatches = await engineJson(args(['batches', '--json']))
  const liveBatch = liveBatches[0]
  const liveRestored = await engineJson(args(['restore', '--batch', liveBatch.batchId, '--json']))
  check('活跃会话清理后可恢复', liveRestored.restored === 1 && await exists(liveFile), JSON.stringify(liveRestored))

  // ── 10. 错误处理契约 ────────────────────────────────────────────────────────
  console.log('\n[10] 错误契约')
  await expectFailureContaining('clean 缺 --apply 必须报错',
    ['clean', '--selection', selectionFile, '--json'], '--apply')
  await expectFailureContaining('未知命令必须报错',
    ['bogus-command', '--json'], '未知内部命令')

  // ── 11. 损坏共享库降级（一个坏库不拖垮 inventory）────────────────────────────
  console.log('\n[11] 损坏共享库降级')
  await fsp.writeFile(fx.zcodeDb, '\x00corrupt-garbage')
  const invCorrupt = await engineJson(args(['inventory', '--json', '--all', '--force']))
  check('损坏共享库不拖垮 inventory', Array.isArray(invCorrupt.sources))
  const corruptRow = itemsOf(invCorrupt).find(({ item }) => item.source === 'zcode')
  check('损坏共享库降级为只报告', Boolean(corruptRow) && corruptRow.item.selectable === false,
    JSON.stringify(corruptRow?.item?.flags))

  // ── 12. 上游同步回归（dsh-chat-import 新来源）────────────────────────────────
  console.log('\n[12] 上游同步：cherrystudio / opencowork / codex zst / CODEX_HOME')

  // Cherry Studio（Claude 形态 JSONL，双布局根）→ 发现、清理、恢复
  const csDir = path.join(home, 'Library', 'Application Support', 'CherryStudio', 'Data', 'Agents', '.claude', 'projects', 'ws1')
  await fsp.mkdir(csDir, { recursive: true })
  await fsp.writeFile(path.join(csDir, 'cs1.jsonl'),
    JSON.stringify({ type: 'user', sessionId: 'cs1', cwd: '/tmp/cs-ws', message: { role: 'user', content: 'cherrystudio 会话' } }) + '\n')
  const csOld = new Date(Date.now() - 50 * 86_400_000)
  await fsp.utimes(path.join(csDir, 'cs1.jsonl'), csOld, csOld)
  const invCs = await engineJson(args(['inventory', '--json', '--all', '--force']))
  const csItem = itemsOf(invCs).find(({ item }) => item.source === 'cherrystudio' && item.sessionId === 'cs1')?.item
  check('cherrystudio 会话被发现', Boolean(csItem) && csItem.title === 'cherrystudio 会话', JSON.stringify(csItem?.title))
  if (csItem) {
    await fsp.writeFile(path.join(home, 'sel-cs.json'), JSON.stringify({ ids: [csItem.id] }))
    const csClean = await engineJson(args(['clean', '--selection', path.join(home, 'sel-cs.json'), '--json', '--apply', '--yes', '--all']))
    check('cherrystudio 会话可隔离', csClean.quarantined === 1, JSON.stringify(csClean))
    const csRestore = await engineJson(args(['restore', '--last', '--json']))
    check('cherrystudio 会话可恢复', csRestore.restored === 1 && await exists(path.join(csDir, 'cs1.jsonl')))
  }

  // openCoWork NextCoWork（next 布局：子会话按 parent_session_id 隐藏）+ legacy cwd 回退
  const nextDb = path.join(home, '.next-cowork', 'data', 'nextcowork.db')
  await fsp.mkdir(path.dirname(nextDb), { recursive: true })
  const ndb = new DatabaseSync(nextDb)
  ndb.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, workspace_id TEXT,
      root_path_at_creation TEXT, created_at TEXT, updated_at TEXT, parent_session_id TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT,
      parts TEXT, ordinal INTEGER, created_at TEXT);
  `)
  ndb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('oc-1', 'NextCoWork 会话', 'ws1', '/tmp/next-ws', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', null)
  ndb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('oc-2', 'NextCoWork 子代理', 'ws1', '/tmp/next-ws', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', 'oc-1')
  ndb.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)')
    .run('nm1', 'oc-1', 'user', JSON.stringify({ text: 'hello' }), 0, '2026-01-01T00:00:00Z')
  ndb.close()
  const legacyDb = path.join(home, '.open-cowork', 'data.db')
  await fsp.mkdir(path.dirname(legacyDb), { recursive: true })
  const ldb = new DatabaseSync(legacyDb)
  ldb.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, working_folder TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, project_id TEXT,
      working_folder TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT,
      content TEXT, sort_order INTEGER, created_at TEXT);
  `)
  ldb.prepare('INSERT INTO projects VALUES (?, ?)').run('proj1', '/tmp/legacy-ws')
  ldb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)')
    .run('oc-legacy', 'legacy 会话', 'proj1', null, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z')
  ldb.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)')
    .run('lm1', 'oc-legacy', 'user', 'legacy 内容', 0, '2026-01-01T00:00:00Z')
  ldb.close()
  const invCowork = await engineJson(args(['inventory', '--json', '--all', '--force']))
  const ocItems = itemsOf(invCowork).filter(({ item }) => item.source === 'opencowork' && item.kind === 'db-session')
  const ocMap = new Map(ocItems.map(({ item }) => [item.dbSessionId, item]))
  check('NextCoWork 会话展开（parts 列计量）', ocMap.get('oc-1')?.sizeBytes > 0, JSON.stringify(ocMap.get('oc-1')?.sizeBytes))
  check('NextCoWork 子会话（parent_session_id）隐藏', !ocMap.has('oc-2'))
  check('legacy cwd 按 projects.working_folder 回退', ocMap.get('oc-legacy')?.cwd === '/tmp/legacy-ws', JSON.stringify(ocMap.get('oc-legacy')?.cwd))
  // openCoWork 库内删除：清理 oc-1 → messages 行同步删除 + 备份生成
  if (ocMap.get('oc-1')) {
    await fsp.writeFile(path.join(home, 'sel-oc.json'), JSON.stringify({ ids: [ocMap.get('oc-1').id] }))
    const ocClean = await engineJson(args(['clean', '--selection', path.join(home, 'sel-oc.json'), '--json', '--apply', '--yes', '--all', '--force']))
    check('openCoWork 库内删除成功', ocClean.dbDeleted === 1, JSON.stringify(ocClean))
    check('openCoWork 整库备份生成', ocClean.backups.length === 1 && await exists(ocClean.backups[0]), JSON.stringify(ocClean.backups))
    const odb = new DatabaseSync(nextDb)
    const ocLeft = odb.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get('oc-1').n
    odb.close()
    check('openCoWork messages 行同步删除', ocLeft === 0, String(ocLeft))
  }

  // Codex .zst：压缩归档按文件名认领（rollout- 前缀）。真实会话 id 是文件名末尾
  // 的 uuid；标题/预览来自解压后的头尾，索引条目按 uuid 联动删除。
  const zstUuid = '22222222-2222-2222-2222-222222222222'
  const codexZst = path.join(home, '.codex', 'sessions', '2026', '11', '17', `rollout-2026-11-17T10-00-00-${zstUuid}.jsonl.zst`)
  await fsp.mkdir(path.dirname(codexZst), { recursive: true })
  await fsp.writeFile(codexZst, makeZstd([
    JSON.stringify({ type: 'session_meta', payload: { id: zstUuid, cwd: '/tmp/work/zstproj' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'text', text: '压缩归档首问' }] } }),
  ].join('\n') + '\n'))
  await fsp.utimes(codexZst, csOld, csOld)
  await fsp.appendFile(fx.codexIndex, JSON.stringify({ id: zstUuid, thread_name: '压缩归档线程名' }) + '\n')
  const invZst = await engineJson(args(['inventory', '--json', '--all', '--force']))
  const zstItem = itemsOf(invZst).flatMap(({ item }) => item.source === 'codex' && /\.zst$/i.test(item.primary) ? [item] : [])[0]
  check('codex .zst 压缩归档被发现', Boolean(zstItem), JSON.stringify(zstItem?.primary))
  check('codex .zst 会话 id 不带 .jsonl 后缀', zstItem?.sessionId === `rollout-2026-11-17T10-00-00-${zstUuid}`, zstItem?.sessionId)
  check('codex .zst 标题取自根目录索引', zstItem?.title === '压缩归档线程名', zstItem?.title)
  check('codex .zst cwd 来自解压后的 session_meta', zstItem?.cwd === '/tmp/work/zstproj', zstItem?.cwd)
  if (zstItem) {
    const zstPreview = await engineJson(args(['preview', '--id', zstItem.id, '--json']))
    check('codex .zst 预览有消息', zstPreview.messages?.length === 1 && zstPreview.messages[0].text === '压缩归档首问',
      JSON.stringify(zstPreview.messages))
  }
  // 客户端里改名只动索引、不动会话文件：重新扫描必须拿到新标题（索引指纹参与缓存命中判定）
  await fsp.writeFile(fx.codexIndex,
    (await fsp.readFile(fx.codexIndex, 'utf8')).replace('压缩归档线程名', '压缩归档改名的线程'))
  const invZst2 = await engineJson(args(['inventory', '--json', '--all', '--force']))
  const zstItem2 = itemsOf(invZst2).find(({ item }) => item.primary === codexZst)?.item
  check('索引改名后重新扫描拿到新标题', zstItem2?.title === '压缩归档改名的线程', zstItem2?.title)
  if (zstItem) {
    await fsp.writeFile(path.join(home, 'sel-zst.json'), JSON.stringify({ ids: [zstItem.id] }))
    const zstClean = await engineJson(args(['clean', '--selection', path.join(home, 'sel-zst.json'), '--json', '--apply', '--yes', '--all', '--force', '--include-indexed']))
    check('codex .zst 可隔离', zstClean.quarantined === 1, JSON.stringify(zstClean))
    check('codex .zst 清理后索引条目联动删除',
      !(await fsp.readFile(fx.codexIndex, 'utf8')).includes(zstUuid), await fsp.readFile(fx.codexIndex, 'utf8'))
  }

  // CODEX_HOME 覆盖
  const codexHomeCustom = path.join(home, 'codex-home-custom')
  const customDir = path.join(codexHomeCustom, 'sessions', '2026', '11', '17')
  await fsp.mkdir(customDir, { recursive: true })
  await fsp.writeFile(path.join(customDir, 'rollout-custom.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/custom-codex' } }) + '\n' +
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'text', text: '自定义 CODEX_HOME' }] } }) + '\n')
  const { stdout: invCustomOut } = await execFileAsync(process.execPath,
    [engine, 'inventory', '--json', '--all', '--force', '--home', home],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      env: childEnv({ CODEX_HOME: codexHomeCustom }) })
  const invCustom = JSON.parse(invCustomOut)
  const customItems = invCustom.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts)).filter((i) => i.source === 'codex')
  check('CODEX_HOME 覆盖生效', customItems.some((i) => i.sessionId === 'rollout-custom'), JSON.stringify(customItems.map((i) => i.sessionId)))

  // ── 12b. 上游同步：Codex 分页链 / Qwen 双副本 ────────────────────────────────
  // 一个会话由多个文件组成时，清理必须整链搬走、恢复必须整链回来——只搬其中几页，
  // 残留的分页会在复扫里变成一条"缺首页"的会话（或同一条会话又冒出来）。
  console.log('\n[12b] Codex 分页链 / Qwen 双副本：整链清理与恢复')
  {
    const chainId = '33333333-4444-5555-6666-777777777777'
    const pageId = 'abcdabcd-1234-5678-9abc-def0def0def0'
    const subId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const chainDir = (d) => path.join(home, '.codex', 'sessions', '2026', '12', d)
    const meta = (id, extra = {}) =>
      JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/tmp/work/chainproj', ...extra } }) + '\n'
    const question = (text) => JSON.stringify({
      type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'text', text }] },
    }) + '\n'
    const older = new Date(csOld.getTime() - 3_600_000)
    const page1 = path.join(chainDir('01'), `rollout-2026-12-01T10-00-00-${chainId}.jsonl`)
    const page1z = `${page1}.zst`
    const page2 = path.join(chainDir('03'), `rollout-2026-12-03T09-00-00-${chainId}_${pageId}.jsonl`)
    const subagent = path.join(chainDir('01'), `rollout-2026-12-01T10-05-00-${subId}.jsonl`)
    for (const file of [page1, page2, subagent]) await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(page1, meta(chainId) + question('分页会话首页提问'))
    await fsp.utimes(page1, older, older)
    // 同一页的压缩形态较新：它是 primary
    await fsp.writeFile(page1z, makeZstd(meta(chainId) + question('分页会话首页提问')))
    await fsp.utimes(page1z, csOld, csOld)
    await fsp.writeFile(page2, meta(chainId, { history_mode: 'paginated' }) + question('第二页'))
    await fsp.utimes(page2, csOld, csOld)
    await fsp.writeFile(subagent, meta(subId, { thread_source: 'subagent' }) + question('子代理'))
    await fsp.utimes(subagent, csOld, csOld)
    await fsp.appendFile(fx.codexIndex, JSON.stringify({ id: chainId, thread_name: '分页线程名' }) + '\n')
    const chainFiles = [page1, page1z, page2]
    const touches = (item, files) => files.some((file) => (item.paths || []).includes(file))

    const invChain = await engineJson(args(['inventory', '--json', '--all', '--force']))
    const codexRows = itemsOf(invChain).filter(({ item }) => item.source === 'codex').map(({ item }) => item)
    const chainItem = codexRows.find((item) => touches(item, chainFiles))
    check('Codex 分页链在清单里是一条会话（首页 / 首页的 .zst / 第二页）',
      Boolean(chainItem) && codexRows.filter((item) => touches(item, chainFiles)).length === 1,
      JSON.stringify(codexRows.map((i) => i.paths)))
    check('Codex 分页链：paths 覆盖全部分页的两种形态，较新的形态作 primary',
      chainItem?.paths.length === 3 && chainItem?.primary === page1z, JSON.stringify(chainItem?.paths))
    check('Codex 分页链：标题取索引里的 thread 名（按 thread id 命中）', chainItem?.title === '分页线程名', chainItem?.title)
    check('Codex 分页链：cwd 取自首页', chainItem?.cwd === '/tmp/work/chainproj', chainItem?.cwd)
    check('Codex 子代理 rollout 默认不可选（归 subagent 一类）',
      codexRows.filter((item) => touches(item, [subagent])).every((item) => item.kind === 'subagent' && item.selectable === false),
      JSON.stringify(codexRows.filter((item) => touches(item, [subagent])).map((item) => [item.kind, item.selectable])))
    if (chainItem) {
      // 旧口径的保护标记（按"每个文件一个 id"的版本存的）：id 换了口径后保护仍要生效，
      // 并且能从界面解除（protect --off 一并移除旧 id）。首页明文路径本身就是现在的
      // id（identity = 首页去掉 .zst 的路径），所以拿首页 .zst 那一份的旧 id 来验证。
      const legacyId = stableId('codex', page1z)
      await engineJson(args(['protect', '--ids', legacyId, '--json']))
      const invGuarded = await engineJson(args(['inventory', '--json', '--all', '--force', '--include-indexed']))
      const guardedRow = itemsOf(invGuarded).find(({ item }) => item.source === 'codex' && touches(item, chainFiles))?.item
      check('旧口径的保护标记仍生效：清单里标为受保护、不可选',
        guardedRow?.flags.includes('protected') === true && guardedRow?.selectable === false, JSON.stringify(guardedRow?.flags))
      await fsp.writeFile(selectionFile, JSON.stringify({ ids: [chainItem.id] }))
      await expectFailureContaining('受保护的分页链拒绝清理',
        ['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all', '--force', '--include-indexed'], '不可清理')
      check('被拒绝的清理没有动任何分页文件', (await Promise.all(chainFiles.map(exists))).every(Boolean))
      const unprotect = await engineJson(args(['protect', '--ids', chainItem.id, '--off', '--json']))
      check('取消保护时旧口径的 id 一并移除', !unprotect.protectedIds.includes(legacyId) && unprotect.changed === 1,
        JSON.stringify(unprotect.protectedIds))
    }
    if (chainItem) {
      await fsp.writeFile(selectionFile, JSON.stringify({ ids: [chainItem.id] }))
      const chainClean = await engineJson(args(['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all', '--force', '--include-indexed']))
      check('Codex 分页链按一个会话移入隔离区', chainClean.quarantined === 1, JSON.stringify(chainClean))
      const left = (await Promise.all(chainFiles.map(exists))).filter(Boolean)
      check('Codex 分页链：全部 3 个文件都从原位移走，没有残留分页', left.length === 0, JSON.stringify(left))
      check('Codex 分页链：索引里的 thread 条目联动删除',
        !(await fsp.readFile(fx.codexIndex, 'utf8')).includes(chainId))
      check('Codex 子代理文件不受影响（未选中）', await exists(subagent))
      const invAfter = await engineJson(args(['inventory', '--json', '--all', '--force']))
      check('Codex 分页链：清理后复扫没有残留的"缺页"会话',
        !itemsOf(invAfter).some(({ item }) => item.source === 'codex' && touches(item, chainFiles)))
      // 活动日志的条目清单：文件会话显示会话标题，不是来源名。
      const logAfterChain = await engineJson(args(['log', '--limit', '5', '--json']))
      const chainEntry = logAfterChain.entries.find((e) => e.action === 'clean' && (e.items || []).some((i) => i.path === page1z))
      check('活动日志里文件会话的标题是会话标题（不是来源名）',
        chainEntry?.items.find((i) => i.path === page1z)?.title === '分页线程名', JSON.stringify(chainEntry?.items))
      const chainRestore = await engineJson(args(['restore', '--batch', chainClean.batchId, '--json']))
      check('Codex 分页链：恢复后 3 个文件整链回到原位', chainRestore.restored === 1
        && (await Promise.all(chainFiles.map(exists))).every(Boolean), JSON.stringify(chainRestore))
    }
    // 子代理 rollout：勾选「包含子代理」后列出、可清理（与 Claude 的 agent-*.jsonl 同口径）。
    const invSub = await engineJson(args(['inventory', '--json', '--all', '--force', '--include-subagents', '--include-indexed']))
    const subRow = itemsOf(invSub).find(({ item }) => item.source === 'codex' && touches(item, [subagent]))?.item
    check('Codex 子代理 rollout 勾选「包含子代理」后列出，归 subagent 一类',
      subRow?.kind === 'subagent' && subRow?.selectable === true, JSON.stringify(subRow && [subRow.kind, subRow.selectable]))
    if (subRow) {
      await fsp.writeFile(selectionFile, JSON.stringify({ ids: [subRow.id] }))
      const subClean = await engineJson(args(['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all', '--force',
        '--include-subagents', '--include-indexed']))
      check('Codex 子代理 rollout 可清理', subClean.quarantined === 1 && !(await exists(subagent)), JSON.stringify(subClean))
      const subRestore = await engineJson(args(['restore', '--batch', subClean.batchId, '--json']))
      check('Codex 子代理 rollout 恢复回原位', subRestore.restored === 1 && await exists(subagent), JSON.stringify(subRestore))
    }

    // Qwen：同会话的双 slug 副本合并成一条；两份一起清理、一起恢复。
    const qid = 'c0ffee00-1111-4222-8333-444455556666'
    const qwenRoot = path.join(home, '.qwenworkcn', 'projects')
    const qwenTemp = path.join(home, '.qwenworkcn', 'work', 'tmp')
    const qwenText = [
      JSON.stringify({ type: 'workspace-directories', directories: [qwenTemp, '/tmp/work/qwenproj'] }),
      JSON.stringify({
        type: 'user', sessionId: qid, cwd: qwenTemp, humanInput: { text: '千问的真实提问' },
        message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>注入的上下文</system-reminder>' }] },
      }),
    ].join('\n') + '\n'
    const qA = path.join(qwenRoot, '-sessions-abc-mnt', `${qid}.jsonl`)
    const qB = path.join(qwenRoot, '-tmp-work-qwenproj', `${qid}.jsonl`)
    const qStray = path.join(qwenRoot, '-tmp-work-qwenproj', 'stray.jsonl')
    for (const file of [qA, qB, qStray]) {
      await fsp.mkdir(path.dirname(file), { recursive: true })
      await fsp.writeFile(file, qwenText)
    }
    await fsp.utimes(qA, older, older)
    await fsp.utimes(qB, csOld, csOld)
    await fsp.utimes(qStray, csOld, csOld)
    const invQwen = await engineJson(args(['inventory', '--json', '--all', '--force']))
    const qwenRows = itemsOf(invQwen).filter(({ item }) => item.source === 'qwen').map(({ item }) => item)
    const qItem = qwenRows[0]
    check('Qwen：双 slug 副本合并成一条会话（较新的作 primary），异构转写不列出',
      qwenRows.length === 1 && qItem?.paths.length === 2 && qItem?.primary === qB, JSON.stringify(qwenRows.map((i) => i.paths)))
    check('Qwen：标题取 humanInput.text（不是注入块）', qItem?.title === '千问的真实提问', qItem?.title)
    check('Qwen：项目 / cwd 取真实工作目录（不是 .qwenworkcn 临时工作区，也不是 slug）',
      qItem?.cwd === '/tmp/work/qwenproj' && qItem?.project === 'qwenproj', JSON.stringify([qItem?.cwd, qItem?.project]))
    if (qItem) {
      await fsp.writeFile(selectionFile, JSON.stringify({ ids: [qItem.id] }))
      const qClean = await engineJson(args(['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all', '--force']))
      check('Qwen：一次清理搬走两份副本', qClean.quarantined === 1 && !(await exists(qA)) && !(await exists(qB)), JSON.stringify(qClean))
      check('Qwen：异构转写不受影响', await exists(qStray))
      const qRestore = await engineJson(args(['restore', '--batch', qClean.batchId, '--json']))
      check('Qwen：恢复后两份副本都回到原位', qRestore.restored === 1 && await exists(qA) && await exists(qB), JSON.stringify(qRestore))
    }
    // 清掉这次循环产生的批次清单，保持后续批次断言成立
    await engineJson(args(['purge', '--older-than', '0', '--apply', '--yes', '--json']))
  }

  // TeleAgent XDG_DATA_HOME 回退（上游 0.26.9 路径口径）
  const xdgTele = path.join(home, 'xdg-data', 'TeleAgent', 'users', 'acct1')
  await fsp.mkdir(xdgTele, { recursive: true })
  {
    const tdb = new DatabaseSync(path.join(xdgTele, 'teleagent.db'))
    tdb.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT); CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)')
    const tOld = Date.now() - 50 * 86_400_000
    tdb.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('ta-xdg', 'XDG TeleAgent 会话', '/tmp/w', tOld, tOld, null)
    tdb.prepare('INSERT INTO message VALUES (?,?,?)').run('ta-xdg-m', 'ta-xdg', '{}')
    tdb.close()
  }
  const { stdout: invXdgOut } = await execFileAsync(process.execPath,
    [engine, 'inventory', '--json', '--all', '--force', '--home', home],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      env: childEnv({ XDG_DATA_HOME: path.join(home, 'xdg-data') }) })
  const invXdg = JSON.parse(invXdgOut)
  const taXdg = invXdg.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts)).filter((i) => i.source === 'teleagent')
  check('TeleAgent XDG_DATA_HOME 回退生效', taXdg.some((i) => i.dbSessionId === 'ta-xdg'), JSON.stringify(taXdg.map((i) => i.dbSessionId)))
  // TELEAGENT_HOME 优先级仍最高（同时设置时认 TELEAGENT_HOME，XDG 根下会话不可见）
  const teHome = path.join(home, 'te-home')
  await fsp.mkdir(path.join(teHome, 'users'), { recursive: true })
  const { stdout: invTeOut } = await execFileAsync(process.execPath,
    [engine, 'inventory', '--json', '--all', '--force', '--home', home],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      env: childEnv({ TELEAGENT_HOME: teHome, XDG_DATA_HOME: path.join(home, 'xdg-data') }) })
  const invTe = JSON.parse(invTeOut)
  const taTe = invTe.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts)).filter((i) => i.source === 'teleagent')
  check('TELEAGENT_HOME 优先于 XDG_DATA_HOME', taTe.length === 0, JSON.stringify(taTe.map((i) => i.dbSessionId)))

  // ── 13. ZCode 任务台账（tasks-index.sqlite）────────────────────────────────
  console.log('\n[13] zcode-tasks 任务台账')
  const tasksDb = path.join(home, '.zcode', 'v2', 'tasks-index.sqlite')
  await fsp.mkdir(path.dirname(tasksDb), { recursive: true })
  const tidx = new DatabaseSync(tasksDb)
  tidx.exec(`
    CREATE TABLE tasks (task_id TEXT PRIMARY KEY, title TEXT, workspace_key TEXT,
      workspace_path TEXT, created_at TEXT, updated_at TEXT, task_status TEXT,
      archived INTEGER, deleted INTEGER);
    CREATE TABLE task_purge (session_id TEXT, root_id TEXT, operation_id TEXT);
    CREATE TABLE task_group_members (group_id TEXT, task_id TEXT);
  `)
  const tOld = new Date(Date.now() - 50 * 86_400_000).toISOString()
  tidx.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('zt1', 'ZCode 任务一', '/tmp/w', '/tmp/w', tOld, tOld, 0, 0, 0)
  tidx.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('zt2', 'ZCode 任务二', '/tmp/w', '/tmp/w', tOld, tOld, 0, 0, 0)
  // 与 db.sqlite 会话同 id 的任务行（双向同步回归）
  tidx.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('sess-old', '镜像任务', '/tmp/w', '/tmp/w', tOld, tOld, 0, 0, 0)
  tidx.prepare('INSERT INTO task_group_members VALUES (?, ?)').run('g1', 'zt1')
  tidx.prepare('INSERT INTO task_purge VALUES (?, ?, ?)').run('keeper', 'r', 'op')
  tidx.close()

  const invZt = await engineJson(args(['inventory', '--json', '--all', '--force']))
  const ztItems = itemsOf(invZt).filter(({ item }) => item.source === 'zcode-tasks' && item.kind === 'db-session')
  const ztMap = new Map(ztItems.map(({ item }) => [item.dbSessionId, item]))
  check('ZCode 任务台账展开（deleted=0 的任务）', ztMap.has('zt1') && ztMap.has('zt2') && ztMap.has('sess-old'),
    JSON.stringify([...ztMap.keys()]))
  check('ZCode 任务台账标题正确', ztMap.get('zt1')?.title === 'ZCode 任务一')

  // 清理 zt1（无 CLI 镜像）→ tasks 行删除 + 引用清理 + task_purge 保留
  await fsp.writeFile(path.join(home, 'sel-zt.json'), JSON.stringify({ ids: [ztMap.get('zt1').id] }))
  const ztClean = await engineJson(args(['clean', '--selection', path.join(home, 'sel-zt.json'), '--json', '--apply', '--yes', '--all', '--force']))
  check('ZCode 任务库内删除', ztClean.dbDeleted === 1, JSON.stringify(ztClean))
  const ztDb = new DatabaseSync(tasksDb)
  const zt1Gone = !ztDb.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get('zt1')
  const refGone = !ztDb.prepare('SELECT task_id FROM task_group_members WHERE task_id = ?').get('zt1')
  const purgeKept = ztDb.prepare('SELECT COUNT(*) AS n FROM task_purge').get().n
  ztDb.close()
  check('ZCode tasks 行已删除', zt1Gone)
  check('引用表（task_group_members）同步清理', refGone)
  check('保护表 task_purge 未被触碰', purgeKept === 1, String(purgeKept))

  // 双向同步：重建 CLI db.sqlite（步骤 [11] 已损坏），清理 zcode-tasks 任务
  // （task_id = CLI 会话 id）→ db.sqlite 会话同步删除 + tasks-index 镜像行同步删除
  await fsp.rm(fx.zcodeDb, { force: true }).catch(() => {})
  const cdb = new DatabaseSync(fx.zcodeDb)
  cdb.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT);
    CREATE TABLE zcode_database_identity (id TEXT);`)
  cdb.prepare('INSERT INTO session VALUES (?, ?)').run('sess-old', '旧库内会话')
  cdb.close()
  await fsp.writeFile(path.join(home, 'sel-mirror.json'), JSON.stringify({ ids: [dbItem.id] }))
  const mirrorClean = await engineJson(args(['clean', '--selection', path.join(home, 'sel-mirror.json'), '--json', '--apply', '--yes', '--all', '--force']))
  check('CLI 会话清理（双向同步前提）', mirrorClean.dbDeleted === 1, JSON.stringify(mirrorClean))
  const ztDb2 = new DatabaseSync(tasksDb)
  const mirrorGone = !ztDb2.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get('sess-old')
  ztDb2.close()
  check('CLI 会话删除后 tasks-index 镜像行同步删除', mirrorGone)

  // ── 15. DSH zstd 压缩日志标题（上游 0.26.9 口径：标题取 session/title 事件）──
  console.log('\n[15] DSH zstd 标题解析')
  const dshSess = path.join(home, '.dsh', 'sessions', '--Users-tmp-dshproj--', 'session-abc-123')
  await fsp.mkdir(dshSess, { recursive: true })
  const dshLog = [
    JSON.stringify({ cwd: '/tmp/dshproj' }),
    JSON.stringify({ type: 'session/title', data: { title: 'DSH 真实标题' } }),
    JSON.stringify({ type: 'user/message', data: { content: [{ type: 'text', text: 'DSH 首问' }] } }),
  ].join('\n') + '\n'
  await fsp.writeFile(path.join(dshSess, 'session.v4.jsonl.zstd'), makeZstd(dshLog))
  const dshPast = new Date(Date.now() - 2 * 3_600_000)
  await fsp.utimes(path.join(dshSess, 'session.v4.jsonl.zstd'), dshPast, dshPast)
  const invDsh = await engineJson(args(['inventory', '--json', '--all', '--force']))
  const dshItem = itemsOf(invDsh).find(({ item }) => item.source === 'dsh' && item.title === 'DSH 真实标题')?.item
  check('DSH zstd 日志标题解析（session/title 事件）', Boolean(dshItem),
    JSON.stringify(itemsOf(invDsh).filter(({ item }) => item.source === 'dsh').map(({ item }) => item.title)))
  check('DSH cwd 解析', dshItem?.cwd === '/tmp/dshproj', dshItem?.cwd)

  // ── 16. 保护清单 / 预览 / 统计 / 备份保留裁剪 ─────────────────────────────
  console.log('\n[16] 保护 / 预览 / 统计 / 备份保留')
  // claude 在第 [2] 步被清理、第 [4] 步恢复过；此处用其当前 id（重新扫描）
  const invProt = await engineJson(args(['inventory', '--json', '--all', '--force']))
  const claudeNow = itemsOf(invProt).find(({ item }) => item.source === 'claude' && item.kind === 'session')?.item
  if (claudeNow) {
    await engineJson(args(['protect', '--ids', claudeNow.id, '--json']))
    const invP1 = await engineJson(args(['inventory', '--json', '--all', '--force']))
    const itemP = itemsOf(invP1).find(({ item }) => item.id === claudeNow.id)?.item
    check('保护后条目不可选', itemP?.selectable === false, JSON.stringify(itemP?.flags))
    await fsp.writeFile(selectionFile, JSON.stringify({ ids: [claudeNow.id] }))
    await execFileAsync(process.execPath,
      [engine, 'clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all', '--force', '--home', home], { env: childEnv() })
      .then(() => check('清理受保护会话被硬拒绝', false))
      .catch((e) => check('清理受保护会话被硬拒绝', String(e.stderr).includes('受保护')))
    const unProt = await engineJson(args(['protect', '--ids', claudeNow.id, '--off', '--json']))
    check('取消保护生效', !unProt.protectedIds.includes(claudeNow.id))
    const pv = await engineJson(args(['preview', '--id', claudeNow.id, '--json']))
    check('preview 返回消息列表', Array.isArray(pv.messages) && pv.messages.length >= 1, JSON.stringify(pv.messages?.slice(0, 1)))
  }
  const stats = await engineJson(args(['stats', '--json']))
  check('stats 聚合 cleanRuns >= 3', (stats.totals?.cleanRuns ?? 0) >= 3, JSON.stringify(stats.totals))
  check('stats 按来源聚合含 claude', stats.bySource?.some((s) => s.source === 'claude') === true)
  check('stats 按月聚合非空', (stats.byMonth?.length ?? 0) >= 1)
  {
    // 备份保留：预置 5 个超期快照目录，backupKeep=2，触发一次清理后应裁到 <=2
    const bak = path.join(home, '.agent-session-cleaner', 'db-backups')
    for (let i = 1; i <= 5; i++) {
      const d = path.join(bak, `2026-09-0${i}T00-00-00-000Z-zz${i}`)
      await fsp.mkdir(d, { recursive: true })
      await fsp.copyFile(fx.zcodeDb, path.join(d, 'opencode.db')).catch(() => {})
      const t = new Date(Date.now() - 3 * 86_400_000)
      await fsp.utimes(d, t, t).catch(() => {})
    }
    await engineJson(args(['settings', '--backup-keep', '2', '--json']))
    // [13] 已删除 sess-old 并损坏/重建过 db.sqlite：此处重建一个含 sess-old 的库
    const zdb16 = path.join(home, '.zcode', 'cli', 'db', 'db.sqlite')
    await fsp.mkdir(path.dirname(zdb16), { recursive: true })
    await fsp.rm(zdb16, { force: true })
    const zdbW = new DatabaseSync(zdb16)
    zdbW.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT); CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)')
    const zOld = Date.now() - 50 * 86_400_000
    zdbW.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('sess-old', '旧库内会话', '/tmp/w', zOld, zOld, null)
    zdbW.prepare('INSERT INTO message VALUES (?,?,?)').run('m-old', 'sess-old', '{}')
    zdbW.close()
    const invKeep = await engineJson(args(['inventory', '--json', '--all', '--force']))
    const keepItem = itemsOf(invKeep).find(({ item }) => item.kind === 'db-session' && item.source === 'zcode' && item.dbSessionId === 'sess-old')?.item
    if (keepItem) {
      await fsp.writeFile(selectionFile, JSON.stringify({ ids: [keepItem.id] }))
      await engineJson(args(['clean', '--selection', selectionFile, '--json', '--apply', '--yes', '--all', '--force']))
    }
    const stamps = [...await fsp.readdir(bak, { withFileTypes: true })].filter((e) => e.isDirectory()).map((e) => e.name)
    check('备份保留裁剪：超期旧快照全部清除', !stamps.some((name) => name.startsWith('2026-09-')), stamps.join(','))
    check('备份保留裁剪：今日快照保留', stamps.length >= 1, stamps.join(','))
  }

  // ── 14. 上游同步 0.26.8：jcode 新来源 + CodeArts 子代理跳过 ────────────────
  console.log('\n[14] 上游同步 0.26.8：jcode / CodeArts')

  // jcode：~/.jcode/sessions/session_*.json 单文件快照；.bak / coord.json / req.json 不认领
  const jcodeDir = path.join(home, '.jcode', 'sessions')
  await fsp.mkdir(jcodeDir, { recursive: true })
  await fsp.writeFile(path.join(jcodeDir, 'session_jc1.json'), JSON.stringify({
    id: 'jc-real-id', title: 'jcode 快照标题', short_name: '短名', working_dir: '/tmp/work/jproj',
    messages: [
      { role: 'user', display_role: 'user', content: [{ type: 'text', text: 'jcode 提问' }] },
      { role: 'user', display_role: 'system', content: [{ type: 'text', text: '<system-reminder>注入</system-reminder>' }] },
    ],
  }))
  await fsp.writeFile(path.join(jcodeDir, 'session_jc1.json.bak'), '{ broken backup }')
  await fsp.writeFile(path.join(jcodeDir, 'coord.json'), '{}')
  await fsp.writeFile(path.join(jcodeDir, 'req.json'), '{}')
  const jcodeOld = new Date(Date.now() - 40 * 86_400_000)
  await fsp.utimes(path.join(jcodeDir, 'session_jc1.json'), jcodeOld, jcodeOld)
  const invJc = await engineJson(args(['inventory', '--json', '--all', '--force']))
  const jcItems = itemsOf(invJc).filter(({ item }) => item.source === 'jcode')
  const jcItem = jcItems.map(({ item }) => item)[0]
  check('jcode 会话被发现（.bak/coord/req 不认领）', jcItems.length === 1, String(jcItems.length))
  check('jcode 标题取 title 字段', jcItem?.title === 'jcode 快照标题', jcItem?.title)
  check('jcode cwd 取 working_dir', jcItem?.cwd === '/tmp/work/jproj', jcItem?.cwd)
  check('jcode sessionId 取快照 id', jcItem?.sessionId === 'jc-real-id', jcItem?.sessionId)
  if (jcItem) {
    await fsp.writeFile(path.join(home, 'sel-jc.json'), JSON.stringify({ ids: [jcItem.id] }))
    const jcClean = await engineJson(args(['clean', '--selection', path.join(home, 'sel-jc.json'), '--json', '--apply', '--yes', '--all']))
    check('jcode 会话可隔离', jcClean.quarantined === 1, JSON.stringify(jcClean))
    const jcRestore = await engineJson(args(['restore', '--last', '--json']))
    check('jcode 会话可恢复', jcRestore.restored === 1 && await exists(path.join(jcodeDir, 'session_jc1.json')))
  }

  // CodeArts：桶布局两层下钻 + 子代理跳过（meta.parent.id / metadata.subagent）
  const caBucket = path.join(home, '.codearts', 'kernel', 'sessions', '20261120-abc123')
  await fsp.mkdir(caBucket, { recursive: true })
  const caMain = path.join(caBucket, '11111111-2222-3333-4444-555555555555')
  await fsp.mkdir(caMain, { recursive: true })
  await fsp.writeFile(path.join(caMain, 'history.jsonl'), JSON.stringify({ role: 'user', content: '主会话正文' }) + '\n')
  await fsp.writeFile(path.join(caMain, 'meta.json'), JSON.stringify({ id: 'ca-main', title: 'CodeArts 主会话', directory: '/tmp/work/caproj' }))
  const caSub = path.join(caBucket, '66666666-7777-8888-9999-000000000000')
  await fsp.mkdir(caSub, { recursive: true })
  await fsp.writeFile(path.join(caSub, 'history.jsonl'), JSON.stringify({ role: 'user', content: '子代理正文' }) + '\n')
  await fsp.writeFile(path.join(caSub, 'meta.json'), JSON.stringify({ id: 'ca-sub', title: '子代理线程', parent: { id: 'ca-main', at_message_index: 3 } }))
  const caSub2 = path.join(caBucket, '99999999-8888-7777-6666-555555555555')
  await fsp.mkdir(caSub2, { recursive: true })
  await fsp.writeFile(path.join(caSub2, 'history.jsonl'), JSON.stringify({ role: 'user', content: '子代理正文2' }) + '\n')
  await fsp.writeFile(path.join(caSub2, 'meta.json'), JSON.stringify({ id: 'ca-sub2', title: '子代理线程2', metadata: { subagent: true } }))
  const invCa = await engineJson(args(['inventory', '--json', '--all', '--force']))
  const caItems = itemsOf(invCa).filter(({ item }) => item.source === 'codearts').map(({ item }) => item)
  check('CodeArts 桶布局会话被发现', caItems.some((i) => i.title === 'CodeArts 主会话'), JSON.stringify(caItems.map((i) => i.title)))
  check('CodeArts 标题/cwd 来自 meta.json', caItems.some((i) => i.cwd === '/tmp/work/caproj'))
  check('CodeArts 子代理跳过（parent.id）', !caItems.some((i) => i.title === '子代理线程'))
  check('CodeArts 子代理跳过（metadata.subagent）', !caItems.some((i) => i.title === '子代理线程2'))

  // ── 17. 清理原子性：任何一步失败都不得留下半完成状态 ──────────────────────
  console.log('\n[17] 清理原子性（索引失败 / 多库预检 / 事务中途失败）')
  const select = async (ids, name) => {
    const file = path.join(home, name)
    await fsp.writeFile(file, JSON.stringify({ ids }))
    return file
  }
  const count = (file, sql, ...params) => {
    const d = new DatabaseSync(file)
    try { return Number(Object.values(d.prepare(sql).get(...params))[0]) } finally { d.close() }
  }
  const newOpencodeDb = async (file, sessions) => {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const d = new DatabaseSync(file)
    d.exec('CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT); CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)')
    for (const [id, title, pad] of sessions) {
      const t = Date.now() - 40 * 86_400_000
      d.prepare('INSERT OR REPLACE INTO session VALUES (?,?,?,?,?,?)').run(id, title, '/tmp/w', t, t, null)
      d.prepare('INSERT OR REPLACE INTO message VALUES (?,?,?)').run(`m-${id}`, id, JSON.stringify({ role: 'user', content: 'x'.repeat(pad ?? 10) }))
    }
    d.close()
  }
  const aged = new Date(Date.now() - 2 * 3_600_000)
  const ocDb = path.join(home, '.local', 'share', 'opencode', 'opencode.db')
  const mimoDb = path.join(home, '.local', 'share', 'mimocode', 'mimocode.db')
  await newOpencodeDb(ocDb, [['oc-a', 'opencode 会话', 200 * 1024]])
  await newOpencodeDb(mimoDb, [['mimo-a', 'mimocode 会话']])
  const claudeA = path.join(path.dirname(fx.claudeFile), 'aaa17.jsonl')
  await fsp.writeFile(claudeA, JSON.stringify({ type: 'user', sessionId: 'aaa17', message: { role: 'user', content: 'claude 17' } }) + '\n')
  await fsp.utimes(claudeA, aged, aged)
  const clineDir = path.join(home, '.cline', 'data', 'sessions', 'cl-1')
  await fsp.mkdir(clineDir, { recursive: true })
  const clineMsg = path.join(clineDir, 'cl-1.messages.json')
  await fsp.writeFile(clineMsg, JSON.stringify([{ role: 'user', content: 'cline 任务' }]))
  await fsp.utimes(clineMsg, aged, aged)
  await fsp.utimes(clineDir, aged, aged)
  const clineIndex = path.join(home, '.cline', 'data', 'db', 'sessions.db')
  await fsp.mkdir(path.dirname(clineIndex), { recursive: true })
  await fsp.writeFile(clineIndex, 'not a sqlite file at all')
  {
    const inv17 = await engineJson(args(['inventory', '--json', '--all', '--include-indexed']))
    const itemOf = (predicate) => itemsOf(inv17).find(({ item }) => predicate(item))?.item
    const clItem = itemOf((i) => i.source === 'cline')
    const ocItem = itemOf((i) => i.source === 'opencode' && i.dbSessionId === 'oc-a')
    const mimoItem = itemOf((i) => i.source === 'mimocode' && i.dbSessionId === 'mimo-a')
    const claudeItem = itemOf((i) => i.primary === claudeA)
    check('[17] 夹具会话全部被发现', Boolean(clItem && ocItem && mimoItem && claudeItem))
    const batchesBefore = (await engineJson(args(['batches', '--json']))).length

    // (a) Cline 索引库损坏：此前索引同步排在库内删除之后，报"失败"时库内会话已被删除。
    await expectFailureContaining('(a) Cline 索引库损坏时清理被拒绝且说明原因',
      ['clean', '--selection', await select([clItem.id, ocItem.id], 'sel-17a.json'), '--json', '--apply', '--yes', '--all', '--include-indexed'],
      'Cline 索引库无法读取')
    check('(a) Cline 会话文件仍在原位', await exists(clineMsg))
    check('(a) 同批的库内会话未被删除', count(ocDb, 'SELECT COUNT(*) FROM session WHERE id = ?', 'oc-a') === 1)
    check('(a) 不残留空批次', (await engineJson(args(['batches', '--json']))).length === batchesBefore)

    // (b) 多库批次里有一个库只读：预检必须在动任何文件之前拒绝（此前第一个库
    //     已提交删除、文件已回滚，报错却写"未做任何修改"）。
    await fsp.chmod(mimoDb, 0o444)
    await expectFailureContaining('(b) 只读库在预检阶段被拒绝',
      ['clean', '--selection', await select([claudeItem.id, ocItem.id, mimoItem.id], 'sel-17b.json'), '--json', '--apply', '--yes', '--all'],
      '只读')
    await fsp.chmod(mimoDb, 0o644)
    check('(b) 同批文件会话未被隔离', await exists(claudeA))
    check('(b) 同批库内会话未被删除', count(ocDb, 'SELECT COUNT(*) FROM session WHERE id = ?', 'oc-a') === 1)
    check('(b) 不残留空批次', (await engineJson(args(['batches', '--json']))).length === batchesBefore)

    // (c) 预检通过、第二个库在事务中途才失败（触发器拦截）：第一个库的删除已
    //     提交——必须从它刚生成的备份自动撤销，并把结果如实写进错误信息。
    {
      const d = new DatabaseSync(mimoDb)
      d.exec("CREATE TRIGGER block_delete BEFORE DELETE ON message BEGIN SELECT RAISE(ABORT, 'blocked by trigger'); END")
      d.close()
      let message = ''
      try {
        await engineJson(args(['clean', '--selection', await select([claudeItem.id, ocItem.id, mimoItem.id], 'sel-17c.json'),
          '--json', '--apply', '--yes', '--all']))
        check('(c) 事务中途失败必须报错', false, '命令意外成功')
      } catch (e) {
        message = String(e.stderr || e.message || '')
      }
      check('(c) 错误信息如实说明已完全撤销', message.includes('已完全撤销'), message.split('\n').filter((l) => l.startsWith('错误')).join(' ').slice(0, 200))
      check('(c) 文件会话已搬回原位', await exists(claudeA))
      check('(c) 已提交的库内删除已自动撤销', count(ocDb, 'SELECT COUNT(*) FROM session WHERE id = ?', 'oc-a') === 1)
      check('(c) 失败库自身保持原样', count(mimoDb, 'SELECT COUNT(*) FROM session WHERE id = ?', 'mimo-a') === 1)
      check('(c) 不残留空批次', (await engineJson(args(['batches', '--json']))).length === batchesBefore)
      const d2 = new DatabaseSync(mimoDb)
      d2.exec('DROP TRIGGER block_delete')
      d2.close()
    }
  }

  // ── 18. 恢复最近清理 = 只撤销最近那一次清理 ───────────────────────────────
  console.log('\n[18] 恢复最近清理的精确性')
  {
    const inv18 = await engineJson(args(['inventory', '--json', '--all']))
    const itemOf = (predicate) => itemsOf(inv18).find(({ item }) => predicate(item))?.item
    const claudeItem = itemOf((i) => i.primary === claudeA)
    const ocItem = itemOf((i) => i.source === 'opencode' && i.dbSessionId === 'oc-a')
    // 清理 #1：仅文件；清理 #2：仅库内
    const c1 = await engineJson(args(['clean', '--selection', await select([claudeItem.id], 'sel-18a.json'), '--json', '--apply', '--yes', '--all']))
    const c2 = await engineJson(args(['clean', '--selection', await select([ocItem.id], 'sel-18b.json'), '--json', '--apply', '--yes', '--all']))
    check('[18] 两次清理各自成功', c1.quarantined === 1 && c2.dbDeleted === 1, JSON.stringify([c1, c2]))
    const last = await engineJson(args(['restore', '--last', '--json']))
    check('最近一次清理（仅库内）：库内会话补回', last.dbRestored === 1, JSON.stringify(last))
    check('最近一次清理没有文件批次：不恢复更早的文件批次', last.restored === 0 && !(await exists(claudeA)), JSON.stringify(last))
    check('补回的库内会话内容完整', count(ocDb, 'SELECT COUNT(*) FROM message WHERE session_id = ?', 'oc-a') === 1)
    const again = await engineJson(args(['restore', '--last', '--json']))
    check('重复执行是幂等的（不报错、不重复恢复）', again.restored === 0 && again.dbRestored === 0, JSON.stringify(again))
    // 恢复那个更早的文件批次：只恢复文件，不动库
    const batchOfFiles = (await engineJson(args(['batches', '--json']))).find((b) => b.items.some((i) => i.primary === claudeA))
    const r2 = await engineJson(args(['restore', '--batch', batchOfFiles.batchId, '--json']))
    check('恢复文件批次：文件回原位、库内不受影响', r2.restored === 1 && r2.dbRestored === 0 && await exists(claudeA), JSON.stringify(r2))
  }

  // ── 19. 应用升级库结构后，旧备份仍可恢复 ──────────────────────────────────
  console.log('\n[19] 库结构升级后的备份恢复')
  {
    await newOpencodeDb(ocDb, [['sd-a', '结构漂移会话']])
    const inv19 = await engineJson(args(['inventory', '--json', '--all']))
    const sdItem = itemsOf(inv19).find(({ item }) => item.source === 'opencode' && item.dbSessionId === 'sd-a')?.item
    const c = await engineJson(args(['clean', '--selection', await select([sdItem.id], 'sel-19.json'), '--json', '--apply', '--yes', '--all']))
    check('[19] 库内删除成功并生成备份', c.dbDeleted === 1 && c.backups.length === 1, JSON.stringify(c))
    // 模拟应用升级：给两张表各加一列（`SELECT *` 式恢复会因列数不符整体失败）
    const d = new DatabaseSync(ocDb)
    d.exec('ALTER TABLE session ADD COLUMN extra TEXT; ALTER TABLE message ADD COLUMN extra2 TEXT')
    d.close()
    const r = await engineJson(args(['restore-db', '--file', c.backups[0], '--json']))
    check('结构升级后旧备份仍可恢复', r.restored === 1, JSON.stringify(r))
    check('恢复出的会话数据完整', count(ocDb, 'SELECT COUNT(*) FROM message WHERE session_id = ?', 'sd-a') === 1)
    check('新增列保持默认值（不被旧快照覆盖）',
      (() => { const q = new DatabaseSync(ocDb); try { return q.prepare('SELECT extra FROM session WHERE id = ?').get('sd-a')?.extra === null } finally { q.close() } })())
  }

  // ── 20. Continue 大会话（>1MB）清理后索引同步 ───────────────────────────────
  console.log('\n[20] Continue 大会话索引同步')
  {
    const contDir = path.join(home, '.continue', 'sessions')
    await fsp.mkdir(contDir, { recursive: true })
    const bigFile = path.join(contDir, 'cont-big.json')
    // 此前只读 1MB 头部解析 sessionId：大会话的头部被截断、必然 parse 失败，
    // 索引同步计划根本不会生成，sessions.json 里的条目永久残留。
    await fsp.writeFile(bigFile, JSON.stringify({
      sessionId: 'cont-big', title: 'Continue 大会话', workspaceDirectory: '/tmp/w',
      history: [{ message: { role: 'user', content: 'x'.repeat(1.5 * 1024 * 1024) } }],
    }))
    const contIndex = path.join(contDir, 'sessions.json')
    await fsp.writeFile(contIndex, JSON.stringify([{ sessionId: 'cont-big', title: 'Continue 大会话' }, { sessionId: 'cont-keep', title: '保留' }]))
    await fsp.utimes(bigFile, aged, aged)
    await fsp.utimes(contIndex, aged, aged)
    const inv20 = await engineJson(args(['inventory', '--json', '--all', '--include-indexed']))
    const contItem = itemsOf(inv20).find(({ item }) => item.source === 'continue' && item.sessionId === 'cont-big')?.item
    check('[20] Continue 大会话被发现', Boolean(contItem), JSON.stringify(contItem))
    if (contItem) {
      const c = await engineJson(args(['clean', '--selection', await select([contItem.id], 'sel-20.json'),
        '--json', '--apply', '--yes', '--all', '--include-indexed']))
      check('Continue 大会话可隔离', c.quarantined === 1, JSON.stringify(c))
      const left = JSON.parse(await fsp.readFile(contIndex, 'utf8')).map((e) => e.sessionId)
      check('Continue 大会话的索引条目已同步移除、无关条目保留', !left.includes('cont-big') && left.includes('cont-keep'), JSON.stringify(left))
    }
  }

  // ── 21. 目录型会话的元数据：标题 / 项目 / 预览 / 索引同步 ─────────────────
  console.log('\n[21] 目录型会话：Antigravity / Kimi 新布局 / Cursor / WorkBuddy / 日志缓存预览')
  {
    const ageTree = async (p) => {
      const st = await fsp.stat(p).catch(() => null)
      if (!st) return
      await fsp.utimes(p, aged, aged).catch(() => {})
      if (st.isDirectory()) for (const e of await fsp.readdir(p)) await ageTree(path.join(p, e))
    }
    const allItems = async (extra = []) => itemsOf(await engineJson(args(['inventory', '--json', '--all', ...extra])))
    const itemWhere = async (predicate, extra = []) =>
      (await allItems(extra)).find(({ item }) => predicate(item))?.item ?? null

    // Antigravity：标题取 annotations/<id>.pbtxt（此前是目录名），首问剥掉
    // <ADDITIONAL_METADATA> / <USER_REQUEST> 包装，项目目录取工具调用里最常见的 Cwd。
    const agRoot = path.join(home, '.gemini', 'antigravity')
    const agBrain = path.join(agRoot, 'brain', 'ag-1')
    await fsp.mkdir(path.join(agBrain, '.system_generated', 'logs'), { recursive: true })
    await fsp.mkdir(path.join(agRoot, 'annotations'), { recursive: true })
    await fsp.mkdir(path.join(agRoot, 'conversations'), { recursive: true })
    const agTranscript = path.join(agBrain, '.system_generated', 'logs', 'transcript.jsonl')
    await fsp.writeFile(agTranscript, [
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-01T00:00:00Z',
        content: '<ADDITIONAL_METADATA>\n{"ideName":"Antigravity"}\n</ADDITIONAL_METADATA>\n<USER_REQUEST>antigravity 首问</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '好的，开始处理', tool_calls: [{ name: 'run_command', args: { Cwd: '"/tmp/work/agproj"' } }] }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '第二步', tool_calls: [{ name: 'run_command', args: { Cwd: '"/tmp/work/other"' } }, { name: 'view_file', args: { Cwd: '"/tmp/work/agproj"' } }] }),
    ].join('\n') + '\n')
    const agAnnotation = path.join(agRoot, 'annotations', 'ag-1.pbtxt')
    await fsp.writeFile(agAnnotation, 'id: "ag-1"\ntitle: "重命名过的标题"\n')
    await fsp.writeFile(path.join(agRoot, 'conversations', 'ag-1.pb'), 'x')
    await ageTree(agRoot)

    const agItem = await itemWhere((i) => i.source === 'antigravity')
    check('[21] Antigravity 会话被发现', Boolean(agItem), JSON.stringify(agItem))
    check('Antigravity 标题取自注解文件（不是目录名）', agItem?.title === '重命名过的标题', agItem?.title)
    check('Antigravity 项目目录取自工具调用里最常见的 Cwd', agItem?.cwd === '/tmp/work/agproj', agItem?.cwd)
    if (agItem) {
      const agPreview = await engineJson(args(['preview', '--id', agItem.id, '--json']))
      check('Antigravity 预览：首问剥掉包装标签、归为用户消息',
        agPreview.messages?.[0]?.role === 'user' && agPreview.messages[0].text === 'antigravity 首问',
        JSON.stringify(agPreview.messages))
      check('Antigravity 预览：规划回复归为助手消息',
        agPreview.messages?.some((m) => m.role === 'assistant' && m.text.includes('好的')), JSON.stringify(agPreview.messages))
    }
    // 没有注解文件：标题回退到首问。
    await fsp.rm(agAnnotation)
    await ageTree(agRoot)
    const agNoAnnotation = await itemWhere((i) => i.source === 'antigravity')
    check('Antigravity 无注解时标题回退为首问', agNoAnnotation?.title === 'antigravity 首问', agNoAnnotation?.title)
    // 清理 + 恢复：会话目录、注解、conversations 一并移动、一并回来。
    await fsp.writeFile(agAnnotation, 'title: "重命名过的标题"\n')
    await ageTree(agRoot)
    const agFinal = await itemWhere((i) => i.source === 'antigravity')
    const agClean = await engineJson(args(['clean', '--selection', await select([agFinal.id], 'sel-21-ag.json'), '--json', '--apply', '--yes', '--all']))
    check('Antigravity 清理：会话目录与注解一起移走',
      agClean.quarantined === 1 && !(await exists(agBrain)) && !(await exists(agAnnotation)), JSON.stringify(agClean))
    const agRestore = await engineJson(args(['restore', '--last', '--json']))
    check('Antigravity 恢复：目录与注解回到原位',
      agRestore.restored === 1 && await exists(agTranscript) && await exists(agAnnotation), JSON.stringify(agRestore))

    // Kimi 新布局（agents/main/wire.jsonl）：标题取主代理首问，不是 state.json 的
    // 占位标题，也不是子代理的首行；cwd 取 state.json。
    const kimiNew = path.join(home, '.kimi-code', 'sessions', 'ws-1', 'k-new')
    await fsp.mkdir(path.join(kimiNew, 'agents', 'main'), { recursive: true })
    await fsp.mkdir(path.join(kimiNew, 'agents', 'sub-1'), { recursive: true })
    await fsp.writeFile(path.join(kimiNew, 'agents', 'main', 'wire.jsonl'),
      JSON.stringify({ message: { type: 'TurnBegin', payload: { user_input: 'kimi 新布局首问' } } }) + '\n')
    await fsp.writeFile(path.join(kimiNew, 'agents', 'sub-1', 'wire.jsonl'),
      JSON.stringify({ message: { type: 'TurnBegin', payload: { user_input: 'SUBAGENT 不是标题' } } }) + '\n')
    await fsp.writeFile(path.join(kimiNew, 'state.json'),
      JSON.stringify({ title: 'New Session', isCustomTitle: false, cwd: '/tmp/work/kproj' }))
    await ageTree(path.join(home, '.kimi-code'))
    const kimiNewer = await itemWhere((i) => i.primary === kimiNew)
    check('[21] Kimi 新布局被发现', Boolean(kimiNewer), JSON.stringify(kimiNewer))
    check('Kimi 新布局标题取主代理首问', kimiNewer?.title === 'kimi 新布局首问', kimiNewer?.title)
    check('Kimi 新布局的 cwd 取自 state.json', kimiNewer?.cwd === '/tmp/work/kproj', kimiNewer?.cwd)
    if (kimiNewer) {
      const kimiPreview = await engineJson(args(['preview', '--id', kimiNewer.id, '--json']))
      check('Kimi 新布局可预览（读 agents/main/wire.jsonl）',
        kimiPreview.messages?.some((m) => m.role === 'user' && m.text === 'kimi 新布局首问'), JSON.stringify(kimiPreview.messages))
    }

    // Cursor 的 projects/<slug>/agent-transcripts/<id>/ 布局：按 slug 归入项目。
    const cursorFile = path.join(home, '.cursor', 'projects', '-Users-someone-my-project',
      'agent-transcripts', 'c-1', 'c-1.jsonl')
    await fsp.mkdir(path.dirname(cursorFile), { recursive: true })
    await fsp.writeFile(cursorFile,
      JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: 'cursor 提问' }] } }) + '\n')
    await ageTree(path.join(home, '.cursor'))
    const cursorFound = (await allItems()).find(({ item }) => item.primary === cursorFile)
    check('[21] Cursor 会话被发现', Boolean(cursorFound?.item), JSON.stringify(cursorFound?.item))
    // 没有 state.vscdb 时项目路径无从得知（不会从 slug 瞎猜一个路径）。
    check('Cursor 的 projects/<slug> 布局按 slug 归入项目',
      cursorFound?.project?.label === 'project' && cursorFound?.project?.cwd === null,
      JSON.stringify(cursorFound?.project && { label: cursorFound.project.label, cwd: cursorFound.project.cwd }))

    // 不同父目录下的同名项目不能并成一组：项目行只显示其中一个的路径，勾选项目行
    // 却会把另一个项目的会话一起选上。此前分组的键只取目录 basename。
    {
      const dupDb = new DatabaseSync(ocDb)
      const dupOld = Date.now() - 40 * 86_400_000
      for (const [id, dir] of [['dup-a', '/tmp/e2e-first/app'], ['dup-b', '/tmp/e2e-second/app']]) {
        dupDb.prepare('INSERT OR REPLACE INTO session (id, title, directory, time_created, time_updated, parent_id) VALUES (?,?,?,?,?,?)')
          .run(id, '同名项目会话', dir, dupOld, dupOld, null)
      }
      dupDb.close()
      const ocProjects = (await engineJson(args(['inventory', '--json', '--all'])))
        .sources.find((s) => s.id === 'opencode')?.projects ?? []
      const appProjects = ocProjects.filter((p) => p.artifacts.some((i) => i.dbSessionId === 'dup-a' || i.dbSessionId === 'dup-b'))
      check('同名但不同路径的项目各自成组',
        appProjects.length === 2 && appProjects.every((p) => p.artifacts.length === 1 && p.label === 'app'),
        JSON.stringify(appProjects.map((p) => ({ label: p.label, cwd: p.cwd, n: p.artifacts.length }))))
      check('每组显示各自的路径', new Set(appProjects.map((p) => p.cwd)).size === 2, JSON.stringify(appProjects.map((p) => p.cwd)))
    }

    // WorkBuddy：会话文件清走后，索引库里的 sessions 行（主键 id）与按 session_id
    // 的表一并清理。此前这段同步自发布起就在第一行抛异常、从未生效过。
    const wbId = '11111111-2222-3333-4444-555555555555'
    const wbFile = path.join(home, '.workbuddy', 'projects', '-tmp-w', `${wbId}.jsonl`)
    await fsp.mkdir(path.dirname(wbFile), { recursive: true })
    await fsp.writeFile(wbFile,
      JSON.stringify({ sessionId: wbId, cwd: '/tmp/w', message: { role: 'user', content: 'wb 提问' } }) + '\n')
    const wbIndex = path.join(home, '.workbuddy', 'workbuddy.db')
    const wdb = new DatabaseSync(wbIndex)
    wdb.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT); CREATE TABLE session_usage (session_id TEXT, used INTEGER); CREATE TABLE session_turn_interruptions (session_id TEXT, reason_code TEXT)')
    wdb.prepare('INSERT INTO sessions VALUES (?, ?)').run(wbId, '要清理的会话')
    wdb.prepare('INSERT INTO sessions VALUES (?, ?)').run('keep-me', '保留的会话')
    wdb.prepare('INSERT INTO session_usage VALUES (?, ?)').run(wbId, 5)
    wdb.prepare('INSERT INTO session_usage VALUES (?, ?)').run('keep-me', 7)
    wdb.prepare('INSERT INTO session_turn_interruptions VALUES (?, ?)').run(wbId, 'x')
    wdb.close()
    await ageTree(path.join(home, '.workbuddy'))
    const wbItem = await itemWhere((i) => i.primary === wbFile)
    check('[21] WorkBuddy 会话被发现', Boolean(wbItem), JSON.stringify(wbItem))
    if (wbItem) {
      const wbClean = await engineJson(args(['clean', '--selection', await select([wbItem.id], 'sel-21-wb.json'), '--json', '--apply', '--yes', '--all']))
      check('WorkBuddy 会话可清理', wbClean.quarantined === 1, JSON.stringify(wbClean))
      check('WorkBuddy 索引：sessions 行按主键 id 删除、无关行保留',
        count(wbIndex, 'SELECT COUNT(*) FROM sessions WHERE id = ?', wbId) === 0
          && count(wbIndex, 'SELECT COUNT(*) FROM sessions WHERE id = ?', 'keep-me') === 1)
      check('WorkBuddy 索引：按 session_id 的表一并清理、无关行保留',
        count(wbIndex, 'SELECT COUNT(*) FROM session_usage WHERE session_id = ?', wbId) === 0
          && count(wbIndex, 'SELECT COUNT(*) FROM session_usage WHERE session_id = ?', 'keep-me') === 1
          && count(wbIndex, 'SELECT COUNT(*) FROM session_turn_interruptions') === 0)
    }

    // 日志/缓存类条目：GUI 调预览时不带任何筛选参数。此前这类条目只有在
    // --include-aux 下才会被枚举，右键预览一律报"找不到该会话"。
    await fsp.mkdir(fx.auxDir, { recursive: true })
    await fsp.writeFile(path.join(fx.auxDir, 'run.log'), 'x'.repeat(4096))
    await ageTree(fx.auxDir)
    const auxItem = await itemWhere((i) => i.primary?.startsWith(fx.auxDir) && i.selectable, ['--include-aux'])
    check('[21] 日志/缓存类条目被发现', Boolean(auxItem), JSON.stringify(auxItem))
    if (auxItem) {
      const auxPreview = await engineJson(args(['preview', '--id', auxItem.id, '--json']))
      check('日志/缓存类条目不带筛选参数也能预览（不再报「找不到该会话」）',
        auxPreview.id === auxItem.id && (Array.isArray(auxPreview.messages) || typeof auxPreview.note === 'string'),
        JSON.stringify(auxPreview))
    }
  }
} finally {
  await fsp.rm(home, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n════════════════════════════════════`)
console.log(`通过 ${passed} · 失败 ${failures.length}`)
if (failures.length) {
  console.log('失败项:')
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(1)
}
console.log('端到端循环全部通过 ✓')
