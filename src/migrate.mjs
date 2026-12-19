// 目录变更自动迁移：数据目录位置变化时把旧目录内容搬到新目录。
// - 只搬工具自己拥有的条目（由调用方提供 ownedEntry 判定），用户放进旧目录的
//   其它文件原样留下
// - 不覆盖同名（冲突项留在旧目录）
// - 拒绝互相嵌套的目录（防止把 home 迁进自己）
// - quarantine 迁移后重写 manifest 里的隔离路径（恢复依赖绝对路径）

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import { writeFileAtomic } from './util.mjs'

/** 归一化用于比较的真实路径：路径存在时取 realpath（解析符号链接），不存在时
 *  退回原路径。macOS 的卷默认大小写不敏感，路径字符串不同的两个目录可能指向
 *  同一处，比较时必须按同一口径归一。保持同步：调用方（预检、api 契约）都是
 *  同步调用。 */
function realOrRaw(value) {
  const resolved = path.resolve(String(value))
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

/** 归一化后的比较口径：darwin 上大小写不敏感（HFS+/APFS 默认），统一小写。 */
function compareForm(value) {
  const normalized = path.normalize(value)
  return process.platform === 'darwin' ? normalized.toLowerCase() : normalized
}

/** 迁移可行性预检：同路径放行；互相嵌套直接抛错（不产生任何移动）。
 *  比较用 realpath 归一：指向同一处的符号链接 / 大小写别名（~/Documents 与
 *  ~/documents）此前能绕过这条检查，迁移会把目标目录搬进它自己。 */
export function assertMovable(fromDir, toDir) {
  const fromR = compareForm(realOrRaw(fromDir))
  const toR = compareForm(realOrRaw(toDir))
  if (fromR === toR) return
  if (toR.startsWith(fromR + path.sep) || fromR.startsWith(toR + path.sep)) {
    throw new Error('新旧目录互相嵌套，拒绝迁移（请选择互不嵌套的目录）')
  }
}

/** 返回 { moved, failed, conflicts, foreign }：failed 是搬不动的条目名（留在旧
 *  目录），conflicts 是目标目录已有同名项、按"不覆盖"约定留在旧目录的条目名，
 *  foreign 是工具不拥有的条目名（同样留在旧目录）。调用方必须把三者都报告给
 *  用户——prefs 随后指向新目录，旧目录里剩下的批次/备份/日志会从界面上"消失"，
 *  静默跳过等于让用户以为数据丢了。
 *
 *  ownedEntry(name, dirent, dirPath) 由调用方给出"这个条目是不是本工具的"：
 *  用户把数据目录指到 ~/Documents 之类的真实目录时，迁移只能搬走工具自己的
 *  文件，用户自己的文档、照片必须原地不动。 */
export async function moveDirContents(fromDir, toDir, { ownedEntry = null } = {}) {
  assertMovable(fromDir, toDir)
  const fromR = path.resolve(fromDir)
  const toR = path.resolve(toDir)
  if (compareForm(realOrRaw(fromR)) === compareForm(realOrRaw(toR))) {
    return { moved: 0, failed: [], conflicts: [], foreign: [] }
  }
  await fsp.mkdir(toR, { recursive: true })
  let moved = 0
  const failed = []
  const conflicts = []
  const foreign = []
  let entries = []
  try { entries = await fsp.readdir(fromR, { withFileTypes: true }) } catch { return { moved: 0, failed: [], conflicts: [], foreign: [] } }
  for (const entry of entries) {
    // 不属于本工具的条目（用户自己的文件）：原样留在旧目录。
    if (ownedEntry && !(await ownedEntry(entry.name, entry, fromR))) {
      foreign.push(entry.name)
      continue
    }
    const src = path.join(fromR, entry.name)
    const dest = path.join(toR, entry.name)
    // 不覆盖同名（冲突项留在旧目录）
    if (existsSync(dest)) { conflicts.push(entry.name); continue }
    try {
      await fsp.rename(src, dest)
      moved++
    } catch {
      // 跨盘：复制后删除源
      try {
        await fsp.cp(src, dest, { recursive: true, preserveTimestamps: true })
        await fsp.rm(src, { recursive: true, force: true })
        moved++
      } catch { failed.push(entry.name) }
    }
  }
  return { moved, failed, conflicts, foreign }
}

/** quarantine 迁移后重写 manifest 里的隔离路径前缀（oldBase → newBase）。
 *  单个清单读不出/写不进只跳过该批次（返回 failed 清单路径），不中断整体。 */
export async function rewriteQuarantineManifests(quarantineDir, oldBase, newBase) {
  let rewritten = 0
  const failed = []
  let entries = []
  try { entries = await fsp.readdir(quarantineDir, { withFileTypes: true }) } catch { return { rewritten: 0, failed } }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const manifestPath = path.join(quarantineDir, entry.name, 'manifest.json')
    let manifest
    try { manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8')) } catch { continue }
    let changed = false
    const fix = (p) => {
      if (typeof p !== 'string') return p
      // 兼容两种分隔符：darwin manifest 用 '/'，win32 用 '\'。
      if (p === oldBase || p.startsWith(oldBase + '/') || p.startsWith(oldBase + '\\')) {
        changed = true
        return newBase + p.slice(oldBase.length)
      }
      return p
    }
    for (const item of manifest.items || []) {
      for (const mapping of item.paths || []) {
        if (typeof mapping.to === 'string') mapping.to = fix(mapping.to)
      }
    }
    if (changed) {
      // 原子替换：清单是恢复的唯一依据，直接覆盖写到一半崩溃会让整个批次
      // 变成不可恢复。
      try {
        await writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
        rewritten++
      } catch { failed.push(manifestPath) }
    }
  }
  return { rewritten, failed }
}
