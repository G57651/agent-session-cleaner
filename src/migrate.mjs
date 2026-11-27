// 位置迁移：用户把备份/日志/隔离区改到新目录时，把旧目录里的文件搬过去。
// 规则：不覆盖（目标已存在同名项则跳过）、支持跨盘（rename 失败则复制后删除）、
// 拒绝互相嵌套的目录、不删除源目录本身。

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { isInside } from './util.mjs'

export async function moveDirContents(fromDir, toDir, { skipNames = [] } = {}) {
  const result = { from: fromDir || null, to: toDir || null, moved: 0, skipped: 0, errors: [] }
  if (!fromDir || !toDir) return result
  const from = path.win32.resolve(String(fromDir))
  const to = path.win32.resolve(String(toDir))
  result.from = from
  result.to = to
  if (from.toLowerCase() === to.toLowerCase()) return result
  if (isInside(to, from) || isInside(from, to)) {
    result.errors.push('新旧目录互相嵌套，已跳过迁移')
    return result
  }
  let entries
  try {
    entries = await fsp.readdir(from, { withFileTypes: true })
  } catch {
    return result // 旧目录不存在：没有需要迁移的东西
  }
  if (entries.length === 0) return result

  await fsp.mkdir(to, { recursive: true })
  for (const entry of entries) {
    if (skipNames.includes(entry.name)) continue
    const src = path.win32.join(from, entry.name)
    const dst = path.win32.join(to, entry.name)
    const exists = await fsp.lstat(dst).then(() => true).catch(() => false)
    if (exists) {
      result.skipped += 1
      continue
    }
    try {
      try {
        await fsp.rename(src, dst)
      } catch {
        // 跨卷/被占用：复制后删除
        const part = dst + '.asc-part-' + process.pid
      try {
        await fsp.cp(src, part, { recursive: true, force: false, errorOnExist: true })
        await fsp.rename(part, dst)
      } catch (err) {
        try { await fsp.rm(part, { recursive: true, force: true }) } catch { }
        throw err
      }
        await fsp.rm(src, { recursive: true, force: true })
      }
      result.moved += 1
    } catch (err) {
      result.errors.push(`${entry.name}: ${(err && err.message) || err}`)
    }
  }
  return result
}
