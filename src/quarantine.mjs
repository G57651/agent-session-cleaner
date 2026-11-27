// Quarantine and restore. The default clean mode moves artifacts into
// ~/.agent-session-cleaner/quarantine/<timestamp>/ with a manifest so every
// action can be reversed.

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstatOrNull, isInside, pathApi, stableId, timestamp } from './util.mjs'
import { quarantineRoot, validateArtifact } from './safety.mjs'

const execFileAsync = promisify(execFile)

function apiFor(platform) {
  return pathApi(platform)
}

function sanitizeSegment(value) {
  return String(value).replace(/[<>:"|?*\0]/g, '_').replace(/^\.+$/, '_') || '_'
}

function safeRelative(root, target, platform) {
  const api = apiFor(platform)
  const rel = api.relative(root, target)
  if (!rel || rel.startsWith('..') || api.isAbsolute(rel)) {
    throw new Error(`路径不在安全根内: ${target}`)
  }
  return rel.split(/[\\/]+/).filter(Boolean).map(sanitizeSegment).join('__')
}

async function uniquePath(candidate) {
  let dest = candidate
  let index = 2
  while (await lstatOrNull(dest)) {
    dest = `${candidate}-${index}`
    index++
  }
  return dest
}

async function movePath(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true })
  try {
    await fsp.rename(from, to)
    return
  } catch (err) {
    if (err.code !== 'EXDEV') throw err
  }
  // Cross-volume fallback: copy to a temp sibling first, then rename into place.
  // 直接 cp 到最终名时，中途失败（磁盘满/权限）会在目标留下半截文件，卡死后续恢复重试。
  const part = to + '.asc-part-' + process.pid
  try {
    await fsp.cp(from, part, { recursive: true, force: false, errorOnExist: true, dereference: false })
    await fsp.rename(part, to)
  } catch (err) {
    try { await fsp.rm(part, { recursive: true, force: true }) } catch { }
    throw err
  }
  await fsp.rm(from, { recursive: true, force: true })
}

// Windows 上"目标被进程占用"的错误码：整目录 rename 会因目录内任一文件被打开而失败
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'])

function busyError(target, err, detail = '') {
  const e = new Error(
    `目标被其他程序占用，无法移动: ${target}`
    + `（请完全退出正在使用该目录的应用后重试${detail ? '；' + detail : ''}）`
    + `: ${err.code || ''} ${err.message || ''}`.trim(),
  )
  e.code = 'ASC_BUSY'
  return e
}

/**
 * 移动一个路径；整目录被占用时降级为"逐项移动"。
 *
 * 为什么需要：清理日志/缓存目录时，应用（如 WorkBuddy）正在往里面写滚动日志，
 * 目录里只要有文件被持有，整目录 rename 就一定 EPERM——哪怕其余文件都可移动。
 * 降级后能移走的移走，被锁定的文件跳过并上报，用户看到"部分完成"而不是全盘失败。
 *
 * @returns {{ moved: Array<{from:string,to:string}>, locked: Array<{path:string,code:string}> }}
 */
async function movePathResilient(from, to, { api }) {
  try {
    await movePath(from, to)
    return { moved: [{ from, to }], locked: [] }
  } catch (err) {
    const st = await lstatOrNull(from)
    if (!BUSY_CODES.has(err.code) || !st || !st.isDirectory()) {
      if (BUSY_CODES.has(err.code)) throw busyError(from, err)
      throw err
    }
    // 目录被占用：逐文件移动，跳过硬锁定的项
    const moved = []
    const locked = []
    const walk = async (relDir) => {
      const srcDir = relDir ? api.join(from, relDir) : from
      let entries
      try {
        entries = await fsp.readdir(srcDir, { withFileTypes: true })
      } catch (e) {
        locked.push({ path: srcDir, code: e.code || 'EACCES' })
        return
      }
      for (const entry of entries) {
        const src = api.join(srcDir, entry.name)
        const relChild = relDir ? api.join(relDir, entry.name) : entry.name
        const dst = api.join(to, relChild)
        if (entry.isDirectory() && !entry.isSymbolicLink()) { await walk(relChild); continue }
        try {
          await fsp.mkdir(api.dirname(dst), { recursive: true })
          await fsp.rename(src, dst)
          moved.push({ from: src, to: dst })
        } catch (e) {
          if (BUSY_CODES.has(e.code) || e.code === 'ENOENT') {
            locked.push({ path: src, code: e.code })
          } else {
            throw e
          }
        }
      }
    }
    try {
      await walk('')
    } catch (e) {
      // 逐项移动中途遇到非占用类错误（磁盘满、权限拒绝）：搬回已移动的，保持源目录完整
      await rollbackMoves(moved)
      throw e
    }
    // 全部文件都被占用：整体失败，交由调用方决定是跳过该条目还是报错
    if (moved.length === 0) throw busyError(from, err, `${locked.length} 个文件均被占用`)
    // 清掉源侧已空的目录（自底向上；仍被占用/非空的忽略）
    await pruneEmptyDirs(from, api)
    return { moved, locked }
  }
}

/** 自底向上删除空目录（尽力而为，不抛错）。 */
async function pruneEmptyDirs(dir, api) {
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) await pruneEmptyDirs(api.join(dir, entry.name), api)
  }
  try {
    const left = await fsp.readdir(dir)
    if (left.length === 0) await fsp.rmdir(dir)
  } catch { /* 非空/被占用：保留 */ }
}

async function writeJsonAtomic(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  await fsp.writeFile(temp, JSON.stringify(value, null, 2) + '\n')
  await fsp.rename(temp, file)
}

async function moveToWindowsRecycleBin(target) {
  const quoted = "'" + String(target).replaceAll("'", "''") + "'"
  const stat = await lstatOrNull(target)
  const method = stat && stat.isDirectory() ? 'DeleteDirectory' : 'DeleteFile'
  const script = [
    'Add-Type -AssemblyName Microsoft.VisualBasic;',
    `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}(${quoted}, 'OnlyErrorDialogs', 'SendToRecycleBin')`,
  ].join(' ')
  await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
}

async function moveToTrash(target) {
  return moveToWindowsRecycleBin(target)
}

async function rollbackMoves(moved) {
  for (const step of [...moved].reverse()) {
    try {
      await movePath(step.to, step.from)
    } catch {
      // Best effort; the manifest still records where the data went.
    }
  }
}

/**
 * Move/delete artifacts.
 * mode: 'quarantine' (default), 'trash', 'permanent'
 */
export async function quarantineArtifacts(artifacts, {
  home,
  platform = process.platform,
  mode = 'quarantine',
  rootDir = null,
} = {}) {
  if (!['quarantine', 'trash', 'permanent'].includes(mode)) {
    throw new Error(`未知清理模式: ${mode}`)
  }
  const api = apiFor(platform)
  const base = rootDir ? api.resolve(String(rootDir)) : quarantineRoot(home, platform)
  const batchId = timestamp()
  const isHistoryOnly = mode !== 'quarantine'
  const batchDir = isHistoryOnly
    ? api.join(base, 'history', batchId)
    : api.join(base, 'quarantine', batchId)
  const manifestPath = api.join(batchDir, 'manifest.json')
  const manifest = {
    version: 1,
    batchId,
    createdAt: new Date().toISOString(),
    mode,
    platform,
    home,
    items: [],
  }

  await fsp.mkdir(batchDir, { recursive: true })

  // 被占用而未能移动的文件总数（降级移动时累计），供调用方提示用户
  let lockedCount = 0
  // 完全被占用、整条跳过的条目
  const skippedBusy = []

  for (const artifact of artifacts) {
    if (artifact.kind === 'db') {
      throw new Error(`共享数据库不支持自动清理（只报告）: ${artifact.primary}`)
    }
    await validateArtifact(artifact, { platform })
    const item = {
      id: artifact.id || stableId(artifact.source || '', String(artifact.primary)),
      source: artifact.source,
      sourceLabel: artifact.sourceLabel || artifact.source,
      kind: artifact.kind,
      sizeBytes: artifact.sizeBytes,
      mtimeMs: artifact.mtimeMs,
      primary: artifact.primary,
      paths: [],
      // 被占用而未能移动的文件（降级移动时记录）：恢复/清理都不受影响，只是本次没搬走
      locked: [],
    }

    const moved = []
    // 伴随文件若位于工件目录内部（如 Cline 的 <dir>/<id>.json），会随目录一起被移动；
    // 不剔除的话，目录移走后再按原路径移动伴随文件必然 ENOENT，导致整次清理回滚失败。
    const pathsToMove = []
    for (const p of artifact.paths) {
      const covered = pathsToMove.some((kept) => {
        const keptAbs = api.join(kept)
        const pAbs = api.join(p)
        return pAbs.toLowerCase().startsWith(keptAbs.toLowerCase().endsWith(api.sep) ? keptAbs.toLowerCase() : keptAbs.toLowerCase() + api.sep)
      })
      if (!covered) pathsToMove.push(p)
    }
    try {
      for (const sourcePath of pathsToMove) {
        if (mode === 'permanent') {
          await fsp.rm(sourcePath, { recursive: true, force: false })
          item.paths.push({ from: sourcePath, deleted: true })
          continue
        }
        if (mode === 'trash') {
          await moveToTrash(sourcePath)
          item.paths.push({ from: sourcePath, trashed: true })
          continue
        }
        const rel = safeRelative(artifact.root, sourcePath, platform)
        const dest = await uniquePath(api.join(batchDir, 'data', sanitizeSegment(artifact.source || 'unknown'), rel))
        // 整目录被占用时降级为逐文件移动：能移走的进隔离区，被锁定的记在 item.locked
        const res = await movePathResilient(sourcePath, dest, { api })
        for (const m of res.moved) {
          moved.push(m)
          item.paths.push({ from: m.from, to: m.to })
        }
        for (const l of res.locked) {
          lockedCount++
          item.locked.push({ path: l.path, code: l.code })
        }
      }
    } catch (err) {
      if (mode === 'quarantine') await rollbackMoves(moved)
      // 单个条目完全被占用：跳过它、继续清理其余条目（整批失败太粗暴）。
      // 记入 skippedBusy，由调用方在结果里如实告知用户。
      if (err.code === 'ASC_BUSY') {
        skippedBusy.push({ id: item.id, source: item.source, primary: item.primary, reason: err.message })
        continue
      }
      throw err
    }

    manifest.items.push(item)
    await writeJsonAtomic(manifestPath, manifest)
  }

  await writeJsonAtomic(manifestPath, manifest)
  // 全部条目都被占用跳过：不留空批次目录（否则隔离库会出现 0 项批次）
  if (manifest.items.length === 0) {
    try { await fsp.rm(batchDir, { recursive: true, force: true }) } catch { /* 清理失败不影响结果 */ }
  }
  return { mode, batchId, dir: batchDir, manifestPath, manifest, lockedCount, skippedBusy }
}

export async function listBatches({ home, platform = process.platform, rootDir = null } = {}) {
  const api = apiFor(platform)
  const root = api.join(rootDir ? api.resolve(String(rootDir)) : quarantineRoot(home, platform), 'quarantine')
  let entries = []
  try {
    entries = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const batches = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const manifestPath = api.join(root, entry.name, 'manifest.json')
    try {
      const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
      if (manifest && Array.isArray(manifest.items)) {
        batches.push({ ...manifest, manifestPath })
      }
    } catch {
      // Ignore incomplete batches; they are not restorable.
    }
  }
  return batches.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
}

async function restoreItem(batch, item, platform) {
  if (item.restoredAt) return { skipped: true, item }
  if (!item.paths.some((mapping) => mapping.to)) {
    throw new Error(`批次 ${batch.batchId} 是 ${batch.mode} 模式，没有可恢复的隔离副本`)
  }
  const restored = []
  try {
    for (const mapping of item.paths) {
      if (!mapping.to) continue
      const exists = await lstatOrNull(mapping.from)
      if (exists) throw new Error(`原路径已存在，拒绝覆盖: ${mapping.from}`)
      const quarantined = await lstatOrNull(mapping.to)
      if (!quarantined) throw new Error(`隔离区文件缺失: ${mapping.to}`)
      await fsp.mkdir(path.dirname(mapping.from), { recursive: true })
      await movePath(mapping.to, mapping.from)
      restored.push({ from: mapping.to, to: mapping.from })
    }
  } catch (err) {
    for (const step of restored.reverse()) {
      try {
        await movePath(step.to, step.from)
      } catch {
        // Leave the manifest intact for manual recovery.
      }
    }
    throw err
  }
  item.restoredAt = new Date().toISOString()
  return { restored: true, item }
}

export async function restoreArtifacts({
  home,
  platform = process.platform,
  itemId = null,
  batchId = null,
  last = false,
  all = false,
  rootDir = null,
} = {}) {
  const batches = await listBatches({ home, platform, rootDir })
  if (batches.length === 0) throw new Error('没有可恢复的隔离批次')

  let targets = []
  if (itemId) {
    for (const batch of batches) {
      const item = batch.items.find((x) => x.id === itemId)
      if (item) targets.push({ batch, item })
    }
    if (targets.length === 0) throw new Error(`找不到隔离项: ${itemId}`)
    if (targets.length > 1) throw new Error(`隔离项 id 不唯一，请改用 --batch: ${itemId}`)
  } else if (batchId) {
    const batch = batches.find((x) => x.batchId === batchId)
    if (!batch) throw new Error(`找不到批次: ${batchId}`)
    targets = batch.items.map((item) => ({ batch, item }))
  } else if (last || (!all && !batchId)) {
    const batch = batches[0]
    targets = batch.items.map((item) => ({ batch, item }))
  } else if (all) {
    targets = batches.flatMap((batch) => batch.items.map((item) => ({ batch, item })))
  }

  const results = []
  for (const { batch, item } of targets) {
    const result = await restoreItem(batch, item, platform)
    results.push(result)
    await writeJsonAtomic(batch.manifestPath, batch)
  }
  return results
}

/**
 * Permanently remove quarantine batches. This is the command that actually frees
 * disk space after a quarantine-mode clean.
 */
export async function purgeQuarantine({
  home,
  platform = process.platform,
  olderThanDays = 30,
  all = false,
  batchId = null,
  dryRun = true,
  rootDir = null,
} = {}) {
  const api = apiFor(platform)
  const batches = await listBatches({ home, platform, rootDir })
  const root = api.join(rootDir ? api.resolve(String(rootDir)) : quarantineRoot(home, platform), 'quarantine')
  const now = Date.now()
  const selected = batches.filter((batch) => {
    if (batchId) return batch.batchId === batchId
    if (all) return true
    const created = Date.parse(batch.createdAt || '')
    if (!Number.isFinite(created)) return false
    return (now - created) / 86_400_000 >= olderThanDays
  })

  if (selected.length === 0) {
    return { batches: [], bytes: 0, removed: 0 }
  }

  let bytes = 0
  for (const batch of selected) {
    bytes += batch.items.reduce((n, item) => n + (item.sizeBytes || 0), 0)
    const dir = api.dirname(batch.manifestPath)
    if (!isInside(root, dir, platform)) {
      throw new Error(`拒绝删除隔离区之外的批次: ${dir}`)
    }
  }

  if (!dryRun) {
    for (const batch of selected) {
      const dir = api.dirname(batch.manifestPath)
      await fsp.rm(dir, { recursive: true, force: false })
    }
  }
  return { batches: selected, bytes, removed: dryRun ? 0 : selected.length }
}

/**
 * 隔离库条目级操作：列出全部批次+条目 JSON、条目级恢复、条目级永久删除。
 * 这些函数供 GUI「隔离库」独立窗口调用。
 */

/** 隔离库 JSON 列表：全部批次 + 每批次条目明细 */
export async function quarantineVault({ home, platform = process.platform, rootDir = null } = {}) {
  const batches = await listBatches({ home, platform, rootDir })
  return {
    generatedAt: new Date().toISOString(),
    batches: batches.map((b) => ({
      batchId: b.batchId,
      createdAt: b.createdAt,
      mode: b.mode,
      manifestPath: b.manifestPath,
      items: (b.items || []).map((item) => ({
        id: item.id,
        source: item.source,
        kind: item.kind,
        title: item.title || '',
        sizeBytes: item.sizeBytes || 0,
        mtimeMs: item.mtimeMs || 0,
        restoredAt: item.restoredAt || null,
        paths: (item.paths || []).map((p) => ({ from: p.from, to: p.to || null, trashed: !!p.trashed })),
      })),
    })),
  }
}

/** 条目级恢复：从指定批次恢复指定条目到原路径 */
export async function restoreQuarantineItems({ home, platform = process.platform, batchId, itemIds = [], rootDir = null } = {}) {
  const batches = await listBatches({ home, platform, rootDir })
  const batch = batches.find((b) => b.batchId === batchId)
  if (!batch) throw new Error(`找不到批次: ${batchId}`)
  const results = []
  for (const itemId of itemIds) {
    const item = batch.items.find((x) => x.id === itemId)
    if (!item) { results.push({ id: itemId, error: '条目不存在' }); continue }
    try {
      const result = await restoreItem(batch, item, platform)
      results.push({ id: itemId, ...result })
    } catch (err) {
      // error 分支也带 item：GUI/活动日志需要展示条目信息（如「原路径已存在」的跳过原因）
      results.push({ id: itemId, item, error: err.message })
    }
    await writeJsonAtomic(batch.manifestPath, batch)
  }
  return results
}

/** 条目级永久删除：从指定批次永久删除指定条目（含隔离区文件） */
export async function purgeQuarantineItems({ home, platform = process.platform, batchId, itemIds = [], rootDir = null } = {}) {
  const api = apiFor(platform)
  const batches = await listBatches({ home, platform, rootDir })
  const batch = batches.find((b) => b.batchId === batchId)
  if (!batch) throw new Error(`找不到批次: ${batchId}`)
  const root = api.join(rootDir ? api.resolve(String(rootDir)) : quarantineRoot(home, platform), 'quarantine')
  const purgedIds = new Set(itemIds.map(String))
  const results = []
  for (const item of batch.items) {
    if (!purgedIds.has(String(item.id))) continue
    for (const mapping of item.paths || []) {
      if (mapping.to) {
        const dir = api.dirname(mapping.to)
        if (!isInside(root, dir, platform)) throw new Error(`拒绝删除隔离区之外的文件: ${mapping.to}`)
        await fsp.rm(mapping.to, { recursive: true, force: true })
      }
    }
    results.push({ id: item.id, purged: true, item })
    item.purgedAt = new Date().toISOString()
  }
  // 从 manifest 中移除已删除的条目
  batch.items = batch.items.filter((item) => !purgedIds.has(String(item.id)))
  await writeJsonAtomic(batch.manifestPath, batch)
  // 批次空了就删整个批次目录
  if (batch.items.length === 0) {
    const dir = api.dirname(batch.manifestPath)
    if (isInside(root, dir, platform)) await fsp.rm(dir, { recursive: true, force: false })
  }
  return results
}
