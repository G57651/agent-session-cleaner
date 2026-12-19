// Quarantine and restore. The default clean mode moves artifacts into
// ~/.agent-session-cleaner/quarantine/<timestamp>/ with a manifest so every
// action can be reversed.

import { constants as fsConstants, promises as fsp } from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstatOrNull, isInside, pathApi, stableId, timestamp, writeFileAtomic } from './util.mjs'
import { quarantineRoot, validateArtifact } from './safety.mjs'
import { loadPrefs, quarantineDirPath } from './prefs.mjs'
import { createSources, createAuxArtifacts } from './registry.mjs'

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

/** Real path of the nearest existing ancestor + the non-existing tail. Used for
 * containment checks on paths that will be created by restore. */
async function nearestExistingRealPath(value) {
  let current = path.resolve(String(value))
  const tail = []
  for (;;) {
    try {
      const real = await fsp.realpath(current)
      return path.join(real, ...tail.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return null
      tail.push(path.basename(current))
      current = parent
    }
  }
}

/** Lexically inside + realpath-inside. This blocks ancestors that are symlinks
 * pointing outside the declared root. */
async function assertRealContained(root, target, platform, label) {
  const api = apiFor(platform)
  const rootResolved = api.resolve(String(root))
  const targetResolved = api.resolve(String(target))
  if (targetResolved === rootResolved || !isInside(rootResolved, targetResolved, platform)) {
    throw new Error(`${label}不在安全根内: ${targetResolved}`)
  }
  const rootReal = await fsp.realpath(rootResolved).catch(() => null)
  if (!rootReal) throw new Error(`${label}的安全根不存在: ${rootResolved}`)
  const targetReal = await nearestExistingRealPath(targetResolved)
  if (!targetReal || targetReal === rootReal || !isInside(rootReal, targetReal, platform)) {
    throw new Error(`${label}经符号链接逃逸安全根: ${targetResolved} -> ${targetReal || '?'}`)
  }
}

async function movePathNoReplace(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true })
  const st = await lstatOrNull(from)
  if (!st) throw new Error(`源路径不存在: ${from}`)
  if (st.isFile()) {
    try {
      await fsp.link(from, to)
      await fsp.rm(from, { force: true })
      return
    } catch (err) {
      if (err.code === 'EEXIST') throw err
      if (err.code !== 'EXDEV' && err.code !== 'EPERM' && err.code !== 'ENOTSUP') throw err
    }
    await fsp.copyFile(from, to, fsConstants.COPYFILE_EXCL)
    await fsp.utimes(to, st.atime, st.mtime).catch(() => {})
    await fsp.rm(from, { force: true })
    return
  }
  // Directories: cp with errorOnExist avoids replacing a path created while the
  // restore was in flight. (rename would silently overwrite files.)
  await fsp.cp(from, to, { recursive: true, force: false, errorOnExist: true, dereference: false })
  await preserveTimes(from, to)
  await fsp.rm(from, { recursive: true, force: true })
}

/** Recursively copy timestamps so a moved/restored session keeps its age
 * (rename does this for free; the cross-volume copy path must do it manually,
 * otherwise a restored transcript would look freshly written → "active"). */
async function preserveTimes(from, to) {
  const st = await lstatOrNull(from)
  if (!st) return
  await fsp.utimes(to, st.atime, st.mtime).catch(() => {})
  if (!st.isDirectory()) return
  const entries = await fsp.readdir(from, { withFileTypes: true }).catch(() => [])
  for (const entry of entries || []) {
    await preserveTimes(path.join(from, entry.name), path.join(to, entry.name))
  }
}

async function movePath(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true })
  try {
    await fsp.rename(from, to)
    return
  } catch (err) {
    if (err.code !== 'EXDEV') throw err
  }
  // Cross-volume fallback: copy then remove the source.
  await fsp.cp(from, to, { recursive: true, force: false, errorOnExist: true, dereference: false })
  await preserveTimes(from, to)
  await fsp.rm(from, { recursive: true, force: true })
}

async function writeJsonAtomic(file, value) {
  await writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n')
}

async function moveToMacTrash(target) {
  const escaped = String(target).replaceAll('\\', '\\\\').replaceAll('"', '\\"')
  await execFileAsync('osascript', ['-e', `tell application "Finder" to delete POSIX file "${escaped}"`])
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

async function moveToLinuxTrash(target) {
  await execFileAsync('gio', ['trash', target])
}

async function moveToTrash(target, platform) {
  if (platform === 'darwin') return moveToMacTrash(target)
  if (platform === 'win32') return moveToWindowsRecycleBin(target)
  return moveToLinuxTrash(target)
}

/** 把已搬移的步骤逆序搬回。尽力而为：原路径被重新占用、跨盘复制失败等都会
 *  让个别步骤搬不回去（返回这些步骤），调用方必须据此决定批次目录的去留。 */
async function rollbackMoves(moved) {
  const failed = []
  for (const step of [...moved].reverse()) {
    try {
      await movePath(step.to, step.from)
    } catch {
      failed.push(step)
    }
  }
  return failed
}

/**
 * Move/delete artifacts.
 * mode: 'quarantine' (default), 'trash', 'permanent'
 */
export async function quarantineArtifacts(artifacts, {
  home,
  platform = process.platform,
  mode = 'quarantine',
  onProgress = null,
} = {}) {
  if (!['quarantine', 'trash', 'permanent'].includes(mode)) {
    throw new Error(`未知清理模式: ${mode}`)
  }
  const api = apiFor(platform)
  const prefs = await loadPrefs(home)
  const base = quarantineRoot(home, platform)
  const batchId = timestamp()
  const isHistoryOnly = mode !== 'quarantine'
  const batchDir = isHistoryOnly
    ? api.join(base, 'history', batchId)
    : api.join(prefs.quarantineDir
        ? path.resolve(prefs.quarantineDir)
        : api.join(base, 'quarantine'), batchId)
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
  // 全批次回滚清单：跨工件的搬移也算进来。任一工件失败时把已搬的全部搬回，
  // 否则前面的会话被静默隔离而用户只看到一个错误（P1）。
  const batchMoved = []
  try {
    let done = 0
    for (const artifact of artifacts) {
      onProgress?.(done, artifacts.length)
      if (artifact.kind === 'db' && !artifact.dbFileCleanable) {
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
        root: artifact.root,
        paths: [],
      }

      const moved = []
      try {
        for (const sourcePath of artifact.paths) {
          if (mode === 'permanent') {
            await fsp.rm(sourcePath, { recursive: true, force: false })
            item.paths.push({ from: sourcePath, deleted: true })
            continue
          }
          if (mode === 'trash') {
            await moveToTrash(sourcePath, platform)
            item.paths.push({ from: sourcePath, trashed: true })
            continue
          }
          const rel = safeRelative(artifact.root, sourcePath, platform)
          const dest = await uniquePath(api.join(batchDir, 'data', sanitizeSegment(artifact.source || 'unknown'), rel))
          await movePath(sourcePath, dest)
          moved.push({ from: sourcePath, to: dest })
          batchMoved.push({ from: sourcePath, to: dest })
          item.paths.push({ from: sourcePath, to: dest })
        }
      } catch (err) {
        if (mode === 'quarantine') {
          await rollbackMoves(moved)
          // 记下这个工件已经搬走的路径：外层回滚后据此判断是否还有搬不回去的副本。
          if (item.paths.length > 0) manifest.items.push(item)
        } else if (item.paths.length > 0) {
          // trash/permanent 没有回滚：至少把已执行的路径记录写进 manifest，
          // 否则中途失败会让已删除/已进废纸篓的文件完全无迹可查。
          manifest.items.push(item)
          await writeJsonAtomic(manifestPath, manifest).catch(() => {})
        }
        throw err
      }

      done++
      manifest.items.push(item)
      await writeJsonAtomic(manifestPath, manifest)
    }
  } catch (err) {
    if (mode === 'quarantine') {
      await rollbackMoves(batchMoved)
      // 回滚是尽力而为：逐项核对隔离副本是否还在。批次目录清空了才移除——
      // 搬不回去的副本是这些会话仅存的一份，必须连同清单一起留在隔离区，
      // 绝不能为了让界面干净就连目录一起删掉。
      const leftover = []
      for (const item of manifest.items) {
        const kept = []
        for (const mapping of item.paths) {
          if (!mapping.to || await lstatOrNull(mapping.to)) kept.push(mapping)
        }
        item.paths = kept
        if (kept.some((mapping) => mapping.to)) leftover.push(item)
      }
      manifest.items = leftover
      if (leftover.length === 0) {
        await fsp.rm(batchDir, { recursive: true, force: true }).catch(() => {})
      } else {
        await writeJsonAtomic(manifestPath, manifest).catch(() => {})
        const failure = err instanceof Error ? err : new Error(String(err))
        const names = leftover.map((item) => path.basename(item.primary)).slice(0, 3).join('、')
        failure.message += `\n⚠ ${leftover.length} 项文件会话已搬入隔离区但未能搬回原位（${names}）：批次 ${batchId} 保留在隔离区，可在「隔离区」窗口恢复`
        throw failure
      }
    }
    throw err
  }

  await writeJsonAtomic(manifestPath, manifest)
  return { mode, batchId, dir: batchDir, manifestPath, manifest }
}

export async function listBatches({ home, platform = process.platform } = {}) {
  const api = apiFor(platform)
  const prefs = await loadPrefs(home)
  const root = prefs.quarantineDir
    ? path.resolve(prefs.quarantineDir)
    : api.join(quarantineRoot(home, platform), 'quarantine')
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
      if (manifest && typeof manifest === 'object' && Array.isArray(manifest.items)) {
        batches.push({ ...normalizeManifest(manifest, entry.name), manifestPath })
      }
    } catch {
      // Ignore incomplete batches; they are not restorable.
    }
  }
  return batches.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
}

/** 清单形状归一：GUI 按固定形状解码整份批次列表，一份手改过/早期版本写出的清单
 *  缺了字段，整个隔离区窗口都会解码失败——其余完好的批次也恢复不了。
 *  归一后缺的字段取安全默认值，坏条目（没有原路径的）直接丢弃。 */
function normalizeManifest(manifest, dirName) {
  const items = manifest.items
    .filter((item) => item && typeof item === 'object' && typeof item.primary === 'string')
    .map((item) => ({
      ...item,
      id: typeof item.id === 'string' && item.id ? item.id : stableId(item.source || '', item.primary),
      source: typeof item.source === 'string' ? item.source : '',
      kind: typeof item.kind === 'string' ? item.kind : 'session',
      sizeBytes: Number.isFinite(Number(item.sizeBytes)) ? Number(item.sizeBytes) : 0,
      paths: Array.isArray(item.paths) ? item.paths : [],
    }))
  return {
    ...manifest,
    batchId: typeof manifest.batchId === 'string' && manifest.batchId ? manifest.batchId : dirName,
    createdAt: typeof manifest.createdAt === 'string' && manifest.createdAt ? manifest.createdAt : new Date(0).toISOString(),
    mode: typeof manifest.mode === 'string' && manifest.mode ? manifest.mode : 'quarantine',
    items,
  }
}

async function restoreSourceRoots(home, platform) {
  const roots = new Set([path.resolve(String(home))])
  for (const source of createSources({ home, platform, env: process.env })) {
    for (const root of source.roots) roots.add(path.resolve(root))
  }
  for (const aux of createAuxArtifacts({ home, platform, env: process.env })) {
    roots.add(path.resolve(aux.path))
  }
  return [...roots]
}

async function validateRestoreMapping(item, mapping, context) {
  const candidates = typeof item.root === 'string' && item.root
    ? [item.root]
    : context.sourceRoots
  let lastError = null
  for (const root of candidates) {
    try {
      await assertRealContained(root, mapping.from, context.platform, '原路径')
      lastError = null
      break
    } catch (err) {
      lastError = err
    }
  }
  if (lastError) throw lastError
  await assertRealContained(context.quarantineRoot, mapping.to, context.platform, '隔离副本')
}

/** 恢复一个隔离条目。单项失败（原路径已被占用、隔离副本被外部删掉）不抛出，
 *  而是作为失败结果返回：一个坏条目不该让同批次其余会话、以及这次清理的库内
 *  部分都恢复不了——此前循环在第一个失败处中断，后面的条目根本没被处理。 */
async function restoreItem(batch, item, platform, context) {
  if (item.restoredAt) return { skipped: true, item }
  if (!item.paths.some((mapping) => mapping.to)) {
    return { failed: true, item, error: `批次 ${batch.batchId} 是 ${batch.mode} 模式，没有可恢复的隔离副本` }
  }
  const restored = []
  try {
    // 先校验整条目的全部 from/to，避免搬到一半才发现后续路径非法。
    for (const mapping of item.paths) {
      if (!mapping.to) continue
      await validateRestoreMapping(item, mapping, context)
    }
    // 占用 / 缺失检查同样在搬之前做完整条目：多文件会话（Codex 分页链等）若搬到
    // 一半才发现后面的原路径已被占用，前面搬回去的又得再搬回来——结果一样，但
    // 白白多搬两遍，中途失败还会让两边都出现半截副本。
    for (const mapping of item.paths) {
      if (!mapping.to) continue
      const exists = await lstatOrNull(mapping.from)
      if (exists) throw new Error(`原路径已存在，拒绝覆盖: ${mapping.from}`)
      const quarantined = await lstatOrNull(mapping.to)
      if (!quarantined) throw new Error(`隔离区文件缺失: ${mapping.to}`)
      if (quarantined.isSymbolicLink()) throw new Error(`隔离副本是符号链接，拒绝恢复: ${mapping.to}`)
    }
    for (const mapping of item.paths) {
      if (!mapping.to) continue
      await fsp.mkdir(path.dirname(mapping.from), { recursive: true })
      await movePathNoReplace(mapping.to, mapping.from)
      restored.push({ from: mapping.to, to: mapping.from })
    }
  } catch (err) {
    for (const step of restored.reverse()) {
      try {
        await movePathNoReplace(step.to, step.from)
      } catch {
        // Leave the manifest intact for manual recovery.
      }
    }
    return { failed: true, item, error: err && err.message ? err.message : String(err) }
  }
  item.restoredAt = new Date().toISOString()
  return { restored: true, item }
}

export async function restoreArtifacts({
  home,
  platform = process.platform,
  itemId = null,
  itemIds = null,
  batchId = null,
  last = false,
  all = false,
  onProgress = null,
} = {}) {
  const batches = await listBatches({ home, platform })
  if (batches.length === 0) throw new Error('没有可恢复的隔离批次')
  const prefs = await loadPrefs(home)
  const restoreContext = {
    platform,
    quarantineRoot: quarantineDirPath(home, prefs),
    sourceRoots: await restoreSourceRoots(home, platform),
  }

  let targets = []
  if (itemIds && itemIds.length > 0) {
    // Multi-item restore (quarantine window's 恢复选中项), optionally scoped
    // to one batch by the GUI.
    const wanted = new Set(itemIds.map(String))
    for (const batch of batches) {
      if (batchId && batch.batchId !== batchId) continue
      for (const item of batch.items) {
        if (wanted.has(item.id)) targets.push({ batch, item })
      }
    }
    if (targets.length === 0) throw new Error(`找不到隔离项: ${[...wanted].join(', ')}`)
  } else if (itemId) {
    for (const batch of batches) {
      const item = batch.items.find((x) => x.id === itemId)
      if (item) targets.push({ batch, item })
    }
    if (targets.length === 0) throw new Error(`找不到隔离项: ${itemId}`)
    // 已恢复（restoredAt）的条目不再是可恢复目标：同 id 命中多条时先剔除，
    // 只剩一条 live 副本就直接恢复，不强迫用户改用 --batch。
    if (targets.length > 1) {
      const live = targets.filter((t) => !t.item.restoredAt)
      if (live.length === 1) targets = live
    }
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
  let done = 0
  for (const { batch, item } of targets) {
    onProgress?.(done, targets.length)
    const result = await restoreItem(batch, item, platform, restoreContext)
    done++
    // 带上所属批次 id：调用方按批次汇总日志，而不是依赖调用参数（按条/多批恢复
    // 时调用参数里没有批次）。
    results.push({ ...result, batchId: batch.batchId })
    await writeJsonAtomic(batch.manifestPath, batch)
  }
  // 失败项（failed: true + error）原样交给调用方：commandRestore 负责在"一项都
  // 没恢复成"时整体报错，部分成功时把失败原因逐条说明。
  return results
}

/** 条目在隔离区里是否还留着副本：已恢复的条目早已搬回原位，副本被外部删掉的
 *  "幽灵条目"也没有。释放字节数只统计它们——否则对不存在的副本也报"已释放"。 */
async function hasQuarantinedCopy(item) {
  for (const mapping of item.paths || []) {
    if (mapping.to && await lstatOrNull(mapping.to)) return true
  }
  return false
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
  itemIds = null,
  dryRun = true,
} = {}) {
  const api = apiFor(platform)
  const batches = await listBatches({ home, platform })
  const prefs = await loadPrefs(home)
  const root = prefs.quarantineDir
    ? path.resolve(prefs.quarantineDir)
    : api.join(quarantineRoot(home, platform), 'quarantine')

  // Item-level purge (隔离区窗口's 删除选中项): delete the quarantined copies,
  // drop the manifest entries, and remove a batch dir once it empties out.
  if (itemIds && itemIds.length > 0) {
    const wanted = new Set(itemIds.map(String))
    let bytes = 0
    let removedItems = 0
    const touched = []
    for (const batch of batches) {
      if (batchId && batch.batchId !== batchId) continue
      const doomed = batch.items.filter((item) => wanted.has(item.id))
      if (doomed.length === 0) continue
      // 先按删除前的实际副本统计释放字节；旧实现先删文件再统计，bytes 恒为 0。
      for (const item of doomed) {
        if (!item.restoredAt && await hasQuarantinedCopy(item)) bytes += item.sizeBytes || 0
      }
      if (!dryRun) {
        // 路径校验必须全部通过后才开始删除，避免删掉前一个副本后才发现后一个越界。
        for (const item of doomed) {
          for (const mapping of item.paths) {
            if (!mapping.to) continue
            await assertRealContained(root, mapping.to, platform, '隔离副本')
          }
        }
        for (const item of doomed) {
          for (const mapping of item.paths) {
            if (!mapping.to) continue
            // 删除失败必须中止：否则 manifest 条目被移除、隔离副本却留在磁盘上
            // 成为孤儿，用户还会被告知"已删除"。
            // force 只吞 ENOENT：副本已不在（已恢复条目早已搬回原位，或被人在
            // 访达里手动删掉）是预期状态，条目必须能从清单里移除——否则这种
            // "幽灵条目"永远删不掉。其他错误照常抛出。
            try {
              await fsp.rm(mapping.to, { recursive: true, force: true })
            } catch (err) {
              throw new Error(`隔离副本删除失败（已中止，条目保留）: ${mapping.to} — ${err.message}`)
            }
          }
        }
        batch.items = batch.items.filter((item) => !wanted.has(item.id))
        const dir = api.dirname(batch.manifestPath)
        await assertRealContained(root, dir, platform, '批次目录')
        if (batch.items.length === 0) {
          await fsp.rm(dir, { recursive: true, force: false })
        } else {
          await writeJsonAtomic(batch.manifestPath, batch)
        }
      }
      removedItems += doomed.length
      if (!touched.includes(batch.batchId)) touched.push(batch.batchId)
    }
    // 预览（dryRun）也如实报告条目数与字节，与批次级预览口径一致；
    // removed 恒为 0 表示"尚未真正删除"。
    return { batches: touched, bytes, removed: 0, removedItems, dryRun }
  }

  const now = Date.now()
  const selected = batches.filter((batch) => {
    if (batchId) return batch.batchId === batchId
    if (all) return true
    const created = Date.parse(batch.createdAt || '')
    if (!Number.isFinite(created)) return false
    return (now - created) / 86_400_000 >= olderThanDays
  })

  if (selected.length === 0) {
    return { batches: [], bytes: 0, removed: 0, removedItems: 0 }
  }

  // 已恢复（restoredAt）的条目文件已不在隔离区：不计入删除条数与释放字节，
  // 否则「删除选中批次」的报告会虚增。
  const liveItems = async (batch) => {
    const out = []
    for (const item of batch.items) {
      if (!item.restoredAt && await hasQuarantinedCopy(item)) out.push(item)
    }
    return out
  }
  const liveCounts = new Map()
  let bytes = 0
  for (const batch of selected) {
    const live = await liveItems(batch)
    liveCounts.set(batch.batchId, live.length)
    bytes += live.reduce((n, item) => n + (item.sizeBytes || 0), 0)
    const dir = api.dirname(batch.manifestPath)
    await assertRealContained(root, dir, platform, '批次目录')
  }

  if (!dryRun) {
    for (const batch of selected) {
      const dir = api.dirname(batch.manifestPath)
      await fsp.rm(dir, { recursive: true, force: false })
    }
  }
  return {
    dryRun,
    batches: selected,
    bytes,
    removed: dryRun ? 0 : selected.length,
    // 批次级清理也报告条目数（隔离区窗口「删除选中批次」的消息与日志用）；
    // 只统计 live（未恢复、副本还在）条目，与实际释放的字节口径一致。
    removedItems: selected.reduce((n, batch) => n + (liveCounts.get(batch.batchId) ?? 0), 0),
  }
}
