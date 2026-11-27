// 活动日志：把每次删除/恢复会话的操作追加为 JSONL 记录（一行一条，按月分文件）。
// 位置：默认在终端文件所在目录的 logs\ 下，可被环境变量 ASC_LOG_DIR 或设置
// logDir 覆盖。日志失败绝不影响清理/恢复本身——所有错误都被吞掉并返回原因。

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { formatBytes, terminalDir } from './util.mjs'
import { loadSettings } from './settings.mjs'

export const LOG_ACTIONS = ['clean', 'restore', 'restore-db', 'purge', 'purge-encrypted-db']

export function logRootDir(settings = null, env = process.env) {
  if (env.ASC_LOG_DIR) return path.win32.resolve(env.ASC_LOG_DIR)
  if (settings && settings.logDir) return path.win32.resolve(settings.logDir)
  return path.win32.join(terminalDir(), 'logs')
}

function monthStamp(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export async function appendActivityLog(home, entry) {
  try {
    const settings = await loadSettings(home)
    if (settings.activityLog === false) return { written: false, reason: '活动日志已关闭' }
    const dir = logRootDir(settings)
    const file = path.win32.join(dir, `activity-${monthStamp()}.jsonl`)
    await fsp.mkdir(dir, { recursive: true })
    const record = { time: new Date().toISOString(), ...entry }
    await fsp.appendFile(file, JSON.stringify(record) + '\n', 'utf8')
    return { written: true, file }
  } catch (err) {
    return { written: false, reason: (err && err.message) || String(err) }
  }
}

// 读取最近的日志条目（新→旧）。只做展示用，坏行直接跳过。
export async function listActivityEntries(home, { limit = 20, action = null } = {}) {
  const settings = await loadSettings(home)
  const dir = logRootDir(settings)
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
    let text = null
    try { text = await fsp.readFile(path.win32.join(dir, name), 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/).reverse()) {
      if (!line.trim()) continue
      let rec
      try { rec = JSON.parse(line) } catch { continue }
      if (action && rec.action !== action) continue
      entries.push(rec)
      if (entries.length >= limit) return { dir, files: names, entries }
    }
  }
  return { dir, files: names, entries }
}

export function formatActivityEntry(rec) {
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
    lines.push(`  文件恢复 · 批次 ${rec.batch || '-'} · 恢复 ${rec.restored ?? 0} 个 · 跳过 ${rec.skipped ?? 0} 个`)
    for (const it of rec.items || []) lines.push(`  - ${it.source} · ${it.title} · ${it.path}`)
  } else if (rec.action === 'restore-db') {
    lines.push(`  库内恢复 · 恢复 ${rec.restored ?? 0} 个会话`)
    lines.push(`  备份: ${rec.backup}`)
    lines.push(`  主库: ${rec.liveDb}`)
  } else if (rec.action === 'purge') {
    lines.push(`  清空隔离区 · 删除 ${rec.removed ?? 0} 个批次 · 释放 ${formatBytes(rec.bytes ?? 0)}`)
    for (const b of rec.batches || []) lines.push(`  批次: ${b}`)
  } else if (rec.action === 'purge-encrypted-db') {
    lines.push(`  整库清空加密会话库 · 删除 ${rec.removed ?? 0} 个库`)
    for (const f of rec.files || []) lines.push(`  已删除: ${f}`)
    for (const b of rec.backups || []) lines.push(`  备份: ${b}`)
  }
  return lines.join('\n')
}
