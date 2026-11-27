#!/usr/bin/env node
// 清理引擎：仅供 AgentSessionCleaner.exe（GUI）与测试内部调用，
// 不再提供面向用户的终端命令。用户界面只有 GUI。
//
// GUI → 引擎调用一览：
//   inventory --json [--all] [--include-subagents] [--include-aux] [--include-indexed] [--force]
//   clean --selection <file> --json --apply --yes
//   restore --last            （文件批次）
//   restore-db --last         （库内会话）
//   purge --older-than 30 --apply --yes
//   doctor --json
//   settings --json / settings --activity-log on|off
//   log --limit 20

import { existsSync, promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { scan } from './scan.mjs'
import { buildInventory } from './inventory.mjs'
import { createSources } from './registry.mjs'
import { quarantineArtifacts, restoreArtifacts, purgeQuarantine, quarantineVault, restoreQuarantineItems, purgeQuarantineItems } from './quarantine.mjs'
import { deleteSqliteSessions, listSqliteBackupFiles, restoreSqliteSessionsFromBackup, purgeClineIndexRows, purgeWorkBuddyIndexRows, detectSqliteFamily } from './dbmeta.mjs'
import { quarantineRoot } from './safety.mjs'
import {
  backupRootDir, formatBytes, lstatOrNull, parseSize, shortPath, timestamp,
} from './util.mjs'
import { loadSettings, saveSettings, settingsFile, settingsFilePath, setSettingsFile, defaultSettingsFile } from './settings.mjs'
import { appendActivityLog, listActivityEntries, logRootDir, formatActivityEntry, LOG_ACTIONS } from './activitylog.mjs'
import {
  purgeCodexSessionIndex, purgeContinueSessionsIndex, purgeOpenClawSessionsIndex,
  codexIndexFileFor,
} from './indices.mjs'
import { printRestoreResult } from './output.mjs'
import { moveDirContents } from './migrate.mjs'

const BOOLEAN_FLAGS = new Set([
  'json', 'open', 'apply', 'yes', 'all', 'last',
  'include-subagents', 'include-aux', 'include-junk', 'force', 'include-indexed', 'list',
])
const VALUE_FLAGS = new Set([
  'tool', 'older-than', 'min-size', 'limit', 'home', 'batch', 'selection',
  'activity-log', 'log-dir', 'action', 'agent-view', 'backup-before-delete',
  'backup-dir', 'quarantine-dir', 'settings-file', 'confirm', 'items',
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
      flags[body.slice(0, eq)] = body.slice(eq + 1)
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
  return { home, platform: 'win32', env: process.env }
}

// 活动日志失败只提示，不打断清理/恢复本身。
function warnLogResult(res) {
  if (res && !res.written) console.error(`（活动日志未写入: ${res.reason}）`)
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

function dbItemForLog(item) {
  return {
    kind: 'db-session',
    source: item.source,
    title: item.title,
    path: `${item.dbFile}#${item.dbSessionId}`,
    sizeBytes: item.sizeBytes,
  }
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

function numberFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback
  const value = Number(flags[name])
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} 需要非负数字`)
  return value
}

function boolFlag(value) {
  if (typeof value === 'boolean') return value
  return /^(1|true|yes|on)$/i.test(String(value ?? ''))
}

function scanOptions(flags, { forClean = false } = {}) {
  const { home, platform, env } = resolveContext(flags)
  const sources = createSources({ home, platform, env })
  const all = boolFlag(flags.all)
  const toolFilter = toolFilterOf(flags, sources)
  const includeAux = boolFlag(flags['include-aux']) || Boolean(toolFilter && toolFilter.includes('aux'))
  return {
    home,
    platform,
    env,
    sources,
    toolFilter,
    olderThanDays: numberFlag(flags, 'older-than', 90),
    minSize: flags['min-size'] !== undefined ? parseSize(flags['min-size']) : (forClean ? 10 * 1024 ** 2 : 0),
    includeSubagents: boolFlag(flags['include-subagents']),
    includeAux,
    includeJunk: boolFlag(flags['include-junk']),
    all,
    force: boolFlag(flags.force),
    includeIndexed: boolFlag(flags['include-indexed']),
  }
}

async function commandInventory(flags) {
  const options = scanOptions(flags)
  const result = await scan(options)
  // Scan candidates already implement every filter (subagents / indexed /
  // active-lock / age / size / all) — pass them through so the GUI checkboxes
  // behave exactly like the engine flags.
  const inventory = await buildInventory(result, { candidateIds: new Set(result.candidates.map((a) => a.id)) })
  // 压成一行：GUI 每次扫描都解析这段 JSON，几万条会话时缩进会白占几 MB 内存
  // 和几秒 IPC 时间（脚本里再 ConvertFrom-Json 也不需要缩进）。
  console.log(JSON.stringify(inventory))
}

async function commandClean(flags) {
  if (!flags.selection) throw new Error('clean 需要 --selection <选择文件>（GUI 专用模式）')
  const { home } = resolveContext(flags)
  const selFile = path.resolve(String(flags.selection))
  const selection = JSON.parse(await fsp.readFile(selFile, 'utf8'))
  const ids = [...new Set((Array.isArray(selection.ids) ? selection.ids : []).map(String))]
  if (ids.length === 0) {
    console.log('选择为空：没有需要清理的条目。')
    return
  }
  const options = scanOptions(flags, { forClean: true })
  options.all = true
  // 选择文件里带着界面勾选的筛选状态，二次扫描必须用同样的口径，
  // 否则「包含日志/缓存」等来源的条目会被过滤掉，误判为“已不存在”。
  const selOpts = selection.options || {}
  if (selOpts.includeAux) options.includeAux = true
  if (selOpts.includeIndexed) options.includeIndexed = true
  if (selOpts.includeSubagents) options.includeSubagents = true
  if (selOpts.force) options.force = true
  const result = await applySelectionIds(ids, options)
  if (flags.json) {
    console.log(JSON.stringify({
      ok: true,
      quarantined: result.quarantined,
      quarantinedBytes: result.quarantinedBytes,
      dbDeleted: result.dbDeleted,
      backups: result.backups.map((b) => b.path),
      indexSync: result.indexSync || [],
      // 占用：lockedFiles = 部分跳过的文件数（其余已清理）；skippedBusy = 整条跳过
      lockedFiles: result.lockedFiles || 0,
      skippedBusy: result.skippedBusy || [],
    }, null, 2))
    return
  }
  console.error(`✓ 已隔离 ${result.quarantined} 个会话文件（${formatBytes(result.quarantinedBytes)}）`)
  console.error(`✓ 已删除 ${result.dbDeleted} 个库内会话`)
  for (const b of result.backups) console.error(`  整库备份: ${b.path}`)
  if (result.backupSkipped && result.dbDeleted > 0) {
    console.error('  注意：「删除前备份」已关闭，本次未生成整库备份，这些会话无法用恢复功能找回。')
  }
  console.error('如需还原库内会话：GUI「恢复最近清理」，或把备份 .db 复制回原路径。')
}

async function commandRestore(flags) {
  const { home, platform } = resolveContext(flags)
  const settings = await loadSettings(home)
  const itemId = flags._[0] || null
  // 隔离区为空属于正常状态（还没清理过），按提示处理而不是报错
  let results
  try {
    results = await restoreArtifacts({
      home,
      platform,
      rootDir: settings.quarantineDir || null,
      itemId,
      batchId: flags.batch || null,
      last: boolFlag(flags.last),
      all: boolFlag(flags.all),
    })
  } catch (err) {
    if (/没有可恢复的隔离批次/.test(err.message)) {
      console.log('没有可恢复的隔离批次（还没有清理过，或隔离区已被清空）。')
      return
    }
    throw err
  }
  printRestoreResult(results, { home, platform })
  const restoredItems = results.filter((r) => r.restored)
  if (restoredItems.length) {
    warnLogResult(await appendActivityLog(home, {
      action: 'restore',
      batch: flags.batch || null,
      restored: restoredItems.length,
      skipped: results.filter((r) => r.skipped).length,
      items: restoredItems.map((r) => ({
        source: r.item.source || '',
        title: path.basename(r.item.primary),
        path: r.item.primary,
        sizeBytes: r.item.sizeBytes ?? 0,
      })),
    }))
  }
}

async function commandRestoreDb(flags) {
  const { home } = resolveContext(flags)
  const settings = await loadSettings(home)
  // 主位置：设置里的备份目录（默认终端文件目录的 db-backups\）；为空时回退默认位置与旧布局
  const backupsRoot = backupRootDir(settings)
  let files = await listSqliteBackupFiles(backupsRoot)
  if (files.length === 0) {
    const candidates = [...new Set([
      backupRootDir(),                              // 终端文件旁的默认位置
      path.join(quarantineRoot(home), 'db-backups'), // 更早的旧布局
    ])].filter((p) => p.toLowerCase() !== backupsRoot.toLowerCase())
    for (const candidate of candidates) {
      files = await listSqliteBackupFiles(candidate)
      if (files.length > 0) break
    }
  }
  if (files.length === 0) {
    console.log('没有数据库备份。')
    return
  }
  const withTime = []
  for (const f of files) {
    const st = await lstatOrNull(f)
    withTime.push({ file: f, mtime: st ? st.mtimeMs : 0 })
  }
  withTime.sort((a, b) => b.mtime - a.mtime)

  // 恢复最新一份「可合并」备份中、当前主库缺失的会话。
  // 主库定位优先读 sidecar（.restore.json 记录主库绝对路径），无 sidecar 再按文件名匹配。
  // 注意：备份根里还有加密库整库备份（detect 不可识别）和 Trae 快照备份（只能整文件还原），
  // 这两类无法按会话合并——自动顺延到下一份，避免 restore-db 被无关备份卡死。
  const skipped = []
  let target = null
  let targetIndex = -1
  let liveDb = null
  for (let i = 0; i < withTime.length; i += 1) {
    const w = withTime[i]
    const fam = await detectSqliteFamily(w.file).catch(() => null)
    if (!fam || fam.family === 'trae') {
      skipped.push(w.file)
      continue
    }
    let cand = await readRestoreSidecar(w.file)
    if (cand && !existsSync(cand)) {
      skipped.push(w.file)
      continue
    }
    if (!cand) {
      cand = await findLiveDbForBackup(w.file, home)
      if (!cand) {
        skipped.push(w.file)
        continue
      }
    }
    target = w.file
    targetIndex = i
    liveDb = cand
    break
  }
  if (!target) {
    throw new Error('备份目录里的备份都无法按会话合并恢复（多为整库备份，请手动复制回原路径）。')
  }
  const res = await restoreSqliteSessionsFromBackup(target, liveDb, null)
  console.log(`✓ 已从备份恢复 ${res.restored} 个会话到 ${liveDb}`)
  if (res.restored === 0) console.log('（备份与主库内容一致，没有缺失的会话）')
  // 「更早未恢复的备份」= 目标之后、且不在 skipped 里的备份。不能写死
  // withTime.slice(1, 4)：前面若有被跳过的备份，那个区间会列出被跳过的文件。
  const olderPending = withTime.slice(targetIndex + 1).map((w) => w.file).filter((f) => !skipped.includes(f))
  if (skipped.length > 0) {
    console.log(`提示：跳过了 ${skipped.length} 份无法按会话合并的备份（整库/快照类，可手动复制回原路径）：`)
    for (const s of skipped.slice(0, 3)) console.log(`  ${s}`)
    if (skipped.length > 3) console.log(`  … 等共 ${skipped.length} 份`)
  }
  if (olderPending.length > 0) {
    console.log(`提示：另有 ${olderPending.length} 份更早的备份未恢复（restore-db 每次只恢复最新一份）：`)
    for (const f of olderPending.slice(0, 3)) console.log(`  ${f}`)
    if (olderPending.length > 3) console.log(`  … 等共 ${olderPending.length} 份`)
  }
  if (res.restored > 0) {
    warnLogResult(await appendActivityLog(home, {
      action: 'restore-db',
      backup: target,
      liveDb,
      restored: res.restored,
    }))
  }
}

async function findLiveDbForBackup(backupFile, home) {
  const base = path.basename(backupFile)
  const sources = createSources({ home, env: process.env })
  const matches = []
  for (const source of sources) {
    for (const root of source.roots) {
      if (path.basename(root) === base && existsSync(root)) matches.push({ source: source.id, root })
    }
  }
  if (matches.length === 1) return matches[0].root
  if (matches.length > 1) throw new Error(`多个当前库同名（${matches.map(m => m.root).join('; ')}），无法自动匹配。请手动恢复。`)
  return null
}

/** 读取备份旁的 .restore.json sidecar（记录主库绝对路径），不存在返回 null。 */
async function readRestoreSidecar(backupFile) {
  try {
    const raw = await fsp.readFile(backupFile + '.restore.json', 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && parsed.liveDb ? String(parsed.liveDb) : null
  } catch {
    return null
  }
}

async function commandPurge(flags) {
  const { home, platform } = resolveContext(flags)
  const settings = await loadSettings(home)
  const olderThanDays = numberFlag(flags, 'older-than', 30)
  if (!flags.apply) {
    const preview = await purgeQuarantine({
      home,
      platform,
      rootDir: settings.quarantineDir || null,
      olderThanDays,
      all: boolFlag(flags.all),
      batchId: flags.batch || null,
      dryRun: true,
    })
    if (preview.batches.length === 0) {
      console.log('没有符合条件的隔离批次。')
      return
    }
    console.log(`将永久删除 ${preview.batches.length} 个隔离批次 · ${formatBytes(preview.bytes)}（dry-run）`)
    for (const batch of preview.batches) {
      console.log(`  ${batch.batchId}  ${batch.createdAt}  ${batch.items.length} 项  ${formatBytes(batch.items.reduce((n, i) => n + (i.sizeBytes || 0), 0))}`)
    }
    return
  }
  if (!flags.yes) throw new Error('清空隔离区必须加 --yes（不可恢复）')
  const result = await purgeQuarantine({
    home,
    platform,
    rootDir: settings.quarantineDir || null,
    olderThanDays,
    all: boolFlag(flags.all),
    batchId: flags.batch || null,
    dryRun: false,
  })
  console.log(`已永久删除 ${result.removed} 个隔离批次，释放 ${formatBytes(result.bytes)}。`)
  warnLogResult(await appendActivityLog(home, {
    action: 'purge',
    removed: result.removed,
    bytes: result.bytes,
    batches: result.batches ? result.batches.map((b) => b.batchId) : [],
  }))
}

async function commandSettings(flags) {
  const { home } = resolveContext(flags)
  let settings = await loadSettings(home)
  const before = {
    backup: backupRootDir(settings),
    log: logRootDir(settings, process.env),
    quarantine: settings.quarantineDir ? path.join(settings.quarantineDir, 'quarantine') : path.join(quarantineRoot(home), 'quarantine'),
  }
  const patch = {}
  if (flags['activity-log'] !== undefined) {
    const value = String(flags['activity-log']).toLowerCase()
    if (!['on', 'off'].includes(value)) throw new Error('--activity-log 取值必须是 on 或 off')
    patch.activityLog = value === 'on'
  }
  if (flags['log-dir'] !== undefined) {
    const value = String(flags['log-dir']).trim()
    patch.logDir = !value || value.toLowerCase() === 'default' ? null : path.resolve(value)
  }
  if (flags['agent-view'] !== undefined) {
    const value = String(flags['agent-view']).toLowerCase()
    if (!['tabs', 'rail'].includes(value)) throw new Error('--agent-view 取值必须是 tabs 或 rail')
    patch.agentView = value
  }
  if (flags['backup-before-delete'] !== undefined) {
    const value = String(flags['backup-before-delete']).toLowerCase()
    if (!['on', 'off'].includes(value)) throw new Error('--backup-before-delete 取值必须是 on 或 off')
    patch.backupBeforeDelete = value === 'on'
  }
  // 自定义目录：传 "default"（或空）恢复默认
  const dirFlags = {
    'backup-dir': 'backupDir',
    'quarantine-dir': 'quarantineDir',
  }
  for (const [flag, key] of Object.entries(dirFlags)) {
    if (flags[flag] === undefined) continue
    const value = String(flags[flag]).trim()
    patch[key] = !value || value.toLowerCase() === 'default' ? null : path.resolve(value)
  }
  if (Object.keys(patch).length) settings = await saveSettings(home, patch)

  let settingsMoved = null
  if (flags['settings-file'] !== undefined) {
    const value = String(flags['settings-file']).trim()
    const previousFile = await settingsFilePath(home)
    const target = !value || value.toLowerCase() === 'default' ? defaultSettingsFile(home) : value
    const resolvedTarget = await setSettingsFile(home, target)
    if (path.resolve(previousFile).toLowerCase() !== path.resolve(resolvedTarget).toLowerCase()) {
      settingsMoved = { from: previousFile, to: resolvedTarget }
    }
    settings = await loadSettings(home)
  }

  const stateRoot = quarantineRoot(home)
  const after = {
    backup: backupRootDir(settings),
    log: logRootDir(settings, process.env),
    quarantine: settings.quarantineDir ? path.join(settings.quarantineDir, 'quarantine') : path.join(stateRoot, 'quarantine'),
  }
  // 位置变了就把旧目录里的内容搬到新目录（环境变量覆盖时位置不受设置影响，跳过）
  const migrated = []
  const migrate = async (kind, from, to, blocked) => {
    if (blocked) return
    if (path.resolve(from).toLowerCase() === path.resolve(to).toLowerCase()) return
    const res = await moveDirContents(from, to)
    migrated.push({ kind, ...res })
  }
  await migrate('backup', before.backup, after.backup, Boolean(process.env.ASC_BACKUP_DIR))
  await migrate('log', before.log, after.log, Boolean(process.env.ASC_LOG_DIR))
  await migrate('quarantine', before.quarantine, after.quarantine, false)

  console.log(JSON.stringify({
    ...settings,
    settingsFile: await settingsFilePath(home),
    logRoot: after.log,
    backupRoot: after.backup,
    quarantineDir: after.quarantine,
    historyDir: path.join(stateRoot, 'history'),
    stateRoot,
    migrated,
    settingsMoved,
  }, null, 2))
}

async function commandLog(flags) {
  const { home } = resolveContext(flags)
  const limit = numberFlag(flags, 'limit', 20)
  const action = flags.action ? String(flags.action).toLowerCase() : null
  if (action && !LOG_ACTIONS.includes(action)) {
    throw new Error(`未知动作: ${action}（可选 ${LOG_ACTIONS.join(', ')}）`)
  }
  if (flags.open) {
    const { dir } = await listActivityEntries(home, { limit: 0 })
    await fsp.mkdir(dir, { recursive: true }).catch(() => {})
    // 直接调 explorer.exe，不经过 cmd start（GUI 内也走同一条路径）。
    const explorer = path.join(process.env.WINDIR || 'C:\\Windows', 'explorer.exe')
    spawn(explorer, [dir], { detached: true, stdio: 'ignore' }).unref()
    console.log('已打开日志目录: ' + dir)
    return
  }
  const { dir, files, entries } = await listActivityEntries(home, { limit, action })
  // 结构化输出：GUI 日志弹窗按摘要+详情双栏渲染，需要原始记录而不是格式化文本
  if (flags.json) {
    console.log(JSON.stringify({ dir, files, entries }, null, 2))
    return
  }
  if (files.length === 0 || entries.length === 0) {
    console.log(`还没有运行日志（目录: ${dir}）。`)
    console.log('每次清理/恢复会话后会自动记录；开关在 GUI「设置 → 运行日志」。')
    return
  }
  console.log(`运行日志（最近 ${entries.length} 条 · ${dir}）`)
  for (const rec of entries) {
    console.log()
    console.log(formatActivityEntry(rec))
  }
}

/**
 * 整库清空加密会话库（Trae 新版 ModularData/ai-agent/database.db）。
 * 加密库无法按会话拆分，只能整库删除；这是不可恢复操作，必须：
 *   1) --apply 显式执行；2) --confirm 传入固定确认词；3) 先做整库备份（受「删除前备份」开关控制）
 * 只允许删除扫描结果里标记为 encrypted 的库，绝不接受任意路径。
 */
const ENCRYPTED_PURGE_CONFIRM = 'DELETE-ENCRYPTED-DB'

async function commandPurgeEncryptedDb(flags) {
  const { home, platform, env } = resolveContext(flags)
  const settings = await loadSettings(home)
  const result = await scan({ home, platform, env, all: true, includeAux: true, force: true })
  const inventory = await buildInventory(result)
  const targets = []
  for (const source of inventory.sources) {
    for (const project of source.projects) {
      for (const item of project.artifacts) {
        if (item.encrypted) targets.push(item)
      }
    }
  }
  if (targets.length === 0) {
    console.log('没有发现加密会话库。')
    return
  }
  if (flags.list) {
    for (const t of targets) {
      console.log(`${t.sourceLabel || t.source} · ${t.title}  ${formatBytes(t.sizeBytes)}  ${t.primary}`)
    }
    console.log(`\n清空命令（不可恢复）：purge-encrypted-db --apply --confirm ${ENCRYPTED_PURGE_CONFIRM}`)
    return
  }
  if (!flags.apply) {
    for (const t of targets) {
      console.log(`将整库删除：${t.primary}  ${formatBytes(t.sizeBytes)}`)
    }
    console.log('\ndry-run：没有删除任何东西。')
    console.log('注意：TRAE 宝（solo-lite）的对话正文也在该加密库内，会一并被清空。')
    console.log(`确认后执行：purge-encrypted-db --apply --confirm ${ENCRYPTED_PURGE_CONFIRM}`)
    return
  }
  if (String(flags.confirm || '') !== ENCRYPTED_PURGE_CONFIRM) {
    throw new Error(`整库清空不可恢复，必须加 --confirm ${ENCRYPTED_PURGE_CONFIRM} 才能执行`)
  }
  const stamp = timestamp()
  const backups = []
  const removed = []
  let seq = 0
  for (const t of targets) {
    const dbFile = t.primary
    // 备份（默认开启）：把整个库文件连同 -wal/-shm 复制到备份目录。
    // 多个变体的加密库都叫 database.db，备份名必须带序号，否则互相覆盖。
    if (settings.backupBeforeDelete !== false) {
      seq += 1
      const dest = path.join(backupRootDir(settings), `encrypted-${stamp}`, `${String(seq).padStart(2, '0')}-${path.basename(dbFile)}`)
      await fsp.mkdir(path.dirname(dest), { recursive: true })
      for (const suffix of ['', '-wal', '-shm']) {
        const src = dbFile + suffix
        if (existsSync(src)) await fsp.copyFile(src, dest + suffix)
      }
      try {
        await fsp.writeFile(dest + '.restore.json', JSON.stringify({ liveDb: dbFile, createdAt: new Date().toISOString(), kind: 'encrypted-purge' }, null, 2))
      } catch { /* sidecar 失败不影响备份本体 */ }
      backups.push(dest)
    }
    for (const suffix of ['-wal', '-shm']) {
      const side = dbFile + suffix
      if (existsSync(side)) await fsp.rm(side, { force: true })
    }
    await fsp.rm(dbFile, { force: false })
    removed.push(dbFile)
  }
  console.log(`✓ 已整库删除 ${removed.length} 个加密会话库`)
  for (const r of removed) console.log(`  ${r}`)
  for (const b of backups) console.log(`  备份: ${b}`)
  if (backups.length === 0) console.log('  注意：「删除前备份」已关闭，本次未生成备份，无法恢复。')
  warnLogResult(await appendActivityLog(home, {
    action: 'purge-encrypted-db',
    removed: removed.length,
    files: removed,
    backups,
  }))
}

// 隔离条目按 Agent 工具分类：manifest 里的条目只有来源路径，从路径分段推断所属工具。
// agent id 与 registry source id 对齐（GUI 用它取官方图标），label 用于直接展示。
const VAULT_AGENT_HINTS = [
  ['codebuddy', 'CodeBuddy'],
  ['workbuddy', 'WorkBuddy'],
  ['doubao', 'Doubao'],
  ['zcode', 'ZCode'],
  ['dsh', 'ZCode'],
  ['trae', 'TRAE CN'],
  ['claude', 'Claude Code'],
  ['qoder', 'Qoder'],
  ['codex', 'Codex'],
  ['cline', 'Cline'],
  ['continue', 'Continue'],
  ['openclaw', 'OpenClaw'],
]

function inferAgentFromPaths(paths) {
  for (const p of paths || []) {
    const segs = String((p && p.from) || '').toLowerCase().split(/[\\/]+/)
    for (const [hint, label] of VAULT_AGENT_HINTS) {
      if (segs.some(seg => seg.includes(hint))) return { agent: hint === 'dsh' ? 'zcode' : hint, agentLabel: label }
    }
  }
  return { agent: 'other', agentLabel: '其他' }
}

async function commandQuarantineVault(flags) {
  const { home, platform } = resolveContext(flags)
  const vault = await quarantineVault({ home, platform, rootDir: flags.quarantineDir || null })
  // 只显示未恢复的条目：已恢复（restoredAt 非空）的不再占用隔离库视图——
  // 文件已回原位，想再次清理应走主窗口扫描重新隔离；条目全部恢复的批次一并隐藏。
  const batches = []
  for (const b of vault.batches || []) {
    const pending = (b.items || []).filter((it) => !it.restoredAt)
    if (pending.length === 0) continue
    for (const it of pending) {
      const inf = inferAgentFromPaths(it.paths)
      it.agent = inf.agent
      it.agentLabel = inf.agentLabel
    }
    b.items = pending
    batches.push(b)
  }
  vault.batches = batches
  console.log(JSON.stringify(vault))
}

async function commandQuarantineRestoreItems(flags) {
  const { home, platform } = resolveContext(flags)
  const batchId = String(flags.batch || '')
  const itemIds = String(flags.items || '').split(',').filter(Boolean)
  if (!batchId || itemIds.length === 0) throw new Error('需要 --batch 和 --items 参数')
  const results = await restoreQuarantineItems({ home, platform, batchId, itemIds, rootDir: flags.quarantineDir || null })
  // 条目级恢复也记入活动日志（与整批恢复同一 action/格式，恢复/跳过分列）
  warnLogResult(await appendActivityLog(home, {
    action: 'restore',
    batch: batchId,
    restored: results.filter(r => r.restored).length,
    skipped: results.filter(r => !r.restored).length,
    items: results.map(r => ({
      source: (r.item && r.item.source) || '',
      title: (r.item && (r.item.sourceLabel || r.item.title)) || '',
      path: (r.item && r.item.primary) || '',
    })),
  }))
  console.log(JSON.stringify({ restored: results.filter(r => r.restored).length, results }, null, 2))
}

async function commandQuarantinePurgeItems(flags) {
  const { home, platform } = resolveContext(flags)
  const batchId = String(flags.batch || '')
  const itemIds = String(flags.items || '').split(',').filter(Boolean)
  if (!batchId || itemIds.length === 0) throw new Error('需要 --batch 和 --items 参数')
  const results = await purgeQuarantineItems({ home, platform, batchId, itemIds, rootDir: flags.quarantineDir || null })
  // 条目级永久删除同样记日志：复用 purge 分支（removed=条目数，batches=[批次]）
  warnLogResult(await appendActivityLog(home, {
    action: 'purge',
    removed: results.filter(r => r.purged).length,
    bytes: results.filter(r => r.purged).reduce((n, r) => n + ((r.item && r.item.sizeBytes) || 0), 0),
    batches: [batchId],
  }))
  console.log(JSON.stringify({ purged: results.filter(r => r.purged).length, results }, null, 2))
}

async function commandDoctor(flags) {
  const { home, platform, env } = resolveContext(flags)
  const sources = createSources({ home, platform, env })
  const roots = []
  for (const source of sources) {
    for (const root of source.roots) {
      const st = await lstatOrNull(root)
      roots.push({ source: source.id, root, exists: Boolean(st) })
    }
  }
  const box = await loadSettings(home)
  const qDir = box.quarantineDir ? path.join(box.quarantineDir, 'quarantine') : path.join(quarantineRoot(home, platform), 'quarantine')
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
  } catch {
    // statfs is unavailable on some platforms; not fatal.
  }
  console.log(JSON.stringify({ platform, node: process.version, home, roots, quarantineDir: qDir, backupRoot: backupRootDir(box), logRoot: logRootDir(box, process.env), freeBytes, errors }, null, 2))
}

async function applySelectionIds(ids, options) {
  // 二次扫描强制包含所有条目（含热会话），确保勾选的条目都能在二次扫描中找到；
  // 热会话通过 selectable 复检拦截，而不是因被过滤导致「已不存在」误报
  const fresh = await scan({ ...options, force: true })
  // 删除前备份开关（默认开启）：关闭时不生成整库备份，删除不可恢复
  const settings = await loadSettings(fresh.home)
  const backupEnabled = settings.backupBeforeDelete !== false
  const inventory = await buildInventory(fresh)
  const itemsById = new Map()
  for (const source of inventory.sources) {
    for (const project of source.projects) {
      for (const item of project.artifacts) itemsById.set(item.id, item)
    }
    // 日志/缓存父项与 TRAE 宝父项不在 projects 里，单独收进映射
    for (const item of source.aux || []) itemsById.set(item.id, item)
    for (const item of source.bao || []) itemsById.set(item.id, item)
  }
  const freshById = new Map(fresh.artifacts.map((a) => [a.id, a]))
  const fileArtifacts = []
  const dbItems = []
  // 跳过的条目（不存在/不可选/不安全），不再拒绝整个清理而是跳过后继续
  const skipped = []
  for (const id of ids) {
    const item = itemsById.get(id)
    if (!item) { skipped.push({ id, title: '（未知条目）', reason: '二次扫描时已不存在' }); continue }
    if (item.kind === 'db-session') {
      if (!item.selectable) {
        skipped.push({ id, title: item.title, reason: '库内会话已不可选（使用中或被过滤）' })
        continue
      }
      dbItems.push(item)
      continue
    }
    if (!item.selectable) {
      skipped.push({ id, title: item.title, reason: '条目已不可选（被筛选条件排除或只报告）' })
      continue
    }
    const artifact = freshById.get(id)
    if (!artifact) { skipped.push({ id, title: item.title, reason: '二次扫描时已不存在（可能已被删除）' }); continue }
    if (artifact.kind === 'db' || artifact.unsafe || artifact.recentLock) {
      skipped.push({ id, title: item.title, reason: '条目已变成只读/活跃/不安全' })
      continue
    }
    fileArtifacts.push(artifact)
  }
  // 如果所有选中的条目都无法清理，才拒绝执行；部分可用则跳过不可用的继续
  const cleanable = fileArtifacts.length + dbItems.length
  if (cleanable === 0 && (skipped.length || ids.length > 0)) {
    const reasons = skipped.slice(0, 3).map(s => s.title + '(' + s.reason + ')')
    throw new Error(`选中的 ${ids.length} 个条目全部无法清理：${reasons.join('; ')}`)
  }
  let quarantineResult = null
  if (fileArtifacts.length) {
    quarantineResult = await quarantineArtifacts(fileArtifacts, {
      home: fresh.home,
      platform: fresh.platform,
      mode: 'quarantine',
      rootDir: settings.quarantineDir || null,
    })
    // 被占用跳过/部分跳过的提示：不静默，让用户知道"没清干净"的原因
    for (const s of quarantineResult.skippedBusy || []) {
      console.warn(`⚠ 已跳过（被占用）: ${shortPath(s.primary, fresh.home)} — ${s.reason}`)
    }
    if (quarantineResult.lockedCount > 0) {
      console.warn(`⚠ ${quarantineResult.lockedCount} 个文件正被其他程序占用，本次未清理（退出对应应用后可重试）`)
    }
  }
  // 实际移入隔离区的条目数（被整条占用的不计入）
  const quarantinedCount = quarantineResult ? quarantineResult.manifest.items.length : 0
  const dbResults = []
  if (dbItems.length) {
    const stamp = timestamp()
    const byFile = new Map()
    for (const item of dbItems) {
      const list = byFile.get(item.dbFile) || []
      list.push(item.dbSessionId)
      byFile.set(item.dbFile, list)
    }
    const usedBackupNames = new Set()
    for (const [dbFile, groupIds] of byFile) {
      // 删除前备份：受设置 backupBeforeDelete 控制（默认开启）。
      // 同一批可能含多个同 basename 的库（如两个 Trae 变体的 state.vscdb），要避免互相覆盖。
      let backupPath = null
      if (backupEnabled) {
        // 同名冲突时用独立计数器找空位；循环体必须前进，否则可能死循环
        let name = path.basename(dbFile)
        let n = 0
        while (usedBackupNames.has(name.toLowerCase())) {
          n += 1
          name = `${n}-${path.basename(dbFile)}`
        }
        usedBackupNames.add(name.toLowerCase())
        backupPath = path.join(backupRootDir(settings), stamp, name)
      }
      const dbResult = await deleteSqliteSessions(dbFile, groupIds, { backupPath })
      dbResults.push(dbResult)
      // ZCode v2 台账：会话独占的空草稿目录顺手清掉（有用户文件时会保留，见 dbmeta）
      for (const dir of dbResult.removedWorkspaces || []) {
        console.error(`✓ 空草稿目录已清理: ${shortPath(dir, fresh.home)}`)
      }
    }
  }
  // Cline: 文件已隔离，顺带清理 sessions.db 索引行（避免应用里留下空条目）。
  // 索引清理失败只降级为警告：正文已隔离成功，不能让索引问题中断整次清理。
  const clineArtifacts = fileArtifacts.filter((a) => a.source === 'cline' && a.sessionId)
  if (clineArtifacts.length) {
    const stampC = timestamp()
    const byIndexDb = new Map()
    for (const a of clineArtifacts) {
      const indexDb = path.join(a.root, '..', 'db', 'sessions.db')
      const list = byIndexDb.get(indexDb) || []
      list.push(a.sessionId)
      byIndexDb.set(indexDb, list)
    }
    const usedClineNames = new Set()
    for (const [indexDb, sessionIds] of byIndexDb) {
      if (!existsSync(indexDb)) continue
      let backupPath = null
      if (backupEnabled) {
        // 多个 Cline 变体的索引库同名时备份互相覆盖，与 dbItems 同样的去重
        let name = 'cline-sessions.db'
        let n = 0
        while (usedClineNames.has(name.toLowerCase())) {
          n += 1
          name = `${n}-cline-sessions.db`
        }
        usedClineNames.add(name.toLowerCase())
        backupPath = path.join(backupRootDir(settings), stampC, name)
      }
      try {
        const purged = await purgeClineIndexRows(indexDb, sessionIds, { backupPath })
        console.error(`✓ Cline 索引已同步清理 ${purged} 行（${shortPath(indexDb, fresh.home)}）`)
      } catch (err) {
        console.warn(`⚠ Cline 索引同步失败（正文已隔离，索引行残留，可稍后重试）：${err.message || err}`)
      }
    }
  }
  // WorkBuddy: 会话标题等索引在 ~/.workbuddy/workbuddy.db 的 sessions 表，
  // 正文 jsonl 清掉后同样要同步删行，否则应用里残留任务标题。
  const workbuddyArtifacts = fileArtifacts.filter((a) => a.source === 'workbuddy' && a.sessionId)
  if (workbuddyArtifacts.length) {
    const stampW = timestamp()
    // 按正文 root 变体分组：.workbuddy 与 .workbuddy-ai 可能各有自己的索引库；
    // 每组先清自己 root 旁的 workbuddy.db，不存在再回退 ~/.workbuddy/workbuddy.db
    const byRoot = new Map()
    for (const a of workbuddyArtifacts) {
      const rootKey = path.win32.normalize(a.root || '').toLowerCase()
      const list = byRoot.get(rootKey) || []
      list.push(a)
      byRoot.set(rootKey, list)
    }
    const usedIndexBackupNames = new Set()
    for (const [, group] of byRoot) {
      const sessionIds = [...new Set(group.map((a) => a.sessionId))]
      const rootOf = group[0].root
      const indexDbCandidates = [path.join(rootOf, '..', 'workbuddy.db'), path.join(fresh.home, '.workbuddy', 'workbuddy.db')]
      const indexDb = indexDbCandidates.find((p) => existsSync(p))
      if (!indexDb) {
        console.warn('⚠ 未找到 WorkBuddy 索引库（workbuddy.db），跳过索引同步')
        continue
      }
      // 多变体同名 workbuddy.db 备份互相覆盖 → 计数器去重
      let backupName = path.basename(indexDb)
      let ni = 0
      while (usedIndexBackupNames.has(backupName.toLowerCase())) {
        ni += 1
        backupName = ni + '-' + path.basename(indexDb)
      }
      usedIndexBackupNames.add(backupName.toLowerCase())
      const backupPath = backupEnabled
        ? path.join(backupRootDir(settings), stampW, backupName)
        : null
      try {
        const purged = await purgeWorkBuddyIndexRows(indexDb, sessionIds, { backupPath })
        console.error(`✓ WorkBuddy 索引已同步清理 ${purged} 行（${shortPath(indexDb, fresh.home)}）`)
      } catch (err) {
        console.warn(`⚠ WorkBuddy 索引同步失败（正文已隔离，索引行残留，可稍后重试）：${err.message || err}`)
      }
    }
    console.error('提示：重启 WorkBuddy 后任务列表才会同步刷新（应用内存缓存）')
  }
  // 文本型共享索引同步（Codex / Continue / OpenClaw）：正文已隔离，索引里对应条目
  // 一并删掉，否则客户端会话列表里会留下打不开的空条目。
  // 与 SQLite 索引一样：失败只降级为警告，绝不中断整次清理（正文已成功隔离）。
  const indexBackups = []
  // 索引同步结果（供 GUI 展示）：[{ label, purged, file, backup, error }]
  const indexSync = []
  const syncTextIndex = async (label, sourceId, indexFile, purgeFn, extraKey = null) => {
    const targets = fileArtifacts.filter((a) => a.source === sourceId && a.sessionId)
    if (targets.length === 0 || !indexFile) return
    const ids = [...new Set(targets.map((a) => a.sessionId))]
    const backupPath = backupEnabled
      ? path.join(backupRootDir(settings), timestamp(), path.basename(indexFile))
      : null
    try {
      const res = await purgeFn(indexFile, ids, { backupPath })
      if (res.purged > 0) {
        console.error(`✓ ${label} 索引已同步清理 ${res.purged} 条（${shortPath(indexFile, fresh.home)}）`)
        if (res.backupPath) indexBackups.push(res.backupPath)
        indexSync.push({ label, purged: res.purged, file: indexFile, backup: res.backupPath || null, error: null })
      }
    } catch (err) {
      console.warn(`⚠ ${label} 索引同步失败（正文已隔离，索引条目残留，可稍后重试）：${err.message || err}`)
      indexSync.push({ label, purged: 0, file: indexFile, backup: null, error: (err && err.message) || String(err) })
    }
    if (extraKey) console.error(extraKey)
  }
  // Codex：索引在 sessions/ 与 archived_sessions/ 的父目录（两者共用同一个 session_index.jsonl）
  const codexArtifacts = fileArtifacts.filter((a) => a.source === 'codex' && a.sessionId)
  const codexIndexes = [...new Set(codexArtifacts.map((a) => codexIndexFileFor(a.primary)).filter(Boolean))]
  for (const indexFile of codexIndexes) {
    await syncTextIndex('Codex', 'codex', indexFile, purgeCodexSessionIndex,
      '提示：重启 Codex 后会话列表才会同步刷新')
  }
  // Continue / OpenClaw：索引在同目录的 sessions.json
  for (const [label, sourceId, purgeFn] of [
    ['Continue', 'continue', purgeContinueSessionsIndex],
    ['OpenClaw', 'openclaw', purgeOpenClawSessionsIndex],
  ]) {
    const targets = fileArtifacts.filter((a) => a.source === sourceId && a.sessionId)
    const files = [...new Set(targets.map((a) => path.join(path.dirname(a.primary), 'sessions.json')))]
    for (const indexFile of files) {
      await syncTextIndex(label, sourceId, indexFile, purgeFn)
    }
  }
  // zCode：库内删除后顺带清理该会话的 artifacts 目录（工具输出缓存按会话 id 存放），
  // 否则已删会话会在 ~/.zcode/cli/artifacts/ 留下孤儿目录
  // v2 任务台账（.zcode\v2\tasks-index.sqlite）没有这层目录，只提示重启
  const zcodeDeleted = dbItems.filter((i) => /[\\/]\.zcode[\\/]/i.test(String(i.dbFile || '')))
  const zcodeCliDeleted = zcodeDeleted.filter((i) => /[\\/]\.zcode[\\/]cli[\\/]db[\\/]/i.test(String(i.dbFile || '')))
  for (const item of zcodeCliDeleted) {
    const sid = String(item.dbSessionId || '')
    // 会话 id 只允许是单段文件名：正/反斜杠（Windows 两种分隔符）与 “..” 一律拒绝，
    // 否则 path.join 会把 id 当成子路径、删除范围超出 artifacts 目录
    if (!sid || /[\\/]/.test(sid) || sid.includes('..')) continue
    const artDir = path.join(fresh.home, '.zcode', 'cli', 'artifacts', sid)
    if (!existsSync(artDir)) continue
    await fsp.rm(artDir, { recursive: true, force: true })
    console.error(`✓ zCode artifacts 已清理: ${shortPath(artDir, fresh.home)}`)
  }
  if (zcodeDeleted.length) {
    console.error('提示：重启 zCode 后任务列表才会同步刷新（应用内存缓存）')
  }
  warnLogResult(await appendActivityLog(fresh.home, {
    action: 'clean',
    mode: 'quarantine',
    quarantined: quarantinedCount,
    quarantinedBytes: fileArtifacts.reduce((n, a) => n + a.sizeBytes, 0),
    dbDeleted: dbResults.reduce((n, r) => n + r.deleted, 0),
    batch: quarantineResult ? quarantineResult.batchId : null,
    backups: dbResults.map((r) => r.backupPath).filter(Boolean),
    backupSkipped: !backupEnabled,
    items: [...fileArtifacts.map(fileItemForLog), ...dbItems.map(dbItemForLog)],
    // 被占用而未清理的部分（0 = 全部清理成功）
    lockedFiles: quarantineResult ? quarantineResult.lockedCount : 0,
    skippedBusy: (quarantineResult?.skippedBusy || []).map((s) => ({ source: s.source, path: s.primary, reason: s.reason })),
  }))
  return {
    quarantined: quarantinedCount,
    quarantinedBytes: fileArtifacts.reduce((n, a) => n + a.sizeBytes, 0),
    dbDeleted: dbResults.reduce((n, r) => n + r.deleted, 0),
    backups: dbResults.map((r) => ({ file: r.backupPath, path: r.backupPath })).filter((b) => b.path),
    backupSkipped: !backupEnabled,
    quarantineResult,
    // 客户端索引同步结果（Codex / Continue / OpenClaw）：GUI 据此告知用户
    // 应用内会话列表是否已一并清理
    indexSync,
    // 占用相关：lockedFiles = 部分跳过的文件数；skippedBusy = 整条跳过的条目
    lockedFiles: quarantineResult ? quarantineResult.lockedCount : 0,
    skippedBusy: (quarantineResult?.skippedBusy || []).map((s) => ({
      source: s.source, primary: s.primary, reason: s.reason,
    })),
  }
}

async function main(argv = process.argv.slice(2)) {
  let parsed
  try {
    parsed = parseArgs(argv)
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
    return
  }
  const { command, flags } = parsed
  try {
    switch (command) {
      case 'inventory':
        await commandInventory(flags)
        break
      case 'clean':
        await commandClean(flags)
        break
      case 'restore':
        await commandRestore(flags)
        break
      case 'restore-db':
        await commandRestoreDb(flags)
        break
      case 'purge':
        await commandPurge(flags)
        break
      case 'settings':
        await commandSettings(flags)
        break
      case 'log':
        await commandLog(flags)
        break
      case 'purge-encrypted-db':
        await commandPurgeEncryptedDb(flags)
        break
      case 'quarantine-vault':
        await commandQuarantineVault(flags)
        break
      case 'quarantine-restore-items':
        await commandQuarantineRestoreItems(flags)
        break
      case 'quarantine-purge-items':
        await commandQuarantinePurgeItems(flags)
        break
      case 'doctor':
        await commandDoctor(flags)
        break
      default:
        console.error('本工具只提供图形界面：请双击 AgentSessionCleaner.exe。')
        process.exitCode = command ? 1 : 0
    }
  } catch (err) {
    console.error(`错误: ${err && err.message ? err.message : err}`)
    if (process.env.ASC_DEBUG) console.error(err.stack)
    process.exitCode = 1
  }
}

export { main }
