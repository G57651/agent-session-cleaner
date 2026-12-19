// Activity journal: one JSONL record per delete/restore action, one file per
// month. Fixed location: ~/.agent-session-cleaner/logs/activity-YYYY-MM.jsonl.
// Journal failures never block cleanup/restore itself.

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { loadPrefs, journalDirPath, relocatedPath } from './prefs.mjs'
import { formatBytes } from './util.mjs'

export const JOURNAL_ACTIONS = ['clean', 'restore', 'restore-db', 'purge']

export function journalDir(home = os.homedir(), prefs = null) {
  return journalDirPath(home, prefs)
}

/** Stable id for one journal line (for single-record deletion from the GUI). */
export function lineId(line) {
  return createHash('sha1').update(String(line), 'utf8').digest('hex').slice(0, 12)
}

function monthStamp(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export async function appendEntry(home, entry) {
  try {
    const prefs = await loadPrefs(home)
    if (prefs.activityLog === false) return { written: false, reason: '活动日志已关闭' }
    const dir = journalDirPath(home, prefs)
    const file = path.join(dir, `activity-${monthStamp()}.jsonl`)
    await fsp.mkdir(dir, { recursive: true })
    const record = { time: new Date().toISOString(), ...entry }
    await fsp.appendFile(file, JSON.stringify(record) + '\n', 'utf8')
    return { written: true, file }
  } catch (err) {
    return { written: false, reason: (err && err.message) || String(err) }
  }
}

/** 日志记录里的备份路径按目录迁移记录换算到当前位置（仅用于展示：日志文件
 *  本身不改写）。数据目录搬过家后，"备份: /旧目录/…" 会指向一个不存在的位置。 */
function relocateRecordPaths(prefs, rec) {
  if (!prefs.dirMoves || prefs.dirMoves.length === 0 || !rec || typeof rec !== 'object') return rec
  const out = { ...rec }
  if (Array.isArray(rec.backups)) out.backups = rec.backups.map((b) => relocatedPath(prefs, b))
  if (Array.isArray(rec.dbDeletions)) {
    out.dbDeletions = rec.dbDeletions.map((d) => (d && typeof d === 'object'
      ? { ...d, backup: relocatedPath(prefs, d.backup), cliBackup: relocatedPath(prefs, d.cliBackup) }
      : d))
  }
  if (typeof rec.backup === 'string') out.backup = relocatedPath(prefs, rec.backup)
  return out
}

// Read recent entries (new → old). Display only; bad lines are skipped.
export async function listEntries(home = os.homedir(), { limit = 20, action = null } = {}) {
  const prefs = await loadPrefs(home)
  const dir = journalDirPath(home, prefs)
  let names = []
  try {
    names = (await fsp.readdir(dir))
      .filter((n) => /^activity-\d{4}-\d{2}\.jsonl$/i.test(n))
      .sort()
      .reverse()
  } catch {
    return { dir, files: [], entries: [] }
  }
  const entries = []
  for (const name of names) {
    const filePath = path.join(dir, name)
    let text = null
    try { text = await fsp.readFile(filePath, 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/).reverse()) {
      if (!line.trim()) continue
      let rec
      // 外部编辑器可能在文件首行写入 BOM：解析时剥掉（hash 仍用原始行，
      // 与 commandLogDelete 的 lineId 保持一致，否则该行无法从 GUI 删除）。
      try { rec = JSON.parse(line.replace(/^\uFEFF/, '')) } catch { continue }
      // 只有"像一条日志记录"的行才算数：GUI 按固定形状解码整个列表，一行
      // 合法 JSON 但不是记录的内容（手改写坏的、别的程序写进来的 [1,2]）会让
      // 整个日志窗口解码失败。
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue
      if (typeof rec.action !== 'string' || typeof rec.time !== 'string') continue
      if (action && rec.action !== action) continue
      // Provenance for the log window's single-record deletion.
      entries.push({ ...relocateRecordPaths(prefs, rec), file: filePath, id: lineId(line.trim()) })
      // limit 0 = unlimited (used by --open, which only needs the dir).
      if (limit > 0 && entries.length >= limit) return { dir, files: names, entries }
    }
  }
  return { dir, files: names, entries }
}

export function formatEntry(rec) {
  const t = String(rec.time || '').replace('T', ' ').replace('Z', ' UTC')
  const lines = [`[${t}] ${String(rec.action || '?')}`]
  if (rec.action === 'clean') {
    const modeText = rec.mode === 'permanent' ? '永久删除' : rec.mode === 'trash' ? '系统回收站' : '隔离区'
    lines.push(`  清理 · ${modeText} · 文件会话 ${rec.quarantined ?? 0} 个（${formatBytes(rec.quarantinedBytes ?? 0)}）· 库内会话 ${rec.dbDeleted ?? 0} 个`)
    for (const b of rec.backups || []) lines.push(`  备份: ${b}`)
    for (const it of rec.items || []) {
      lines.push(`  - ${it.source} · ${it.kind} · ${it.title} · ${formatBytes(it.sizeBytes ?? 0)} · ${it.path}`)
    }
  } else if (rec.action === 'restore') {
    const dbText = rec.dbRestored ? ` · 库内 ${rec.dbRestored} 个` : ''
    const failedText = rec.failed ? ` · 未能恢复 ${rec.failed} 个` : ''
    lines.push(`  文件恢复 · 批次 ${rec.batch || '-'} · 恢复 ${rec.restored ?? 0} 个 · 跳过 ${rec.skipped ?? 0} 个${dbText}${failedText}`)
    for (const it of rec.items || []) lines.push(`  - ${it.source} · ${it.title} · ${it.path}`)
  } else if (rec.action === 'restore-db') {
    lines.push(`  库内恢复 · 恢复 ${rec.restored ?? 0} 个会话`)
    lines.push(`  备份: ${rec.backup}`)
    lines.push(`  主库: ${rec.liveDb}`)
  } else if (rec.action === 'purge') {
    const itemsText = rec.removedItems ? ` · 隔离项 ${rec.removedItems} 个` : ''
    lines.push(`  清空隔离区 · 删除 ${rec.removed ?? 0} 个批次${itemsText} · 释放 ${formatBytes(rec.bytes ?? 0)}`)
    for (const b of rec.batches || []) lines.push(`  批次: ${b}`)
  }
  return lines.join('\n')
}
