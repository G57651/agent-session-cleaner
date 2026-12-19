// Low-level helpers shared by the scanner, CLI and report renderer.

import { promises as fsp } from 'node:fs'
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

export function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

export function stableId(...parts) {
  return createHash('sha1').update(parts.join('\0'), 'utf8').digest('hex').slice(0, 12)
}

// 已发出的时间戳：进程内绝不重号（随机后缀只负责区分不同进程）。
const issuedStamps = new Set()

export function timestamp() {
  // Second-resolution ISO plus a random suffix: two cleans within the same
  // second must never share a batch dir or a backup stamp (the second write
  // would overwrite the first manifest/snapshot and orphan the data). 随机后缀
  // 不能保证这一点——4 位 base36 在同一秒内成百上千次调用时会撞（生日悖论），
  // 所以进程内再查一次重。
  let stamp
  do {
    stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.random().toString(36).slice(2, 10)
  } while (issuedStamps.has(stamp))
  issuedStamps.add(stamp)
  return stamp
}

/** 把字符串变成"合法 Unicode"：孤立代理项（被截断的 emoji、异常写入的
 *  UTF-16 片段）替换成 U+FFFD。
 *
 *  为什么必须做：JS 的 JSON.stringify 会把孤立代理项写成 `"\ud800"` 转义。
 *  这种字节串在 JSON 语法上可解析，但 Foundation 的 JSONSerialization（GUI 的
 *  JSONDecoder 走它）直接拒绝整份文档——一个坏标题会让整个 inventory 解码失败，
 *  界面一条会话都看不到。这类数据在真实会话文件里确实存在（截断写入、拼接）。
 */
export function wellFormed(value) {
  const text = String(value ?? '')
  if (typeof text.toWellFormed === 'function') return text.toWellFormed()
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) {
        out += text[i] + text[i + 1]
        i++
      } else {
        out += '\uFFFD'
      }
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      out += '\uFFFD'
    } else {
      out += text[i]
    }
  }
  return out
}

/** 递归清洗一个 JSON 值里的全部字符串（引擎输出前的最后一道关口）。 */
export function wellFormedDeep(value) {
  if (typeof value === 'string') return wellFormed(value)
  if (Array.isArray(value)) return value.map(wellFormedDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[wellFormed(key)] = wellFormedDeep(item)
    return out
  }
  return value
}

export function normalizeForCompare(p, platform = process.platform) {
  const api = pathApi(platform)
  let value = api.normalize(String(p))
  if (platform === 'win32') value = value.toLowerCase()
  return value
}

/** True when target is strictly inside root (root itself returns false). */
export function isInside(root, target, platform = process.platform) {
  const api = pathApi(platform)
  const r = normalizeForCompare(root, platform)
  const t = normalizeForCompare(target, platform)
  if (r === t) return false
  const sep = platform === 'win32' ? '\\' : '/'
  const prefix = r.endsWith(sep) ? r : r + sep
  return t.startsWith(prefix)
}

export function isAbsoluteLike(p, platform = process.platform) {
  const api = pathApi(platform)
  return api.isAbsolute(String(p))
}

/** 原子落盘：临时文件 + 重命名。直接 writeFile 覆盖既有文件时，中途崩溃/断电
 *  （或并发读）会留下半截内容——日志、隔离清单这类"丢了就无法恢复"的文件
 *  必须走这里。 */
export async function writeFileAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    await fsp.writeFile(temp, data)
    await fsp.rename(temp, file)
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => {})
    throw err
  }
}
