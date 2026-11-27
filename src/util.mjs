// Low-level helpers shared by the scanner, CLI and report renderer.

import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.venv', 'venv',
  'dist', 'build', '.next', '.turbo', '.cache', 'target', 'out',
  '.idea', '.vscode', '__pycache__', '.pytest_cache', '.mypy_cache',
])

export async function lstatOrNull(p) {
  try {
    return await fsp.lstat(p)
  } catch {
    return null
  }
}

export async function readdirOrNull(p) {
  try {
    return await fsp.readdir(p, { withFileTypes: true })
  } catch {
    return null
  }
}

/**
 * Map with bounded concurrency, preserving input order.
 *
 * Scanning thousands of session files is I/O bound; running the per-artifact
 * stat/measure work strictly sequentially makes the GUI wait needlessly.
 * Keep the default small (8) so spinning disks and antivirus filters are not
 * overwhelmed.
 */
export async function mapLimit(items, limit, fn) {
  const list = [...items]
  const results = new Array(list.length)
  const width = Math.max(1, Math.min(Number(limit) || 1, list.length || 1))
  let next = 0
  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      const index = next++
      if (index >= list.length) return
      results[index] = await fn(list[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  const digits = value >= 10 ? 0 : 1
  return `${value.toFixed(digits)} ${units[unit]}`
}

export function parseSize(text) {
  if (typeof text === 'number') return text
  const raw = String(text ?? '').trim()
  if (!raw) return 0
  const match = /^(\d+(?:\.\d+)?)\s*(B|K|KB|M|MB|G|GB|T|TB)?$/i.exec(raw)
  if (!match) throw new Error(`无法识别的大小: ${raw}（示例: 512KB、10MB、1.5GB）`)
  const value = Number.parseFloat(match[1])
  const unit = (match[2] || 'B').toUpperCase()
  const multiplier = unit.startsWith('T') ? 1024 ** 4
    : unit.startsWith('G') ? 1024 ** 3
      : unit.startsWith('M') ? 1024 ** 2
        : unit.startsWith('K') ? 1024
          : 1
  return Math.round(value * multiplier)
}

export function formatAge(ms) {
  const days = Number(ms) / 86_400_000
  if (!Number.isFinite(days) || days < 0) return '—'
  if (days < 1) return `${Math.max(1, Math.round(days * 24))}h`
  if (days < 30) return `${Math.round(days)}d`
  if (days < 365) return `${Math.round(days / 30)}mo`
  return `${(days / 365).toFixed(1)}y`
}

export function formatAgeDays(days) {
  if (!Number.isFinite(days)) return '—'
  if (days < 1) return `${Math.max(1, Math.round(days * 24))}h`
  if (days < 30) return `${Math.round(days)}d`
  if (days < 365) return `${Math.round(days / 30)}mo`
  return `${(days / 365).toFixed(1)}y`
}

export function pathApi() {
  return path.win32
}

export function shortPath(p, home) {
  const value = String(p)
  if (!home) return value
  const sep = path.win32.sep
  const prefix = home.endsWith(sep) ? home : home + sep
  const compareValue = value.toLowerCase()
  const compareHome = home.toLowerCase()
  const comparePrefix = prefix.toLowerCase()
  if (compareValue === compareHome) return '~'
  if (compareValue.startsWith(comparePrefix)) return '~' + value.slice(home.length)
  return value
}

export function stableId(...parts) {
  return createHash('sha1').update(parts.join('\0'), 'utf8').digest('hex').slice(0, 12)
}

export function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

// “终端文件”所在目录：EXE 启动器通过 ASC_LAUNCH_DIR 传入自身目录；
// 源码运行取入口脚本所在目录；两者都拿不到时回退用户主目录。
export function terminalDir() {
  if (process.env.ASC_LAUNCH_DIR) return path.win32.resolve(process.env.ASC_LAUNCH_DIR)
  if (process.argv[1] && process.argv[1] !== '-e') {
    return path.dirname(path.resolve(process.argv[1]))
  }
  return os.homedir()
}

// 数据库备份根目录：ASC_BACKUP_DIR（显式覆盖）> 设置里的 backupDir > “当前终端文件”目录下的 db-backups\
export function backupRootDir(settings = null) {
  if (process.env.ASC_BACKUP_DIR) return path.win32.resolve(process.env.ASC_BACKUP_DIR)
  if (settings && settings.backupDir) return path.win32.resolve(settings.backupDir)
  return path.win32.join(terminalDir(), 'db-backups')
}

export function normalizeForCompare(p) {
  return path.win32.normalize(String(p)).toLowerCase()
}

/** True when target is strictly inside root (root itself returns false). */
export function isInside(root, target) {
  const r = normalizeForCompare(root)
  const t = normalizeForCompare(target)
  if (r === t) return false
  const prefix = r.endsWith('\\') ? r : r + '\\'
  return t.startsWith(prefix)
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function truncate(value, width) {
  const s = String(value)
  if (s.length <= width) return s
  if (width <= 1) return '…'
  return s.slice(0, width - 1) + '…'
}

export function padEnd(value, width) {
  const s = String(value)
  return s.length >= width ? s : s + ' '.repeat(width - s.length)
}

export function isAbsoluteLike(p, platform = process.platform) {
  const api = pathApi(platform)
  return api.isAbsolute(String(p))
}
