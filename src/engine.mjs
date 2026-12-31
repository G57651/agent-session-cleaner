// Internal engine for the Agent Session Cleaner Mac GUI.
//
// This is the ONLY runtime surface: the AppKit app shells out to it
// with JSON commands. There is no user-facing CLI here — the GUI owns every
// confirmation (NSAlert) and every action goes through these commands:
//
//   inventory --json [--all] [--include-subagents] [--include-aux]
//                       [--include-indexed] [--force] [--tool <ids>]
//   clean --selection <file> --json --apply --yes
//   restore --last [--json] | restore --batch <id> | restore <itemId>
//             （--last / --batch = 撤销那一次清理：文件 + 日志关联的库内会话）
//   restore-db --last | restore-db --file <backupPath>
//   purge --older-than 30 --apply --yes | purge --batch <id>
//   batches --json
//   backups --json
//   doctor --json
//   settings --json | --activity-log on|off | --agent-view tabs|rail
//   log --limit 20 [--action clean] [--json]
//   log-delete --ids <hash,hash,...>（或 --id <hash> 单条）
//   log-clear --yes
//
// Freshly written for macOS; POSIX paths only.

import { existsSync, promises as fsp, realpathSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { scan } from './scan.mjs'
import { buildInventory, sessionPreviewRecords, previewMessagesFromRecords } from './inventory.mjs'
import { createSources } from './registry.mjs'
import { quarantineArtifacts, restoreArtifacts, purgeQuarantine, listBatches } from './quarantine.mjs'
import {
  deleteSessions, listBackups, restoreSessions, purgeClineIndexRows, restoreClineIndexRows, detectFamily,
  purgeCodexIndexEntries, purgeContinueIndexEntries, purgeOpenClawIndexEntries,
  purgeWorkbuddyIndexRows, preflightDeleteSessions, preflightClineIndex, restoreZcodeTaskRows,
} from './dbstore.mjs'
import { quarantineRoot } from './safety.mjs'
import { formatBytes, isInside, lstatOrNull, stableId, timestamp, wellFormedDeep, writeFileAtomic } from './util.mjs'
import { readHeadJsonl, readJsonFull, readZstdJsonlHead, codexIdFromName } from './collect.mjs'
import {
  loadPrefs, savePrefs, prefsFile, journalDirPath, backupDirPath, quarantineDirPath, relocatedPath,
} from './prefs.mjs'
import { moveDirContents, rewriteQuarantineManifests, assertMovable } from './migrate.mjs'
import { loadScanCache, saveScanCache } from './scan-cache.mjs'
import {
  appendEntry, listEntries, journalDir, formatEntry, JOURNAL_ACTIONS, lineId,
} from './journal.mjs'

const BOOLEAN_FLAGS = new Set([
  'json', 'open', 'apply', 'yes', 'all', 'last', 'off',
  'include-subagents', 'include-aux', 'force', 'include-indexed',
])
const VALUE_FLAGS = new Set([
  'tool', 'older-than', 'min-size', 'limit', 'home', 'batch', 'selection', 'items', 'ids',
  'activity-log', 'agent-view', 'backup', 'purge-days', 'backup-keep', 'action', 'file', 'id',
  'log-dir', 'backup-dir', 'quarantine-dir',
])

function parseArgs(argv) {
  const args = [...argv]
  let command = null
  if (args[0] && !args[0].startsWith('-')) command = args.shift()
  const flags = { _: [] }
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (!token.startsWith('-')) {
      flags._.push(token)
      continue
    }
    const body = token.replace(/^--?/, '')
    const eq = body.indexOf('=')
    if (eq >= 0) {
      const name = body.slice(0, eq)
      // --key=value 也要走同一张白名单：此前直接赋值，写错一个选项名（--applyy）
      // 会被静默接受，命令照常按默认值执行，用户以为参数生效了。
      if (!BOOLEAN_FLAGS.has(name) && !VALUE_FLAGS.has(name)) {
        throw new Error(`未知选项: --${name}`)
      }
      flags[name] = body.slice(eq + 1)
      continue
    }
    if (BOOLEAN_FLAGS.has(body)) {
      flags[body] = true
      continue
    }
    if (VALUE_FLAGS.has(body)) {
      const next = args[++i]
      if (next === undefined) throw new Error(`--${body} 需要一个值`)
      flags[body] = next
      continue
    }
    throw new Error(`未知选项: ${token}`)
  }
  return { command, flags }
}

function resolveContext(flags) {
  const home = path.resolve(flags.home || os.homedir())
  return { home, platform: 'darwin', env: process.env }
}

function boolFlag(value) {
  if (typeof value === 'boolean') return value
  return /^(1|true|yes|on)$/i.test(String(value ?? ''))
}

function numberFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback
  // 空串 / 纯空白不是"0"：Number('') 是 0，会让 --older-than "" 变成"不过滤"、
  // --limit "" 变成"不限制"，与用户什么都没写的直觉相反，必须直接拒绝。
  if (typeof flags[name] === 'string' && flags[name].trim() === '') {
    throw new Error(`--${name} 需要一个数字`)
  }
  const value = Number(flags[name])
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} 需要非负数字`)
  return value
}

function toolFilterOf(flags, sources) {
  if (!flags.tool) return null
  const ids = String(flags.tool).split(',').map((s) => s.trim()).filter(Boolean)
  const known = new Set([...sources.map((s) => s.id), 'aux'])
  const unknown = ids.filter((id) => !known.has(id))
  if (unknown.length > 0) {
    throw new Error(`未知来源: ${unknown.join(', ')}\n可用: ${[...known].sort().join(', ')}`)
  }
  return ids
}

function scanOptions(flags, sources, prefs = null) {
  return {
    home: path.resolve(flags.home || os.homedir()),
    platform: 'darwin',
    env: process.env,
    toolFilter: toolFilterOf(flags, sources),
    olderThanDays: numberFlag(flags, 'older-than', 90),
    // Windows 端对齐：未勾选「忽略时间/大小」时默认体积下限 10MB
    //（--all 会绕过；显式 --min-size 覆盖此默认）。
    minSize: numberFlag(flags, 'min-size', 10 * 1024 * 1024),
    includeSubagents: boolFlag(flags['include-subagents']),
    includeAux: boolFlag(flags['include-aux']),
    all: boolFlag(flags.all),
    force: boolFlag(flags.force),
    includeIndexed: boolFlag(flags['include-indexed']),
    // 受保护清单：永久不可选（GUI 右键标记，prefs 持久化）。
    protectedIds: prefs?.protectedIds ?? null,
  }
}

/** 索引同步备份专用目录：独立于 db-backups，避免被 listBackups/restore-db --last
 *  误认为可恢复的主库备份（cline/codex/continue/openclaw/workbuddy 的索引快照）。 */
function indexBackupDir(home) {
  return path.join(quarantineRoot(home, 'darwin'), 'index-backups')
}

/** 归一化用于比较的真实路径：路径存在时取 realpath（解析符号链接），不存在时
 *  退回原路径；darwin 上再统一小写（卷默认大小写不敏感）。 */
function comparablePath(value) {
  let resolved = path.resolve(String(value))
  try { resolved = realpathSync(resolved) } catch { /* 路径还不存在：按字面比较 */ }
  resolved = path.normalize(resolved)
  return process.platform === 'darwin' ? resolved.toLowerCase() : resolved
}

/** 两个目录相同或互相嵌套。用 realpath + 小写归一后比较：指向同一处的符号链接
 *  和大小写别名（~/Backups 与 ~/backups）此前能绕过互斥检查，两个目录随后会
 *  被当成同一个使用——备份保留策略删"最旧快照"时会把没恢复的隔离批次一起删。 */
function dirsOverlap(a, b) {
  const aR = comparablePath(a)
  const bR = comparablePath(b)
  if (aR === bR) return true
  const inside = (root, target) => target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
  return inside(aR, bR) || inside(bR, aR)
}

/** 写活动日志。失败（且不是用户主动关闭）时在 stderr 发 ⚠ 警告：「恢复最近清理」
 *  的库内部分靠日志把文件批次与库内删除关联起来，写不进去用户必须知道，
 *  不能等发现恢复不了才追悔。 */
async function journalEntry(home, entry) {
  const result = await appendEntry(home, entry)
  if (!result.written && result.reason && result.reason !== '活动日志已关闭') {
    console.error(`⚠ 运行日志写入失败，这次操作没有留下记录: ${result.reason}`)
  }
  return result
}

async function existingBackupPath(prefs, recorded) {
  if (!recorded) return null
  if (existsSync(recorded)) return recorded
  // 日志里记的是清理当时的绝对路径：备份目录之后搬过家时按迁移记录换算。
  const moved = relocatedPath(prefs, recorded)
  return moved !== recorded && existsSync(moved) ? moved : null
}

function fileItemForLog(a) {
  return {
    kind: a.kind,
    source: a.source,
    title: a.title || a.sourceLabel || path.basename(a.primary),
    path: a.primary,
    sizeBytes: a.sizeBytes,
  }
}

/** 备份保留策略：只保留最近 backupKeep 个快照目录（db-backups 与 index-backups
 *  各自独立计数），且 24 小时内的目录绝不删除（双保险，防止当天备份被裁）。
 *  只匹配 timestamp() 生成的日期前缀目录名，用户自放文件不受影响。 */
async function pruneOldBackups(home, prefs) {
  if (!prefs.backup || !(prefs.backupKeep > 0)) return { pruned: 0 }
  const keep = prefs.backupKeep
  // 隔离区目录绝不能参与备份裁剪：隔离批次与备份快照的目录名是同一种时间戳，
  // 两者重叠（早期版本允许把它们设成同一目录）时，"最旧快照"会把还没恢复的
  // 隔离批次整目录删掉。
  const quarantineDir = quarantineDirPath(home, prefs)
  let pruned = 0
  for (const root of [backupDirPath(home, prefs), indexBackupDir(home)]) {
    if (dirsOverlap(root, quarantineDir)) continue
    let stampDirs = []
    try {
      stampDirs = (await fsp.readdir(root, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(e.name))
        .map((e) => path.join(root, e.name))
        .sort()
        .reverse()
    } catch { continue }
    for (const dir of stampDirs.slice(keep)) {
      // 只裁纯备份快照目录：带 manifest.json 的是隔离批次，无论目录怎么配置
      // 都不能被备份保留策略删掉。
      if (await lstatOrNull(path.join(dir, 'manifest.json'))) continue
      const st = await lstatOrNull(dir)
      if (!st || (Date.now() - st.mtimeMs) < 24 * 60 * 60 * 1000) continue
      try {
        await fsp.rm(dir, { recursive: true, force: false })
        pruned++
      } catch { /* 单目录失败跳过 */ }
    }
  }
  return { pruned }
}

/** clean 失败时的原子性回滚：把本批次已隔离的文件会话原样搬回。
 *  返回"未能回滚"的说明（空数组 = 文件已全部回到原位）。
 *
 *  restoreArtifacts() 对每个条目返回 { failed: true, item, error } 而**不是**抛出：
 *  调用方必须自己判断。此前这里忽略返回值、无条件 rm -rf 整个批次目录——某个
 *  会话的原路径被重新创建 / EACCES 而搬不回去时，隔离副本是它仅存的一份，却
 *  跟着目录一起被删掉，错误信息还宣称"已完全撤销"。只有全部条目都回到原位时
 *  才能移除批次目录。 */
async function rollbackCleanQuarantine(quarantineResult, home) {
  if (!quarantineResult) return []
  let results
  try {
    results = await restoreArtifacts({ home, platform: 'darwin', batchId: quarantineResult.batchId })
  } catch (err) {
    return [`批次 ${quarantineResult.batchId} 的文件会话未能全部搬回原位（${err.message || err}），剩余部分仍在隔离区，可在「隔离区」窗口手动恢复`]
  }
  const failed = (Array.isArray(results) ? results : []).filter((r) => r && r.failed)
  if (failed.length > 0) {
    const names = failed.map((f) => path.basename(f.item?.primary || '')).filter(Boolean).slice(0, 3).join('、')
    return [
      `批次 ${quarantineResult.batchId} 的 ${failed.length} 个文件会话未能搬回原位（${names}${failed.length > 3 ? '…' : ''}）：隔离副本仍在隔离区（${quarantineResult.dir}），可在「隔离区」窗口手动恢复`,
    ]
  }
  // 文件已全部搬回原位：这个批次不代表任何一次生效的清理，移除目录，
  // 否则隔离区窗口里会多出一个"全部已恢复"的空批次。
  await fsp.rm(quarantineResult.dir, { recursive: true, force: true }).catch(() => {})
  return []
}

/** 清理失败且补偿完整（没有任何"已经生效"的改动）时，丢弃这次清理自己产生的
 *  备份快照。为什么必须删：linkedEntryIsStale 把"比日志记录更新的库备份"当作
 *  "之后又发生过一次没记日志的清理"，于是「恢复最近清理」退回"最新备份"路径，
 *  静默地恢复不了上一次清理删掉的会话。补偿不完整（notes 非空）时备份是用户
 *  仅有的恢复路径，绝不能删。
 *
 *  files 是这次清理写出的备份文件（库快照、CLI 镜像、索引快照）；每个文件连同
 *  它的 .source 旁车一起删，随后把变空的快照目录（<stamp>/<hash>/ 与 <stamp>/）
 *  逐级移除——只删空的、且目录名是 timestamp() 生成的时间戳前缀（备份根本身
 *  不是快照，绝不删），用户放在里面的东西不受影响。 */
async function discardUndoneCleanBackups(files) {
  const stampDirs = new Set()
  const isStampDir = (dir) => /^\d{4}-\d{2}-\d{2}T/.test(path.basename(dir))
  for (const file of files) {
    if (typeof file !== 'string' || !file) continue
    for (const target of [file, file + '.source']) {
      await fsp.rm(target, { force: true }).catch(() => {})
    }
    // 快照目录是 <root>/<stamp>[/<hash>]/<file>：逐级上溯两层，只收集时间戳目录
    // 与时间戳目录下的哈希子目录。
    let dir = path.dirname(file)
    for (let depth = 0; depth < 2 && dir && dir !== path.dirname(dir); depth++) {
      if (isStampDir(dir) || isStampDir(path.dirname(dir))) stampDirs.add(dir)
      dir = path.dirname(dir)
    }
  }
  // 由深到浅移除空目录：先删 <stamp>/<hash>/，再删 <stamp>/。
  for (const dir of [...stampDirs].sort((a, b) => b.length - a.length)) {
    try {
      const left = await fsp.readdir(dir)
      if (left.length === 0) await fsp.rmdir(dir)
    } catch { /* 目录不空或不存在：保持原样 */ }
  }
}

/** 这次清理写出的备份文件清单（供 discardUndoneCleanBackups 在补偿完整时清掉）：
 *  库快照、CLI 会话镜像、Cline 索引快照。任务台账的备份直接落在快照目录里
 *  （tasks-index.sqlite 与 db.sqlite），按快照目录推算。 */
function cleanBackupFiles({ dbGroups = [], clinePurged = [], dbDone = [] } = {}) {
  const out = new Set()
  const add = (p) => { if (typeof p === 'string' && p) out.add(p) }
  for (const group of dbGroups) {
    add(group.opts?.backupPath)
    if (group.opts?.backupDir) {
      add(path.join(group.opts.backupDir, path.basename(group.dbFile)))
      add(path.join(group.opts.backupDir, 'db.sqlite'))
    }
  }
  for (const { backupPath } of clinePurged) add(backupPath)
  for (const { result } of dbDone) {
    add(result?.backupPath)
    add(result?.cliBackupPath)
  }
  return [...out]
}

/** clean 中途失败时的补偿：文件隔离由 rollbackCleanQuarantine 搬回，这里把
 *  本批次已经提交的库内删除、Cline 索引删除从各自的备份原样补回。
 *  返回"未能补回"的说明（空数组 = 已完全恢复到清理前）。 */
async function compensateClean(dbDone, clinePurged) {
  const unresolved = []
  for (const { indexDb, backupPath, ids } of clinePurged) {
    if (!backupPath) {
      unresolved.push(`Cline 索引库 ${indexDb} 中 ${ids.length} 个会话的索引行已删除（未开启备份，无法自动补回）`)
      continue
    }
    try {
      await restoreClineIndexRows(indexDb, backupPath, ids)
    } catch (err) {
      unresolved.push(`Cline 索引库 ${indexDb} 的索引行未能补回: ${err.message || err}`)
    }
  }
  for (const { dbFile, ids, result } of dbDone) {
    const label = path.basename(dbFile)
    if (result.family === 'zcode-tasks') {
      // CLI 会话镜像（db.sqlite 同 id 会话）是普通库内行，可以从镜像备份补回。
      if (result.cliBackupPath && result.cliDbPath && result.cliDeleted > 0) {
        try {
          await restoreSessions(result.cliBackupPath, result.cliDbPath, ids, { allowMissing: true })
        } catch (err) {
          unresolved.push(`${label} 关联的 CLI 会话镜像未能补回: ${err.message || err}`)
        }
      }
      // 任务台账：这是一次失败的清理的撤销，不是用户主动的"恢复"——任务行和
      // 它的分组/引用记录从这次清理自己的备份原样补回（已存在的行不动）。
      if (result.backupPath) {
        try {
          await restoreZcodeTaskRows(result.dbFile, result.backupPath, ids)
        } catch (err) {
          unresolved.push(`${label} 的任务行已删除，自动撤销失败: ${err.message || err}（备份 ${result.backupPath}）`)
        }
      } else {
        unresolved.push(`${label} 的 ${result.deleted} 条任务行已删除且未开启备份，无法自动撤销`)
      }
      continue
    }
    if (!result.backupPath) {
      unresolved.push(`${label} 中 ${result.deleted} 个会话已删除且未开启备份，无法自动撤销`)
      continue
    }
    try {
      await restoreSessions(result.backupPath, dbFile, ids, { allowMissing: true })
    } catch (err) {
      unresolved.push(`${label} 中 ${result.deleted} 个会话已删除，自动撤销失败: ${err.message || err}（可用备份 ${result.backupPath} 手动恢复）`)
    }
    if (result.linkedTasksIndex) {
      unresolved.push(`${label} 关联的 tasks-index.sqlite 任务行已同步删除，不做自动回补`)
    }
  }
  return unresolved
}

/** 失败上报：如实区分"已完全撤销"与"有改动已经生效"。 */
function cleanFailureMessage(err, notes) {
  const base = err && err.message ? err.message : String(err)
  if (notes.length === 0) return `${base}（本次清理已完全撤销，没有留下任何改动）`
  return `${base}\n⚠ 本次清理未能完全撤销，以下改动已经生效：\n${notes.map((n) => `  · ${n}`).join('\n')}`
}

/** Codex rollout 清理后，定位 session_index.jsonl（CODEX_HOME 根目录，即扫描根
 *  sessions / archived_sessions 的父目录）并收集会话键：正文头部 session_meta 的
 *  会话 id、文件名里的 thread id（首个 UUID）、文件名主干——索引以会话 uuid 为键。
 *  分页链读首页（paths[0]）即可：thread id 在各页之间保持一致。 */
async function codexIndexSyncPlan(artifact) {
  if (!artifact.root) return null
  const indexFile = path.join(path.dirname(artifact.root), 'session_index.jsonl')
  const keys = new Set([artifact.sessionId])
  const fromName = codexIdFromName(artifact.primary)
  if (fromName) keys.add(fromName)
  try {
    const source = artifact.paths[0]
    // 压缩归档（.jsonl.zst）要解压才能读到 session_meta：只解压头部就够。
    const head = /\.zst$/i.test(source)
      ? await readZstdJsonlHead(source)
      : await readHeadJsonl(source, 256 * 1024)
    const meta = head.find((r) => r && r.type === 'session_meta' && r.payload && typeof r.payload === 'object')
    const metaId = meta?.payload?.id ?? meta?.payload?.session_id
    if (typeof metaId === 'string' && metaId) keys.add(metaId)
  } catch { /* 头部读取失败：仅按文件名匹配 */ }
  return { indexFile, keys: [...keys] }
}

function dbItemForLog(item) {
  return {
    kind: 'db-session',
    source: item.source,
    title: item.title,
    path: `${item.dbFile}#${item.dbSessionId}`,
    sizeBytes: item.sizeBytes,
  }
}

async function commandInventory(flags) {
  const { home } = resolveContext(flags)
  const prefs = await loadPrefs(home)
  const sources = createSources({ home, platform: 'darwin', env: process.env })
  const options = scanOptions(flags, sources, prefs)
  const result = await scan(options)
  const candidateIds = new Set(result.candidates.map((a) => a.id))
  const cache = await loadScanCache(home)
  const inventory = await buildInventory(result, { candidateIds, cache })
  await saveScanCache(home, cache)
  return inventory
}

async function commandClean(flags) {
  if (!boolFlag(flags.apply)) throw new Error('clean 需要 --apply（GUI 已二次确认后传入）')
  if (!boolFlag(flags.yes)) throw new Error('clean 需要 --yes（GUI 已二次确认后传入）')
  if (!flags.selection) throw new Error('clean 需要 --selection <file>')
  const { home } = resolveContext(flags)
  const prefs = await loadPrefs(home)
  const sources = createSources({ home, platform: 'darwin', env: process.env })
  const options = scanOptions(flags, sources, prefs)
  const selectionPath = path.resolve(String(flags.selection))
  let selection
  try {
    selection = JSON.parse(await fsp.readFile(selectionPath, 'utf8').then((t) => t.replace(/^\uFEFF/, '')))
  } catch {
    throw new Error(`选择清单文件损坏或不可读: ${selectionPath}`)
  }
  const ids = [...new Set((Array.isArray(selection.ids) ? selection.ids : []).map(String))].filter(Boolean)
  if (ids.length === 0) {
    return { quarantined: 0, quarantinedBytes: 0, dbDeleted: 0, backups: [], batchId: null }
  }
  // 受保护清单硬拒绝：即便 GUI 漏过滤（或清单文件手工构造），清理器也绝不
  // 触碰用户标记保护的会话。
  const protectedNow = new Set(prefs.protectedIds || [])
  const blocked = ids.filter((id) => protectedNow.has(id))
  if (blocked.length > 0) {
    throw new Error(`${blocked.length} 个会话受保护，已拒绝清理（可在右键菜单取消保护后再清理）`)
  }

  // Fresh scan + inventory: the GUI only sends ids; every path is re-resolved.
  const fresh = await scan(options)
  const candidateIds = new Set(fresh.candidates.map((a) => a.id))
  const cache = await loadScanCache(fresh.home)
  const inventory = await buildInventory(fresh, { candidateIds, cache })
  await saveScanCache(fresh.home, cache)
  const itemsById = new Map()
  for (const source of inventory.sources) {
    for (const project of source.projects) {
      for (const item of project.artifacts) itemsById.set(item.id, item)
    }
  }
  const freshById = new Map(fresh.artifacts.map((a) => [a.id, a]))
  const fileArtifacts = []
  const dbItems = []
  const missing = []
  for (const id of ids) {
    const item = itemsById.get(id)
    if (!item) { missing.push(id); continue }
    if (item.kind === 'db-session') {
      if (!item.selectable) throw new Error(`库内会话已不可选（使用中或被过滤）：${item.title}`)
      dbItems.push(item)
      continue
    }
    const artifact = freshById.get(id)
    if (!artifact) { missing.push(id); continue }
    if (artifact.kind === 'db' && !artifact.dbFileCleanable) {
      throw new Error(`共享数据库不支持自动清理（只报告）: ${artifact.primary}`)
    }
    if (artifact.unsafe) {
      throw new Error(`条目包含符号链接或已变得不安全，拒绝执行：${artifact.primary}`)
    }
    if (artifact.active && !options.force) {
      throw new Error(`条目正在使用中（最近 10 分钟有写入），拒绝执行：${artifact.primary}（确认要清理请勾选「包含活跃会话」）`)
    }
    // 与库内会话同语义：文件会话也必须仍满足当前筛选条件（时间/体积、共享索引
    // 来源、日志缓存）。界面每次重扫都会把不再可选的勾选裁掉，但 clean 不能
    // 依赖界面——此前文件会话只查"活跃/不安全"，被筛掉的照样能清。
    if (!candidateIds.has(id)) {
      throw new Error(`条目当前不可清理（不满足当前筛选条件）：${artifact.primary}`)
    }
    // 扫描层的工件没有标题；活动日志的条目清单要显示会话标题，从清单条目带过来
    // （此前文件会话在日志里一律显示成来源名，如"Codex · Codex"）。
    fileArtifacts.push({ ...artifact, title: item.title })
  }
  if (missing.length) {
    // Distinguish "gone" from "still on disk but filtered out" (e.g. an active
    // session selected under 包含活跃会话, then cleaned without --force).
    const filtered = []
    const gone = []
    for (const id of missing) {
      const art = freshById.get(id)
      if (art && existsSync(art.primary)) filtered.push(art.primary)
      else gone.push(id)
    }
    const parts = []
    if (filtered.length) {
      parts.push(`${filtered.length} 个会话当前不可清理（活跃或被过滤，需勾选对应筛选项）：${filtered.slice(0, 3).join(', ')}`)
    }
    if (gone.length) {
      parts.push(`${gone.length} 个会话在二次扫描时已不存在：${gone.slice(0, 3).join(', ')}`)
    }
    throw new Error(parts.join('；'))
  }

  let quarantineResult = null
  // 隔离【前】：为需要索引同步的来源收集会话键与索引位置
  // （隔离后原文件已搬走，内容不可再读）。
  const indexSyncPlans = []
  for (const a of fileArtifacts) {
    if (a.source === 'codex') {
      const plan = await codexIndexSyncPlan(a)
      if (plan) indexSyncPlans.push({ kind: 'codex', indexFile: plan.indexFile, keys: plan.keys })
    } else if (a.source === 'continue') {
      // 读完整快照：Continue 的会话 JSON 常远超 1MB，截断头部解析必然失败，
      // 拿不到 sessionId 就不会生成索引同步计划，sessions.json 里的条目永久残留。
      const value = await readJsonFull(a.paths[0])
      const sid = value && typeof value.sessionId === 'string' ? value.sessionId : null
      if (sid) indexSyncPlans.push({ kind: 'continue', indexFile: path.join(a.root, 'sessions.json'), keys: [sid] })
    } else if (a.source === 'workbuddy') {
      // 只按文件名主干（a.sessionId）索引。子代理 / 分叉 transcript 的头部
      // sessionId 往往写着**父会话**的 id，按它同步会把父会话在 workbuddy.db 里
      // 的索引行一并删掉——父会话文件还在，应用里却打不开了。文件主干是这条
      // transcript 自己的身份，与其它文件会话的索引计划口径一致。
      const keys = [a.sessionId].filter(Boolean)
      if (keys.length) indexSyncPlans.push({ kind: 'workbuddy', indexDb: path.join(a.root, '..', 'workbuddy.db'), keys })
    } else if (a.source === 'openclaw') {
      indexSyncPlans.push({ kind: 'openclaw', indexFile: path.join(path.dirname(a.primary), 'sessions.json'), keys: [a.sessionId] })
    }
  }
  // ── Cline 索引库：定位 + 预检（在动任何东西之前）────────────────────────────
  // Cline 的会话文件清走后，sessions.db 里对应的索引行要同步移除。索引库损坏 /
  // 只读 / 被占用必须在动任何文件之前发现——与库内删除的预检同理。
  const clineArtifacts = fileArtifacts.filter((a) => a.source === 'cline' && a.sessionId)
  const clineIndexPlan = new Map()   // 索引库 → 要移除索引行的会话 id
  if (clineArtifacts.length) {
    const scanned = fresh.artifacts
      .filter((a) => a.source === 'cline' && a.kind === 'db')
      .map((a) => a.primary)
    const plan = (indexDb, sessionId) => {
      const list = clineIndexPlan.get(indexDb) || []
      list.push(sessionId)
      clineIndexPlan.set(indexDb, list)
    }
    for (const a of clineArtifacts) {
      const derived = path.join(a.root, '..', 'db', 'sessions.db')
      if (existsSync(derived)) {
        plan(derived, a.sessionId)
        continue
      }
      // 按布局推导的索引库不存在（例如设置了 CLINE_DB_DATA_DIR）：退回扫描层
      // 实际找到的 Cline 索引库。
      for (const indexDb of scanned) plan(indexDb, a.sessionId)
    }
    for (const [indexDb] of [...clineIndexPlan]) {
      if (await preflightClineIndex(indexDb)) continue
      clineIndexPlan.delete(indexDb)   // 库里没有会话索引表：无需同步
    }
  }

  // ── 库内删除分组 + 预检 ───────────────────────────────────────────────────
  // 预检（可识别 / 可取得写锁 / 无运行中会话）发生在任何修改之前：多库批次里
  // 若第二个库才失败，第一个库的删除早已提交——"失败"与实际状态对不上。
  const dbGroups = []
  if (dbItems.length) {
    const stamp = timestamp()
    const byFile = new Map()
    for (const item of dbItems) {
      const list = byFile.get(item.dbFile) || []
      list.push(item.dbSessionId)
      byFile.set(item.dbFile, list)
    }
    for (const [dbFile, groupIds] of byFile) {
      const isTasksIndex = path.basename(dbFile) === 'tasks-index.sqlite'
      const stampDir = prefs.backup
        ? path.join(backupDirPath(fresh.home, prefs), stamp)
        : null
      // ZCode 任务台账：专用删除路径（联动 CLI 会话镜像与空草稿工作区）
      const cliDb = path.join(fresh.home, '.zcode', 'cli', 'db', 'db.sqlite')
      // 同名 DB（teleagent 多账号 teleagent.db / crush 每项目 crush.db / cline
      // 多 sessions.db）必须用完整路径哈希区分备份位置：把备份放进
      // <stampDir>/<hash>/ 子目录、文件名保持原 basename。否则后一份覆盖
      // 前一份——先删的会话将永久无法恢复（P0）。备份关闭时不能构造路径
      // （stampDir 为 null，path.join(null,...) 会崩溃）。
      let opts = isTasksIndex && !prefs.backup ? { cliDbPath: cliDb } : {}
      if (prefs.backup) {
        const backupDirForDb = isTasksIndex
          ? stampDir
          : path.join(stampDir, stableId(dbFile))
        opts = isTasksIndex
          ? { backupDir: stampDir, cliDbPath: cliDb }
          : { backupPath: path.join(backupDirForDb, path.basename(dbFile)) }
      }
      await preflightDeleteSessions(dbFile, groupIds, opts)
      dbGroups.push({ dbFile, ids: groupIds, opts })
    }
    for (const { dbFile, opts } of dbGroups) {
      // 任务台账由 deleteZcodeTasks 自行备份，不写 .source 旁车。
      if (path.basename(dbFile) === 'tasks-index.sqlite' || !opts.backupPath) continue
      // 记录备份↔源库映射：同名库（teleagent 多账号等）的 root 是目录，
      // findLiveDbForBackup 按 basename 永远匹配不到；旁车文件让恢复
      // 不依赖猜测（restore-db --file 与 backups 列表都读它）。预检全部
      // 通过之后才落盘，不给被拒绝的清理留下孤儿旁车。
      await fsp.mkdir(path.dirname(opts.backupPath), { recursive: true })
      await writeFileAtomic(opts.backupPath + '.source', dbFile).catch(() => {})
    }
  }

  if (fileArtifacts.length) {
    quarantineResult = await quarantineArtifacts(fileArtifacts, {
      home: fresh.home,
      platform: 'darwin',
      mode: 'quarantine',
      onProgress: (done, total) => console.error(`PROGRESS ${done}/${total}`),
    })
  }

  // 紧跟文件隔离执行：此时库内尚未改动，失败只需回滚隔离、补回索引行，零残留。
  const clinePurged = []
  // 失败路径要丢弃的索引快照：失败的那个索引库的备份可能已经写出（备份先于
  // 删除执行），但它没进 clinePurged——必须单独记下计划路径，否则残留的空快照
  // 目录会让「恢复最近清理」误判。
  const clineAttemptedBackups = []
  if (clineIndexPlan.size > 0) {
    const stampC = timestamp()
    try {
      for (const [indexDb, sessionIds] of clineIndexPlan) {
        const backupPath = prefs.backup
          ? path.join(indexBackupDir(fresh.home), stampC, stableId(indexDb), path.basename(indexDb))
          : null
        if (backupPath) clineAttemptedBackups.push(backupPath)
        const purged = await purgeClineIndexRows(indexDb, sessionIds, { backupPath })
        clinePurged.push({ indexDb, backupPath, ids: sessionIds })
        console.error(`✓ Cline 索引已同步清理 ${purged.purged} 行（${indexDb}）`)
      }
    } catch (err) {
      // 一批里有多个索引库、后面的失败时：前面已删的索引行也要从各自的索引
      // 备份补回——此前只回滚了文件隔离，却同样宣称"已完全撤销"。
      const notes = [
        ...await compensateClean([], clinePurged),
        ...await rollbackCleanQuarantine(quarantineResult, fresh.home),
      ]
      // 补偿完整（没有任何改动生效）时，这次清理写出的备份没有任何用途，留着
      // 反而会让「恢复最近清理」误以为之后又发生过一次没记日志的清理。
      if (notes.length === 0) {
        await discardUndoneCleanBackups([
          ...cleanBackupFiles({ dbGroups, clinePurged, dbDone: [] }),
          ...clineAttemptedBackups,
        ])
      }
      throw new Error(cleanFailureMessage(err, notes))
    }
  }

  // 库内删除。失败时把本批次已隔离的文件会话搬回、把已提交的库内删除与
  // Cline 索引删除从备份补回，让这次 clean 保持原子性，再抛出原始错误。
  const dbDone = []
  try {
    for (const group of dbGroups) {
      const result = await deleteSessions(group.dbFile, group.ids, group.opts)
      dbDone.push({ ...group, result })
    }
  } catch (err) {
    // undoNotes：删除函数自己最清楚的"已生效且无法撤销"的改动（如任务行被
    // 运行中的应用复活、附属记录补不回来），必须原样进入失败说明。
    const notes = [
      ...(Array.isArray(err.undoNotes) ? err.undoNotes : []),
      ...await rollbackCleanQuarantine(quarantineResult, fresh.home),
      ...await compensateClean(dbDone, clinePurged),
    ]
    // 补偿完整时丢弃本次清理的备份（见 discardUndoneCleanBackups）：留下会让
    // 「恢复最近清理」把这次失败的清理当成一次没记日志的真实清理。
    if (notes.length === 0) {
      await discardUndoneCleanBackups(cleanBackupFiles({ dbGroups, clinePurged, dbDone }))
    }
    throw new Error(cleanFailureMessage(err, notes))
  }
  const dbResults = dbDone.map((g) => g.result)
  // 索引同步（codex/continue/openclaw/workbuddy）：正文已隔离成功，索引失败
  // 按上游约定降级为警告，不回滚、不中断。
  if (indexSyncPlans.length) {
    const grouped = new Map()
    for (const plan of indexSyncPlans) {
      const key = plan.kind + '|' + (plan.indexFile || plan.indexDb)
      const entry = grouped.get(key) || { ...plan, keys: [] }
      entry.keys.push(...plan.keys)
      grouped.set(key, entry)
    }
    for (const job of grouped.values()) {
      const target = job.indexFile || job.indexDb
      // 索引库不存在就无事可做（WorkBuddy 的 .workbuddy-ai 根通常没有自己的库）：
      // 此前照常执行，每次清理都报一条"索引同步失败"的假警告。
      if (job.kind === 'workbuddy' && !existsSync(job.indexDb)) continue
      const backupPath = prefs.backup
        ? path.join(indexBackupDir(fresh.home), timestamp(), path.basename(target))
        : null
      try {
        let purged = 0
        if (job.kind === 'codex') {
          purged = (await purgeCodexIndexEntries(job.indexFile, job.keys, { backupPath })).purged
        } else if (job.kind === 'continue') {
          purged = (await purgeContinueIndexEntries(job.indexFile, job.keys, { backupPath })).purged
        } else if (job.kind === 'openclaw') {
          purged = (await purgeOpenClawIndexEntries(job.indexFile, job.keys, { backupPath })).purged
        } else if (job.kind === 'workbuddy') {
          purged = (await purgeWorkbuddyIndexRows(job.indexDb, job.keys, { backupPath })).purged
        }
        if (purged > 0) {
          console.error(`✓ ${job.kind} 索引已同步清理 ${purged} 条（${target}）`)
        }
      } catch (err) {
        console.error(`⚠ ${job.kind} 索引同步失败（不影响已完成的清理）: ${err.message}`)
      }
    }
  }

  for (const r of dbResults) {
    if (r.cliWarning) console.error(`⚠ ${r.cliWarning}`)
  }

  const summary = {
    quarantined: fileArtifacts.length,
    quarantinedBytes: fileArtifacts.reduce((n, a) => n + a.sizeBytes, 0),
    dbDeleted: dbResults.reduce((n, r) => n + r.deleted, 0),
    backups: dbResults.flatMap((r) => [r.backupPath, r.cliBackupPath]).filter(Boolean),
    backupEnabled: prefs.backup,
    batchId: quarantineResult ? quarantineResult.batchId : null,
  }
  await journalEntry(fresh.home, {
    action: 'clean',
    mode: 'quarantine',
    backupEnabled: prefs.backup,
    quarantined: summary.quarantined,
    quarantinedBytes: summary.quarantinedBytes,
    dbDeleted: summary.dbDeleted,
    batch: summary.batchId,
    backups: summary.backups,
    // 库内删除的精确清单（库 → 备份 → 会话 id）：恢复该批次时只补回这几个
    // 会话，而不是把整库快照里所有当前缺失的会话一并复活。
    dbDeletions: dbDone.map(({ dbFile, ids, result }) => ({
      dbFile,
      ids,
      backup: result.backupPath || null,
      cliBackup: result.cliBackupPath || null,
      cliDb: result.cliDbPath || null,
    })),
    items: [
      ...fileArtifacts.map(fileItemForLog),
      ...dbItems.map(dbItemForLog),
    ],
  })
  // 备份保留策略：超出 backupKeep 的最旧快照目录在此裁剪（含索引备份）。
  const pruned = await pruneOldBackups(fresh.home, prefs)
  if (pruned.pruned > 0) console.error(`✓ 已按保留策略裁剪 ${pruned.pruned} 个旧备份快照`)
  summary.backupsPruned = pruned.pruned
  return summary
}

/** 活动日志里一次 clean 的库内删除清单：新日志直接带 dbDeletions（库 → 备份 →
 *  会话 id）；旧日志没有该字段时，由 items 的 `<库>#<会话id>` 与备份旁的
 *  .source 旁车推断。 */
async function linkedDbDeletions(home, prefs, entry) {
  if (Array.isArray(entry.dbDeletions)) {
    return entry.dbDeletions.filter((d) => d && typeof d.dbFile === 'string' && Array.isArray(d.ids))
  }
  const byDb = new Map()
  for (const item of entry.items || []) {
    if (!item || item.kind !== 'db-session' || typeof item.path !== 'string') continue
    const cut = item.path.lastIndexOf('#')
    if (cut <= 0) continue
    const dbFile = item.path.slice(0, cut)
    const list = byDb.get(dbFile) || []
    list.push(item.path.slice(cut + 1))
    byDb.set(dbFile, list)
  }
  const backups = Array.isArray(entry.backups) ? entry.backups.filter((b) => typeof b === 'string') : []
  const relocated = []
  for (const candidate of backups) {
    relocated.push((await existingBackupPath(prefs, candidate)) || candidate)
  }
  const out = []
  for (const [dbFile, ids] of byDb) {
    let backup = null
    for (const candidate of relocated) {
      const recorded = (await fsp.readFile(candidate + '.source', 'utf8').catch(() => '')).trim()
      if (recorded === dbFile) { backup = candidate; break }
    }
    const tasks = path.basename(dbFile) === 'tasks-index.sqlite'
    out.push({
      dbFile,
      ids,
      backup,
      // ZCode 任务台账的清理会连带删除 CLI 会话镜像，镜像备份与台账备份同目录。
      cliBackup: tasks ? relocated.find((b) => path.basename(b) === 'db.sqlite') || null : null,
      cliDb: tasks ? path.join(home, '.zcode', 'cli', 'db', 'db.sqlite') : null,
    })
  }
  return out
}

/** 日志关联是否已过期：最近一次有记录的 clean 之后，又发生过没记日志的清理
 *  （当时运行日志已关闭，或记录被删掉）。判据：存在比该记录更新的隔离批次，
 *  或更新的库备份——此时按记录恢复会漏掉真正最近的那次清理。 */
async function linkedEntryIsStale(home, prefs, entry) {
  const at = Date.parse(entry.time || '')
  if (!Number.isFinite(at)) return true
  const newest = (await listBatches({ home, platform: 'darwin' }))[0]
  if (newest && newest.batchId !== entry.batch && Date.parse(newest.createdAt || '') > at) return true
  for (const file of await listBackups(backupDirPath(home, prefs))) {
    const st = await lstatOrNull(file)
    // 记录写在清理收尾（备份生成之后）；留 1 秒余量给文件系统时间戳精度。
    if (st && st.mtimeMs > at + 1000) return true
  }
  return false
}

/** 撤销一次 clean 的库内部分：只补回该次清理删掉的那几个会话，从该次清理
 *  自己生成的备份里恢复（整库快照里其它当前缺失的会话——用户之后另行删除
 *  的——不会被一并复活）。 */
async function restoreLinkedDb(home, prefs, entry) {
  let restored = 0
  const notes = []
  for (const d of await linkedDbDeletions(home, prefs, entry)) {
    // CLI 镜像备份里未必有清单上的每个会话（没有镜像的任务不在其中）：跳过
    // 缺的，而不是让整批镜像恢复失败。
    const cliBackup = await existingBackupPath(prefs, d.cliBackup)
    if (cliBackup && d.cliDb) {
      try {
        const r = await restoreSessions(cliBackup, d.cliDb, d.ids, { allowMissing: true })
        restored += r.restored
        if (r.restored > 0) {
          await journalEntry(home, { action: 'restore-db', backup: cliBackup, liveDb: d.cliDb, restored: r.restored })
        }
      } catch (err) {
        notes.push(`CLI 会话镜像恢复失败: ${err.message || err}`)
      }
    }
    if (path.basename(d.dbFile) === 'tasks-index.sqlite') {
      if (d.ids.length > 0) notes.push('ZCode 任务台账的任务行由应用自身管理，不做自动恢复')
      continue
    }
    // 日志里记的是清理当时的绝对路径：备份目录之后搬过家时按迁移记录换算。
    const backup = await existingBackupPath(prefs, d.backup)
    if (!backup) {
      if (d.ids.length > 0) notes.push(`${path.basename(d.dbFile)} 的 ${d.ids.length} 个库内会话找不到对应备份（备份可能已被保留策略裁剪，或清理时未开启备份）`)
      continue
    }
    try {
      // allowMissing：清单里某个会话在清理前就已被应用自己删掉时，它不在备份里
      // ——跳过它，而不是让这个库的全部会话都补不回来。
      const r = await restoreSessions(backup, d.dbFile, d.ids, { allowMissing: true })
      restored += r.restored
      if (r.restored > 0) {
        await journalEntry(home, { action: 'restore-db', backup, liveDb: d.dbFile, restored: r.restored })
      }
    } catch (err) {
      notes.push(`${path.basename(d.dbFile)} 的库内会话恢复失败: ${err.message || err}`)
    }
  }
  return { restored, notes }
}

async function commandRestore(flags) {
  const { home } = resolveContext(flags)
  const itemIds = flags.items !== undefined
    ? String(flags.items).split(',').map((s) => s.trim()).filter(Boolean)
    : null
  const itemId = flags._[0] || null
  const itemLevel = Boolean(itemIds && itemIds.length) || Boolean(itemId)
  const useLast = boolFlag(flags.last)
  const explicitBatch = flags.batch || null
  // 恢复会改动磁盘，目标必须由调用方明确指定。此前不带任何目标参数时会静默
  // 恢复"最新一个批次"，空的 --items 也会落到同一条路径上。
  if (flags.items !== undefined && !itemLevel) throw new Error('--items 没有指定任何条目')
  if (!itemLevel && !useLast && !explicitBatch && !boolFlag(flags.all)) {
    throw new Error('restore 需要指定恢复目标（--last / --batch / --items / 条目 id）')
  }

  // 「恢复最近清理」/「恢复选中批次」= 撤销那一次 clean：以活动日志里的 clean
  // 记录为准（它同时记着文件批次与库内删除）。此前是"最新文件批次 + 最新库
  // 备份"，两者可能来自不同的清理——最近一次只删了库内会话时，会把更早的
  // 文件批次也一并恢复。
  const prefs = await loadPrefs(home)
  let linked = null
  if (useLast) {
    const entry = (await listEntries(home, { limit: 1, action: 'clean' })).entries[0] || null
    // 记录之后还有没记日志的清理：记录已不代表"最近一次"，按无日志处理。
    linked = entry && !(await linkedEntryIsStale(home, prefs, entry)) ? entry : null
  } else if (explicitBatch) {
    linked = (await listEntries(home, { limit: 0, action: 'clean' })).entries.find((e) => e.batch === explicitBatch) || null
  }
  // 最近一次清理可能没有文件批次（只删了库内会话）：此时不恢复任何更早的批次。
  let batchId = useLast && linked ? (linked.batch || null) : explicitBatch

  const notes = []
  const results = []
  // 按条恢复只动文件；其余情况按批次 / 最近一次恢复文件。日志不可用的
  // 「恢复最近清理」退回"最新批次"；最近一次清理没有文件批次时不恢复任何文件。
  const legacyLast = useLast && !linked
  const wantFiles = itemLevel || Boolean(batchId) || legacyLast || boolFlag(flags.all)
  let known = null
  if (wantFiles) {
    known = (useLast || explicitBatch) ? await listBatches({ home, platform: 'darwin' }) : []
    let skipFiles = false
    if (useLast && linked && batchId && !known.some((b) => b.batchId === batchId)) {
      notes.push(`最近一次清理的隔离批次 ${batchId} 已不存在，文件会话无法恢复（隔离副本可能已被删除）`)
      skipFiles = true
      batchId = null
    }
    // --batch 指定的批次已被清空（隔离区窗口里删掉了）：日志还在，库内部分
    // 仍然可以按它精确补回。此前这里在 restoreArtifacts 里抛"找不到批次"，
    // 有备份的库内会话明明能恢复，却整条命令失败。
    if (explicitBatch && linked && !known.some((b) => b.batchId === explicitBatch)) {
      notes.push(`隔离批次 ${explicitBatch} 已不存在（隔离副本可能已被清空），文件会话无法恢复；库内会话按运行日志恢复`)
      skipFiles = true
    }
    // 没有日志的「恢复最近清理」：一个隔离批次都没有（最近只删过库内会话）时
    // 跳过文件部分、继续做库内恢复。此前文件部分直接抛"没有可恢复的隔离批次"，
    // 库内会话明明有备份却恢复不了。
    if (legacyLast && known.length === 0) skipFiles = true
    if (!skipFiles) {
      results.push(...await restoreArtifacts({
        home,
        platform: 'darwin',
        itemId,
        itemIds,
        batchId,
        last: useLast,
        all: boolFlag(flags.all),
        onProgress: (done, total) => console.error(`PROGRESS ${done}/${total}`),
      }))
    }
  }

  // 库内部分：有日志关联时精确补回那几个会话；没有活动日志（已关闭或记录被删）
  // 的「恢复最近清理」退回"最新一份库备份"。按条恢复不涉及库内。
  let dbRestored = 0
  if (!itemLevel) {
    if (linked) {
      const r = await restoreLinkedDb(home, prefs, linked)
      dbRestored = r.restored
      notes.push(...r.notes)
    } else if (useLast) {
      try {
        // 必须把本次调用的 home 透传下去：空 flags 会被 resolveContext 解析成
        // 进程的真实 home，测试/重定向环境下就会去动真实用户的备份与主库。
        const r = await commandRestoreDb({ home })
        dbRestored = r.restored || 0
        // 无日志回退到"补回全部缺失会话"时，范围提示必须保留；
        // 主库与备份一致时 message 还带有额外说明，优先用它。
        if (dbRestored === 0 && r.message) notes.push(r.message)
        else if (r.note) notes.push(r.note)
      } catch (err) {
        notes.push(`库内会话恢复失败: ${err.message || err}`)
      }
    } else if (explicitBatch) {
      // 按批次恢复、但日志里没有这次清理的记录（当时运行日志已关闭，或记录被
      // 删掉）：无法得知它删了哪些库内会话，不能瞎猜。这次清理前后生成过库
      // 备份时，明确告知库内部分没有恢复、该去哪里恢复。
      const created = Date.parse(known?.find((b) => b.batchId === explicitBatch)?.createdAt || '')
      if (Number.isFinite(created)) {
        const near = await Promise.all((await listBackups(backupDirPath(home, prefs)))
          .map(async (file) => ({ file, mtime: (await lstatOrNull(file))?.mtimeMs ?? 0 })))
        if (near.some(({ mtime }) => mtime >= created - 5000 && mtime <= created + 30 * 60_000)) {
          notes.push('找不到这次清理的运行日志（当时日志已关闭或记录已被删除）：只恢复了文件，它删除的库内会话没有恢复；可在「库内备份」里选中对应备份后点「恢复此备份」')
        }
      }
    }
  }

  const failedItems = results.filter((r) => r.failed)
  const restoredItems = results.filter((r) => r.restored)
  if (failedItems.length > 0) {
    notes.unshift(`${failedItems.length} 项文件会话未能恢复：${failedItems.slice(0, 3).map((f) => f.error).join('；')}${failedItems.length > 3 ? '…' : ''}`)
  }
  // 文件与库内一项都没恢复成、且确有失败：按整体失败报出原因。
  if (restoredItems.length === 0 && dbRestored === 0 && failedItems.length > 0) {
    throw new Error(failedItems[0].error + (failedItems.length > 1 ? `（共 ${failedItems.length} 项未能恢复）` : ''))
  }
  const restoredBatchIds = [...new Set(restoredItems.map((r) => r.batchId).filter(Boolean))]
  if (restoredItems.length || dbRestored > 0) {
    await journalEntry(home, {
      action: 'restore',
      batch: restoredBatchIds.length > 0 ? restoredBatchIds.join(',') : batchId,
      restored: restoredItems.length,
      skipped: results.filter((r) => r.skipped).length,
      dbRestored,
      failed: failedItems.length,
      items: restoredItems.map((r) => ({
        source: r.item.source || '',
        kind: r.item.kind || 'session',
        title: path.basename(r.item.primary),
        path: r.item.primary,
        sizeBytes: r.item.sizeBytes ?? 0,
      })),
    })
  }
  return {
    restored: restoredItems.length,
    skipped: results.filter((r) => r.skipped).length,
    items: restoredItems.map((r) => ({
      id: r.item.id,
      primary: r.item.primary,
      sizeBytes: r.item.sizeBytes ?? 0,
    })),
    failed: failedItems.map((f) => ({ id: f.item.id, primary: f.item.primary, error: f.error })),
    batch: batchId,
    dbRestored,
    note: notes.length > 0 ? notes.join('\n') : null,
  }
}

async function findLiveDbForBackup(backupFile, home) {
  // 优先读备份旁的 .source 旁车（清理时写入的源库绝对路径）：同名库/目录型
  // root 无法按 basename 猜测，旁车是权威映射。
  try {
    const recorded = (await fsp.readFile(backupFile + '.source', 'utf8')).trim()
    if (recorded && existsSync(recorded)) {
      const sources = createSources({ home, platform: 'darwin', env: process.env })
      // 来源 root 由环境变量算出来，完全可能在 home 之外（TELEAGENT_HOME /
      // XDG_DATA_HOME 指向别处）：只按 isInside(home) 把关会把这种合法旁车
      // 整个忽略掉，restore-db --file 随即报"无法确定主库"。
      const underKnownRoot = sources.some((source) => source.roots.some((root) =>
        path.resolve(root) === path.resolve(recorded) || isInside(root, recorded, 'darwin')))
      // 仍要拒绝任意路径：只接受落在 home 或已知来源 root 之下的记录。
      if (underKnownRoot || isInside(home, recorded, 'darwin')) {
        // 1) 记录在已知来源 root 之下（teleagent 多账号 / workspaceStorage 等）
        for (const source of sources) {
          if (source.roots.some((root) =>
            path.resolve(root) === path.resolve(recorded) || isInside(root, recorded, 'darwin'))) {
            return { source: source.id, sourceLabel: source.label, root: recorded }
          }
        }
        // 2) 记录在 home 之下、是可识别的 DB 文件（crush 每项目 .crush/crush.db
        //    由 projects.json 发现、不在 source.roots 里）。
        if (/\.(db|sqlite)$/i.test(recorded)) {
          const label = sources.find((s) => s.id === path.basename(recorded, path.extname(recorded)))?.label
            || sources.find((s) => recorded.split(path.sep).includes(s.id))?.label
            || path.basename(recorded, path.extname(recorded))
          return { source: path.basename(recorded, path.extname(recorded)), sourceLabel: label, root: recorded }
        }
      }
    }
  } catch { /* 无旁车：回退 basename 匹配 */ }
  const base = path.basename(backupFile)
  const sources = createSources({ home, platform: 'darwin', env: process.env })
  const matches = []
  for (const source of sources) {
    for (const root of source.roots) {
      if (path.basename(root) === base && existsSync(root)) {
        matches.push({ source: source.id, sourceLabel: source.label, root })
      }
    }
  }
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    throw new Error(`多个当前库同名（${matches.map((m) => m.root).join('; ')}），无法自动匹配。请手动恢复。`)
  }
  return null
}

/** 这份备份快照是**哪一次清理**写出的：扫描活动日志里的 clean 记录，找出
 *  dbDeletions 中 backup（或 CLI 镜像的 cliBackup）经目录迁移换算后等于该快照
 *  的那几条，返回它们删掉的会话 id（去重）。没有任何记录引用它时返回 null
 *  ——调用方退回"补回主库里所有缺失的会话"，并把范围说清楚。 */
async function journaledIdsForBackup(home, prefs, target) {
  const targetR = path.resolve(target)
  const same = (recorded) => {
    if (typeof recorded !== 'string' || !recorded) return false
    return path.resolve(relocatedPath(prefs, recorded)) === targetR
  }
  const ids = new Set()
  let found = false
  for (const entry of (await listEntries(home, { limit: 0, action: 'clean' })).entries) {
    // 便宜的预筛：这次清理的记录里没有目标快照时，不必再去读每个 .source 旁车。
    // 运行日志可以很长（每条 clean 都带几份备份），逐条读旁车会让「恢复此备份」
    // 点下去之后卡十几秒。
    const recorded = Array.isArray(entry.backups) ? entry.backups : []
    const maybe = recorded.some((b) => same(b))
      || (Array.isArray(entry.dbDeletions)
        && entry.dbDeletions.some((d) => d && (same(d.backup) || same(d.cliBackup))))
    if (!maybe) continue
    for (const d of await linkedDbDeletions(home, prefs, entry)) {
      if (!same(d.backup) && !same(d.cliBackup)) continue
      found = true
      for (const id of d.ids || []) ids.add(String(id))
    }
  }
  // 记录里没有任何会话 id（空的删除清单）：不能据此"只恢复 0 个"——那会退化成
  // restoreSessions 的"全部缺失"分支却又不给范围提示。按"没有可用记录"处理。
  return found && ids.size > 0 ? [...ids] : null
}

async function commandRestoreDb(flags) {
  const { home } = resolveContext(flags)
  const prefs = await loadPrefs(home)
  const backupsRoot = backupDirPath(home, prefs)
  // Validate --file BEFORE the empty-dir early return, so a requested snapshot
  // is never silently ignored.
  if (flags.file !== undefined) {
    const requested = path.resolve(String(flags.file))
    if (!isInside(backupsRoot, requested, 'darwin')) {
      throw new Error(`备份文件不在备份目录内: ${requested}`)
    }
    if (!(await lstatOrNull(requested))) {
      throw new Error(`备份文件不存在: ${requested}`)
    }
  }
  const files = await listBackups(backupsRoot)
  if (files.length === 0) {
    return { restored: 0, message: '没有数据库备份。' }
  }
  const withTime = []
  for (const file of files) {
    const st = await lstatOrNull(file)
    withTime.push({ file, mtime: st ? st.mtimeMs : 0 })
  }
  withTime.sort((a, b) => b.mtime - a.mtime)

  // Default: the newest backup. --file restores a specific snapshot (the
  // quarantine window lists every backup and lets the user pick one).
  const target = flags.file ? path.resolve(String(flags.file)) : withTime[0].file
  const live = await findLiveDbForBackup(target, home)
  const liveDb = live ? live.root : null
  if (!liveDb) throw new Error(`无法确定该备份对应的主库（按文件名匹配当前扫描结果失败）：${target}`)
  // 「恢复此备份」= 撤销生成这份快照的那一次清理，而不是"把主库里所有缺失的
  // 会话都复活"。restoreSessions(..., null) 会把之后另一次清理删掉的会话也一并
  // 带回来——用户点 S1 的按钮，S2 删的会话却回来了。有日志记录时只补回那几条。
  const recordedIds = await journaledIdsForBackup(home, prefs, target)
  const res = recordedIds
    ? await restoreSessions(target, liveDb, recordedIds, { allowMissing: true })
    : await restoreSessions(target, liveDb, null)
  if (res.restored > 0) {
    await journalEntry(home, {
      action: 'restore-db',
      backup: target,
      liveDb,
      restored: res.restored,
    })
  }
  const scopeNote = recordedIds
    ? null
    : '这份备份没有对应的运行日志记录（当时日志已关闭或记录已被删除），已恢复主库中所有缺失的会话'
  return {
    restored: res.restored,
    backup: target,
    liveDb,
    // 主库与备份内容一致时 GUI 显示 message；范围提示（"恢复了全部缺失会话"）
    // 必须同样可见，成功时也要带上——否则用户不知道这次恢复的范围比预期大。
    message: res.restored === 0
      ? (scopeNote ? `${scopeNote}（备份与主库内容一致，没有缺失的会话）` : '备份与主库内容一致，没有缺失的会话')
      : scopeNote,
    note: scopeNote,
  }
}

/** List whole-database backups (the quarantine window's 库内备份 section). */
async function commandBackups(flags) {
  const { home } = resolveContext(flags)
  const prefs = await loadPrefs(home)
  const dir = backupDirPath(home, prefs)
  const files = await listBackups(dir)
  const backups = []
  for (const file of files) {
    const st = await lstatOrNull(file)
    let family = null
    try { family = (await detectFamily(file))?.family ?? null } catch { /* unreadable */ }
    let live = null
    try { live = await findLiveDbForBackup(file, home) } catch { live = null }
    backups.push({
      file,
      mtimeMs: st ? st.mtimeMs : 0,
      sizeBytes: st ? st.size : 0,
      family,
      source: live ? live.source : null,
      sourceLabel: live ? live.sourceLabel : null,
      liveDb: live ? live.root : null,
    })
  }
  backups.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return { dir, backups }
}

async function commandPurge(flags) {
  const { home, platform } = resolveContext(flags)
  const prefs = await loadPrefs(home)
  const olderThanDays = numberFlag(flags, 'older-than', prefs.purgeDays || 30)
  const itemIds = flags.items
    ? String(flags.items).split(',').map((s) => s.trim()).filter(Boolean)
    : null
  // 空的 --items 必须直接拒绝：purgeQuarantine 只在 itemIds.length > 0 时走条目级
  // 路径，空数组会静默落到批次级（按 purgeDays 删掉所有超龄批次）。用户明明只
  // 想删"选中的几个条目"，结果整个隔离区被清空。restore 早已这样拒绝。
  if (flags.items !== undefined && (!itemIds || itemIds.length === 0)) {
    throw new Error('--items 没有指定任何条目')
  }
  // purgeQuarantine returns full manifest objects; the JSON contract (and the
  // GUI's PurgeResult) only carries the batch ids.
  const batchIds = (batches) => (Array.isArray(batches) ? batches : [])
    .map((b) => String(b && b.batchId ? b.batchId : b))
    .filter(Boolean)
  if (!boolFlag(flags.apply)) {
    const preview = await purgeQuarantine({
      home, platform, olderThanDays,
      all: boolFlag(flags.all), batchId: flags.batch || null, itemIds, dryRun: true,
    })
    return { dryRun: true, ...preview, batches: batchIds(preview.batches) }
  }
  if (!boolFlag(flags.yes)) throw new Error('清空隔离区必须加 --yes（不可恢复）')
  const result = await purgeQuarantine({
    home, platform, olderThanDays,
    all: boolFlag(flags.all), batchId: flags.batch || null, itemIds, dryRun: false,
  })
  // 明确点名的批次已不存在：不能回报"已删除 1 个批次"。
  if (flags.batch && !itemIds && !result.batches.some((b) => (typeof b === 'string' ? b : b?.batchId) === flags.batch)) {
    throw new Error(`找不到批次: ${flags.batch}（可能已被删除）`)
  }
  await journalEntry(home, {
    action: 'purge',
    removed: result.removed,
    removedItems: result.removedItems ?? null,
    bytes: result.bytes,
    batches: batchIds(result.batches),
  })
  return { ...result, batches: batchIds(result.batches) }
}

/** settings 视图（prefs + 派生路径）：settings 与 protect 命令共用同一返回形状。 */
function settingsView(home, prefs) {
  return {
    ...prefs,
    settingsFile: prefsFile(home),
    journalDir: journalDirPath(home, prefs),
    backupDir: backupDirPath(home, prefs),
    quarantineDir: quarantineDirPath(home, prefs),
    purgeDays: prefs.purgeDays,
  }
}

/** 目录迁移的"归属"策略：只搬工具自己写出的条目。用户可能把数据目录指向
 *  ~/Documents 这类真实目录（里面是用户自己的文档、照片），之后又改回默认——
 *  按"搬走旧目录里的每一个条目"处理会把用户的文件整体搬进数据目录。
 *
 *  日志目录：activity-YYYY-MM.jsonl（journal.appendEntry 的唯一文件名）。
 *  备份目录：时间戳命名的快照目录（db-backups/<stamp>/，与
 *    pruneOldBackups 的判据一致）；index-backups 不在备份目录里。
 *  隔离区目录：带 manifest.json 的批次目录；history/<stamp> 只在它自己带
 *   清单时算本工具的。 */
function ownedEntryPolicy(key) {
  if (key === 'logDir') {
    return async (name) => /^activity-\d{4}-\d{2}\.jsonl$/i.test(name)
  }
  if (key === 'backupDir') {
    return async (name, dirent) => dirent.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(name)
  }
  if (key === 'quarantineDir') {
    const hasManifest = async (dir) => Boolean(await lstatOrNull(path.join(dir, 'manifest.json')))
    return async (name, dirent, dirPath) => {
      if (!dirent.isDirectory()) return false
      if (await hasManifest(path.join(dirPath, name))) return true
      // history/<stamp>：history 本身没有清单，但它的子目录是隔离批次。
      if (name === 'history') {
        let children = []
        try { children = await fsp.readdir(path.join(dirPath, name), { withFileTypes: true }) } catch { return false }
        for (const child of children) {
          if (child.isDirectory() && await hasManifest(path.join(dirPath, name, child.name))) return true
        }
      }
      return false
    }
  }
  return null
}

async function commandSettings(flags) {
  const { home } = resolveContext(flags)
  let prefs = await loadPrefs(home)
  const patch = {}
  if (flags['activity-log'] !== undefined) {
    const value = String(flags['activity-log']).toLowerCase()
    if (!['on', 'off'].includes(value)) throw new Error('--activity-log 取值必须是 on 或 off')
    patch.activityLog = value === 'on'
  }
  if (flags['agent-view'] !== undefined) {
    const value = String(flags['agent-view']).toLowerCase()
    if (!['tabs', 'rail'].includes(value)) throw new Error('--agent-view 取值必须是 tabs 或 rail')
    patch.agentView = value
  }
  if (flags['purge-days'] !== undefined) {
    // 空串 / 纯空白不是"0"：Number('') 是 0，会被下面的校验当成非法值，但报错
    // 原因（"需要正整数"）掩盖了真正的问题（没给值）。先明确拒绝空值。
    if (String(flags['purge-days']).trim() === '') throw new Error('--purge-days 需要一个数字')
    const n = Number(flags['purge-days'])
    // 严格正整数：0.4 之类的小数会被 Math.round 归零，使默认 purge 变成
    // "清空一切"，必须在此拒绝。
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      throw new Error('--purge-days 需要正整数（≥ 1）')
    }
    patch.purgeDays = n
  }
  if (flags['backup'] !== undefined) {
    const value = String(flags['backup']).toLowerCase()
    if (!['on', 'off'].includes(value)) throw new Error('--backup 取值必须是 on 或 off')
    patch.backup = value === 'on'
  }
  if (flags['backup-keep'] !== undefined) {
    // 空串此前被 Number('') 变成 0，而 0 的含义是"不限制保留份数"——一次手误
    // 就让备份无限堆积。空值必须报错，不能当成合法的 0。
    if (String(flags['backup-keep']).trim() === '') throw new Error('--backup-keep 需要一个数字')
    const n = Number(flags['backup-keep'])
    // 整数 >= 0；0 = 不限制保留份数。
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
      throw new Error('--backup-keep 需要非负整数（0 = 不限制）')
    }
    patch.backupKeep = n
  }
  for (const key of ['log-dir', 'backup-dir', 'quarantine-dir']) {
    if (flags[key] !== undefined) {
      const value = String(flags[key]).trim()
      patch[key.replace(/-dir$/, 'Dir')] = !value || value === 'default' ? null : path.resolve(value)
    }
  }
  // 备份目录不能指向工具自己的两个特殊子目录：index-backups 里是索引同步快照
  // （listBackups 会把它整个排除，backups 列表随即变成 0 条），quarantine 里是
  // 被隔离的会话数据（当成备份恢复会把隔离副本塞回主库）。两者都会让两个目录
  // 合并成同一个，此后隔离/备份互相污染。
  // 与隔离区目录重叠的情况交给下面的互斥检查报（那条错误更准确地说明了冲突
  // 对象），这里只拦"名字就是内部目录、但并不与当前隔离区重叠"的误选。
  const reservedBackupDirName = patch.backupDir
    ? path.basename(patch.backupDir).toLowerCase()
    : null
  const beforeDirs = {
    logDir: journalDirPath(home, prefs),
    backupDir: backupDirPath(home, prefs),
    quarantineDir: quarantineDirPath(home, prefs),
  }
  // 迁移预检必须在 savePrefs 之前：否则 prefs 已指向新目录而迁移失败时
  // （典型：误选嵌套目录），旧批次会从隔离区窗口里"消失"。
  const plannedDirs = (() => {
    const hypothetical = { ...prefs, ...patch }
    return {
      logDir: journalDirPath(home, hypothetical),
      backupDir: backupDirPath(home, hypothetical),
      quarantineDir: quarantineDirPath(home, hypothetical),
    }
  })()
  const changedKeys = Object.keys(beforeDirs).filter((key) => beforeDirs[key] !== plannedDirs[key])
  for (const key of changedKeys) {
    assertMovable(beforeDirs[key], plannedDirs[key])
  }
  // 隔离区与备份目录不能相同、也不能互相嵌套：隔离批次和备份快照的目录名是同一
  // 种时间戳，重叠后备份保留策略会把还没恢复的隔离批次当成最旧快照删掉，备份
  // 列表里也会混进被隔离的会话库。只在改动这两个目录时校验，不去打断与目录
  // 无关的设置变更。
  if (('quarantineDir' in patch || 'backupDir' in patch)
      && dirsOverlap(plannedDirs.quarantineDir, plannedDirs.backupDir)) {
    throw new Error(`隔离区目录与备份目录不能相同或互相嵌套（${plannedDirs.quarantineDir} · ${plannedDirs.backupDir}）：请各选一个独立目录（未做任何改动）`)
  }
  if (reservedBackupDirName === 'index-backups' || reservedBackupDirName === 'quarantine') {
    throw new Error(`备份目录不能使用 ${reservedBackupDirName}（这是工具自己的内部目录：索引同步快照 / 隔离区），请另选一个目录（未做任何改动）`)
  }
  // 目标目录先全部建好再开始搬：mkdir 失败（权限/磁盘满/路径是文件）发生在
  // 任何搬移之前，不会留下"第一个目录已迁走、prefs 仍指向旧位置"的半迁移。
  for (const key of changedKeys) {
    try {
      await fsp.mkdir(plannedDirs[key], { recursive: true })
    } catch (err) {
      throw new Error(`目录 ${key} 无法迁移到 ${plannedDirs[key]}（未做任何改动）: ${err.message || err}`)
    }
  }
  // 先迁移、后落盘：迁移失败时 prefs 仍指向旧目录，批次/备份/日志不会在
  // GUI 里"消失"。嵌套目录已由上面的 assertMovable 提前拒绝。
  // dirMoveRecords：实际发生过的目录迁移，写进设置供日志路径换算（见
  // prefs.relocatedPath）。
  const dirMoveRecords = []
  for (const key of changedKeys) {
    const r = await moveDirContents(beforeDirs[key], plannedDirs[key], {
      ownedEntry: ownedEntryPolicy(key),
    })
    let rewritten = 0
    const manifestFailed = []
    if (key === 'quarantineDir') {
      const rw = await rewriteQuarantineManifests(plannedDirs[key], beforeDirs[key], plannedDirs[key])
      rewritten = rw.rewritten
      manifestFailed.push(...rw.failed)
    }
    if (r.failed.length > 0) {
      console.error(`⚠ ${key} 有 ${r.failed.length} 项未能迁移、仍留在旧目录（${beforeDirs[key]}）：${r.failed.slice(0, 3).join('、')}${r.failed.length > 3 ? '…' : ''}`)
    }
    // 目标目录里已有同名项：按"不覆盖"约定留在旧目录。prefs 随即指向新目录，
    // 不说一声它们就从界面上消失了。
    if (r.conflicts.length > 0) {
      console.error(`⚠ ${key} 有 ${r.conflicts.length} 项目标目录已有同名项、未覆盖、仍留在旧目录（${beforeDirs[key]}）：${r.conflicts.slice(0, 3).join('、')}${r.conflicts.length > 3 ? '…' : ''}`)
    }
    // 不属于本工具的条目（用户自己放进这个目录的文档、照片……）：原地不动，
    // 但必须说一声——用户把数据目录指到 ~/Documents 之后又改回来，最容易以为
    // 自己的文件被搬走了。
    if (r.foreign.length > 0) {
      console.error(`⚠ ${key} 有 ${r.foreign.length} 项不是本工具的数据、已原样留在旧目录（${beforeDirs[key]}）：${r.foreign.slice(0, 3).join('、')}${r.foreign.length > 3 ? '…' : ''}`)
    }
    for (const manifestPath of manifestFailed) {
      console.error(`⚠ 隔离清单未能重写路径，请在「隔离区」窗口确认后手动处理: ${manifestPath}`)
    }
    if (r.moved > 0) dirMoveRecords.push({ kind: key, from: beforeDirs[key], to: plannedDirs[key] })
    if (r.moved > 0 || rewritten > 0) {
      console.error(`✓ ${key} 已迁移 ${r.moved} 项 · 重写 manifest ${rewritten} 个（${beforeDirs[key]} → ${plannedDirs[key]}）`)
    }
  }
  if (dirMoveRecords.length > 0) {
    patch.dirMoves = [...(prefs.dirMoves || []), ...dirMoveRecords].slice(-20)
  }
  if (Object.keys(patch).length) {
    try {
      prefs = await savePrefs(home, patch)
    } catch (err) {
      if (changedKeys.length > 0) {
        // 数据已经搬到新位置，必须把去向说清楚——否则用户只看到一个保存失败。
        throw new Error(`数据目录已迁移到新位置，但设置保存失败: ${err.message || err}\n已迁移: ${changedKeys.map((key) => `${key} → ${plannedDirs[key]}`).join('；')}\n请检查 ${prefsFile(home)} 是否可写后重试（数据未丢失）`)
      }
      throw err
    }
  }
  return settingsView(home, prefs)
}

async function commandLog(flags) {
  const { home } = resolveContext(flags)
  const limit = numberFlag(flags, 'limit', 20)
  const action = flags.action ? String(flags.action).toLowerCase() : null
  if (action && !JOURNAL_ACTIONS.includes(action)) {
    throw new Error(`未知动作: ${action}（可选 ${JOURNAL_ACTIONS.join(', ')}）`)
  }
  if (boolFlag(flags.open)) {
    const { dir } = await listEntries(home, { limit: 0 })
    await fsp.mkdir(dir, { recursive: true }).catch(() => {})
    spawn('open', [dir], { detached: true, stdio: 'ignore' }).unref()
    return { opened: dir }
  }
  const { dir, files, entries } = await listEntries(home, { limit, action })
  return { dir, files, entries }
}

/** Delete journal records by stable line ids (the log window's deletion ops,
 * covering single and multi-selection across all monthly files). */
async function commandLogDelete(flags) {
  const { home } = resolveContext(flags)
  const prefs = await loadPrefs(home)
  const dir = journalDirPath(home, prefs)
  const idText = flags.ids ?? flags.id
  const ids = new Set(
    idText ? String(idText).split(',').map((s) => s.trim()).filter(Boolean) : [],
  )
  if (ids.size === 0) throw new Error('log-delete 需要 --id 或 --ids')
  let names = []
  try {
    names = (await fsp.readdir(dir)).filter((n) => /^activity-\d{4}-\d{2}\.jsonl$/i.test(n)).sort()
  } catch { /* no journal dir yet */ }
  let removed = 0
  const files = []
  for (const name of names) {
    const file = path.join(dir, name)
    let settled = false
    let removedHere = 0
    for (let attempt = 0; attempt < 8; attempt++) {
      const text = await fsp.readFile(file, 'utf8').catch(() => null)
      if (text === null) { settled = true; break }
      const kept = []
      let hit = 0
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        if (ids.has(lineId(line.trim()))) { hit++; continue }
        kept.push(line.trim())
      }
      if (hit === 0) { settled = true; break }
      // 删除是读-改-写：写回前核对文件没有在计算期间被另一个清理进程追加。
      // 有变化就基于最新内容重算，不能拿旧快照覆盖掉刚追加的记录。
      const current = await fsp.readFile(file, 'utf8').catch(() => null)
      if (current !== text) continue
      // 原子替换：直接覆盖写时若中途失败，整个月度日志会损坏。
      await writeFileAtomic(file, kept.join('\n') + (kept.length ? '\n' : ''))
      removedHere = hit
      settled = true
      break
    }
    if (!settled) {
      throw new Error(`日志文件正被其他程序持续改写，已放弃删除: ${file}`)
    }
    if (removedHere > 0) {
      removed += removedHere
      files.push(file)
    }
  }
  if (removed === 0) throw new Error('未找到匹配的日志记录（可能已被删除）')
  return { removed, files }
}

/** Wipe every monthly journal file (the log window's 清空日志). */
async function commandLogClear(flags) {
  if (!boolFlag(flags.yes)) throw new Error('清空日志必须加 --yes（不可恢复）')
  const { home } = resolveContext(flags)
  const prefs = await loadPrefs(home)
  const dir = journalDirPath(home, prefs)
  let removed = 0
  let names = []
  try {
    names = (await fsp.readdir(dir)).filter((n) => /^activity-\d{4}-\d{2}\.jsonl$/i.test(n))
    for (const name of names) {
      await fsp.rm(path.join(dir, name), { force: true })
      removed++
    }
  } catch { /* no journal dir yet */ }
  return { removed, dir }
}

/** 保护清单：把工件 id 加入/移出 prefs.protectedIds（GUI 右键入口）。 */
async function commandProtect(flags) {
  const { home } = resolveContext(flags)
  const ids = String(flags.ids || '').split(',').map((v) => v.trim()).filter(Boolean)
  if (ids.length === 0) throw new Error('protect 需要 --ids <id,id,…>')
  const off = boolFlag(flags.off)
  const prefs = await loadPrefs(home)
  const set = new Set(prefs.protectedIds || [])
  // changed 如实反映真正改动的条数：取消保护时此前恒为 0，界面无法区分
  // "取消了 3 个"和"一个都没取消（本来就没保护）"。
  let changed = 0
  for (const id of ids) {
    if (off) {
      if (set.delete(id)) changed++
    } else if (!set.has(id)) {
      set.add(id)
      changed++
    }
  }
  if (off) {
    // 旧口径的保护标记（每个文件一个 id 的版本存的）挂在这些会话的 aliasIds 上：
    // 取消保护必须一并移除，否则界面上取消了、会话仍然受保护，而且再也没法从界面
    // 解除。需要一次扫描把当前 id 对应到它的文件；扫不到（会话已不在）就只动当前 id。
    const result = await scan({ home, platform: 'darwin', env: process.env })
    const wanted = new Set(ids)
    for (const artifact of result.artifacts) {
      if (!wanted.has(artifact.id)) continue
      for (const alias of artifact.aliasIds || []) if (set.delete(alias)) changed++
    }
  }
  // 返回全量 prefs（GUI 忽略此返回；契约测试用 PrefsResult 形状解码）。
  const next = await savePrefs(home, { protectedIds: [...set] })
  return { ...settingsView(home, next), changed }
}

/** 会话内容预览：首尾若干条 (role, text) 消息（文件会话；库内会话提示走备份恢复）。 */
async function commandPreview(flags) {
  const id = String(flags.id || flags._[0] || '')
  if (!id) throw new Error('preview 需要 --id <工件id>')
  const { home } = resolveContext(flags)
  const prefs = await loadPrefs(home)
  const sources = createSources({ home, platform: 'darwin', env: process.env })
  // 预览必须能找到界面上列出的任何会话：日志/缓存类条目只有 --include-aux 才会
  // 被枚举，而 GUI 调预览时不带筛选参数——不强制枚举的话，这类会话右键预览
  // 一律报"找不到该会话"。候选筛选在这里无关紧要（预览只取标题与消息）。
  const result = await scan({ ...scanOptions(flags, sources, prefs), includeAux: true })
  const freshById = new Map(result.artifacts.map((a) => [a.id, a]))
  const artifact = freshById.get(id)
  if (!artifact) throw new Error(`找不到该会话（可能已被清理或被过滤）：${id}`)
  const base = {
    id,
    source: artifact.source,
    sourceLabel: artifact.sourceLabel || artifact.source,
    primary: artifact.primary,
    kind: artifact.kind,
  }
  if (artifact.kind !== 'session' && artifact.kind !== 'subagent') {
    return { ...base, title: '', messages: [], note: '该类型暂不支持预览' }
  }
  const candidateIds = new Set(result.candidates.map((a) => a.id))
  const cache = await loadScanCache(home)
  const inventory = await buildInventory(result, { candidateIds, cache })
  await saveScanCache(home, cache)
  const item = inventory.sources
    .flatMap((s) => s.projects.flatMap((p) => p.artifacts))
    .find((a) => a.id === id)
  const records = await sessionPreviewRecords(artifact)
  const messages = previewMessagesFromRecords(records, artifact.source)
  // truncated 的含义是"消息比预览显示的多"。records 里还混着工具调用、元数据等
  // 非消息记录，按 messages.length < records.length 判断几乎恒为真，预览窗口
  // 于是总挂着"仅显示首尾部分消息"——用户看不出到底有没有被截断。按消息口径
  // 重新数一遍（同一解析器、不设上限）。
  const allMessages = previewMessagesFromRecords(records, artifact.source, Number.MAX_SAFE_INTEGER)
  return {
    ...base,
    title: item?.title || '',
    messages,
    recordCount: records.length,
    truncated: allMessages.length > messages.length,
  }
}

/** 统计：聚合全部活动日志（clean/restore/restore-db/purge）。 */
async function commandStats(flags) {
  const { home } = resolveContext(flags)
  const { dir, entries } = await listEntries(home, { limit: 0 })
  const totals = {
    cleanRuns: 0, quarantined: 0, quarantinedBytes: 0, dbDeleted: 0,
    restoreRuns: 0, restored: 0, restoreDbRuns: 0, restoredDb: 0,
    purgeRuns: 0, purgedBatches: 0, purgedBytes: 0,
  }
  const bySource = new Map()
  const byMonth = new Map()
  const bumpMonth = (month, bytes) => {
    const cur = byMonth.get(month) || { runs: 0, bytes: 0 }
    cur.runs++; cur.bytes += bytes
    byMonth.set(month, cur)
  }
  for (const e of entries) {
    const month = String(e.time || '').slice(0, 7) || 'unknown'
    if (e.action === 'clean') {
      totals.cleanRuns++
      totals.quarantined += e.quarantined ?? 0
      totals.quarantinedBytes += e.quarantinedBytes ?? 0
      totals.dbDeleted += e.dbDeleted ?? 0
      bumpMonth(month, e.quarantinedBytes ?? 0)
      for (const it of e.items || []) {
        const src = it.source || 'unknown'
        const cur = bySource.get(src) || { items: 0, bytes: 0 }
        cur.items++; cur.bytes += it.sizeBytes ?? 0
        bySource.set(src, cur)
      }
    } else if (e.action === 'restore') {
      totals.restoreRuns++; totals.restored += e.restored ?? 0
    } else if (e.action === 'restore-db') {
      totals.restoreDbRuns++; totals.restoredDb += e.restored ?? 0
    } else if (e.action === 'purge') {
      totals.purgeRuns++
      totals.purgedBatches += e.removed ?? 0
      totals.purgedBytes += e.bytes ?? 0
      bumpMonth(month, e.bytes ?? 0)
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    journalDir: dir,
    journalEntries: entries.length,
    totals,
    bySource: [...bySource.entries()]
      .map(([source, v]) => ({ source, ...v }))
      .sort((a, b) => b.bytes - a.bytes || b.items - a.items),
    byMonth: [...byMonth.entries()]
      .map(([month, v]) => ({ month, ...v }))
      .sort((a, b) => a.month.localeCompare(b.month)),
  }
}

async function commandDoctor(flags) {
  const { home, platform, env } = resolveContext(flags)
  const sources = createSources({ home, platform, env })
  const prefs = await loadPrefs(home)
  const roots = []
  for (const source of sources) {
    for (const root of source.roots) {
      const st = await lstatOrNull(root)
      roots.push({ source: source.id, root, exists: Boolean(st) })
    }
  }
  // 使用用户覆盖后的隔离区目录（与 settings/quarantine 一致）：此前硬编码默认
  // 路径，自定义隔离区后 doctor 会报告错误位置、且只检查默认目录可写性。
  const qDir = quarantineDirPath(home, prefs)
  const errors = []
  try {
    await fsp.mkdir(qDir, { recursive: true })
    const probe = path.join(qDir, `.probe-${process.pid}`)
    await fsp.writeFile(probe, 'ok')
    await fsp.rm(probe)
  } catch (err) {
    errors.push(`隔离区不可写: ${qDir} (${err.message})`)
  }
  let freeBytes = 0
  try {
    const stat = await fsp.statfs(home)
    freeBytes = Number(stat.bavail) * Number(stat.bsize)
  } catch { /* statfs unavailable: not fatal */ }
  const sqliteAvailable = Boolean(process.getBuiltinModule('node:sqlite')?.DatabaseSync)
  return {
    platform,
    node: process.version,
    home,
    roots,
    quarantineDir: qDir,
    backupDir: backupDirPath(home, prefs),
    journalDir: journalDir(home, prefs),
    settingsFile: prefsFile(home),
    sqliteAvailable,
    freeBytes,
    errors,
  }
}

export async function runEngine(argv = process.argv.slice(2)) {
  const { command, flags } = parseArgs(argv)
  if (!command) throw new Error('缺少内部命令（inventory/clean/restore/restore-db/purge/batches/backups/settings/log/log-delete/log-clear/protect/preview/stats/doctor）')
  switch (command) {
    case 'inventory': return commandInventory(flags)
    case 'clean': return commandClean(flags)
    case 'restore': return commandRestore(flags)
    case 'restore-db': return commandRestoreDb(flags)
    case 'purge': return commandPurge(flags)
    case 'settings': return commandSettings(flags)
    case 'log': return commandLog(flags)
    case 'doctor': return commandDoctor(flags)
    case 'batches': return listBatches({ home: path.resolve(flags.home || os.homedir()), platform: 'darwin' })
    case 'backups': return commandBackups(flags)
    case 'log-delete': return commandLogDelete(flags)
    case 'log-clear': return commandLogClear(flags)
    case 'protect': return commandProtect(flags)
    case 'preview': return commandPreview(flags)
    case 'stats': return commandStats(flags)
    default:
      throw new Error(`未知内部命令: ${command}（本程序只提供 Mac GUI 内部引擎）`)
  }
}

export function main(argv = process.argv.slice(2)) {
  runEngine(argv).then((raw) => {
    // 输出前统一清洗字符串：真实会话文件里可能出现孤立代理项（截断的 emoji、
    // 拼接写入），JSON.stringify 会把它们写成 `"\ud800"`——Foundation 的
    // JSONSerialization 会因此拒绝整份文档，GUI 一条会话都看不到。文件里的
    // 原始数据不改，只在交给界面的 JSON 里替换成 U+FFFD。
    const result = wellFormedDeep(raw)
    if (boolFlag(result?.dryRun)) {
      console.log(JSON.stringify(result, null, 2))
      return
    }
    const wantJson = argv.includes('--json')
    if (wantJson) {
      console.log(JSON.stringify(result, null, 2))
      return
    }
    if (result && typeof result === 'object' && Array.isArray(result.entries)) {
      console.log(`运行日志（最近 ${result.entries.length} 条 · ${result.dir}）`)
      for (const rec of result.entries) {
        console.log()
        console.log(formatEntry(rec))
      }
      return
    }
    console.log(JSON.stringify(result, null, 2))
  }).catch((err) => {
    console.error(`错误: ${err && err.message ? err.message : err}`)
    process.exitCode = 1
  })
}

export { formatBytes }
