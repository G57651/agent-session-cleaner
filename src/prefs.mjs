// User preferences, stored in ~/.agent-session-cleaner/settings.json.
// The settings file itself is always at this bootstrap location; the three
// data directories (quarantine / db-backups / logs) can each be overridden.

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { quarantineRoot } from './safety.mjs'

export const PREFS_DEFAULTS = Object.freeze({
  // Append every delete/restore action to the activity journal (default on).
  activityLog: true,
  // Agent display style in the GUI: 'tabs' (segmented top tabs) | 'rail' (sidebar).
  agentView: 'tabs',
  // Take a full-database backup before per-session deletion (default on).
  // Turning this off makes DB-internal deletes irreversible.
  backup: true,
  // 备份保留份数：每次清理产生的快照目录只保留最近 N 份（0 = 不限制）。
  backupKeep: 20,
  // Purge quarantine batches older than this many days (GUI configurable).
  purgeDays: 30,
  // 受保护的会话工件 id：扫描时永久不可选、清理时硬拒绝（用户在 GUI 右键标记）。
  protectedIds: [],
  // Directory overrides; null = use ~/.agent-session-cleaner/<name>.
  logDir: null,
  backupDir: null,
  quarantineDir: null,
  dirMoves: [],
})

export function prefsFile(home = os.homedir()) {
  return path.join(quarantineRoot(home), 'settings.json')
}

export async function loadPrefs(home = os.homedir()) {
  const text = await fsp.readFile(prefsFile(home), 'utf8').catch(() => null)
  let parsed = {}
  if (text) {
    // 剥离 BOM：手改配置的编辑器常写出 BOM 前缀，否则 JSON.parse 失败会
    // 静默重置全部用户设置。
    try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { parsed = {} }
  }
  return {
    activityLog: parsed.activityLog !== false,
    agentView: parsed.agentView === 'rail' ? 'rail' : 'tabs',
    backup: parsed.backup !== false,
    backupKeep: (() => {
      const n = Number(parsed.backupKeep)
      return Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : 20
    })(),
    purgeDays: (() => { const n = Number(parsed.purgeDays); return Number.isFinite(n) && n > 0 ? Math.round(n) : 30 })(),
    protectedIds: Array.isArray(parsed.protectedIds)
      ? [...new Set(parsed.protectedIds.filter((v) => typeof v === 'string' && v))]
      : [],
    logDir: typeof parsed.logDir === 'string' && parsed.logDir.trim() ? parsed.logDir.trim() : null,
    backupDir: typeof parsed.backupDir === 'string' && parsed.backupDir.trim() ? parsed.backupDir.trim() : null,
    quarantineDir: typeof parsed.quarantineDir === 'string' && parsed.quarantineDir.trim() ? parsed.quarantineDir.trim() : null,
    // 数据目录迁移记录（{ kind, from, to }，按时间顺序）：活动日志里记的是清理当时
    // 的绝对路径，备份目录搬过家后，恢复要靠它把旧路径换算到新位置。
    dirMoves: Array.isArray(parsed.dirMoves)
      ? parsed.dirMoves
        .filter((m) => m && typeof m === 'object' && typeof m.from === 'string'
          && typeof m.to === 'string' && ['backupDir', 'quarantineDir', 'logDir'].includes(m.kind))
        .slice(-20)
      : [],
  }
}

export async function savePrefs(home, patch) {
  const current = await loadPrefs(home)
  const next = { ...PREFS_DEFAULTS, ...current, ...patch }
  const file = prefsFile(home)
  await fsp.mkdir(path.dirname(file), { recursive: true })
  // 原子写入（临时文件 + 重命名）：并发读取永远看到完整 JSON，不会读到半截。
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  await fsp.writeFile(temp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  await fsp.rename(temp, file)
  return next
}

/** Resolve a data directory: explicit override or the default under dataRoot. */
export function resolveDir(home, override, defaultName) {
  if (override && path.isAbsolute(override)) return path.resolve(override)
  return path.join(quarantineRoot(home), defaultName)
}

export function quarantineDirPath(home, prefs) {
  return resolveDir(home, prefs?.quarantineDir, 'quarantine')
}

export function backupDirPath(home, prefs) {
  return resolveDir(home, prefs?.backupDir, 'db-backups')
}

export function journalDirPath(home, prefs) {
  return resolveDir(home, prefs?.logDir, 'logs')
}

/** 活动日志里记录的旧绝对路径 → 当前位置：按设置里的目录迁移记录逐段换算。
 *  备份目录搬过家后，日志里清理当时记下的备份路径已不存在，但文件只是换了
 *  目录。换算可重复应用（来回迁移也不会算错）。 */
export function relocatedPath(prefs, value) {
  let current = String(value)
  for (const move of prefs?.dirMoves || []) {
    if (current === move.from || current.startsWith(move.from + path.sep)) {
      current = path.join(move.to, current.slice(move.from.length))
    }
  }
  return current
}
