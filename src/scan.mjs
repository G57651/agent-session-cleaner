// Discovery + measurement. Nothing here deletes or moves anything.

import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createSources, createAuxArtifacts } from './registry.mjs'
import { collectAuxPath } from './collect.mjs'
import { SKIP_DIRS, lstatOrNull, mapLimit, readdirOrNull, stableId } from './util.mjs'

const KIND_LABELS = {
  session: 'sessions',
  subagent: 'subagents',
  db: 'databases',
  aux: 'logs/caches',
}

// 扫描是 I/O 密集的：逐个 stat/测量目录时，机械盘和杀毒过滤驱动会把
// 一次扫描拖到几十秒。8 路并发在 SSD 上收益明显，也不会压垮旧硬盘。
const SCAN_CONCURRENCY = 8

async function measureDir(dir, { includeSkipped = false } = {}) {
  let size = 0
  let mtime = 0
  let files = 0
  let recentLock = false
  const lockWindow = Date.now() - 60 * 60 * 1000
  const rootStat = await lstatOrNull(dir)
  if (rootStat) mtime = Math.max(mtime, rootStat.mtimeMs)
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    const entries = await readdirOrNull(current)
    if (!entries) continue
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        // 会话快照/仓库目录里 .git 才是主体，不能被通用忽略表跳过
        if (!includeSkipped && SKIP_DIRS.has(entry.name)) continue
        const st = await lstatOrNull(full)
        if (st) mtime = Math.max(mtime, st.mtimeMs)
        stack.push(full)
      } else if (entry.isFile()) {
        const st = await lstatOrNull(full)
        if (!st) continue
        size += st.size
        files++
        mtime = Math.max(mtime, st.mtimeMs)
        if (entry.name.endsWith('.lock') && st.mtimeMs > lockWindow) recentLock = true
      }
    }
  }
  return { size, mtime, files, recentLock }
}

async function measureArtifact(artifact) {
  const paths = [...new Set((artifact.paths || []).map((p) => path.resolve(p)))]
  if (paths.length === 0) return null
  let size = 0
  let mtime = 0
  let fileCount = 0
  let symlinks = 0
  let missing = 0
  let primaryMissing = false
  let recentLock = false
  const existingPaths = []
  // 目录 path 会覆盖其内部文件的测量：bundle 伴随文件若在目录内，跳过避免双计
  const dirPaths = []
  for (const p of paths) {
    try { if (fs.statSync(p).isDirectory()) dirPaths.push(p) } catch { }
  }
  const coveredByDir = (p) => {
    const pn = p.toLowerCase()
    return dirPaths.some((d) => {
      const dn = d.toLowerCase()
      return pn.startsWith(dn.endsWith('\\') ? dn : dn + '\\')
    })
  }

  for (const target of paths) {
    const st = await lstatOrNull(target)
    if (!st) {
      missing++
      if (target === path.resolve(artifact.primary)) primaryMissing = true
      continue
    }
    existingPaths.push(target)
    if (st.isSymbolicLink()) {
      symlinks++
      continue
    }
    if (coveredByDir(target)) continue // 已被目录 path 计入，跳过防双计
    if (st.isDirectory()) {
      // 快照/仓库类工件要把 .git 等通常忽略的目录也算进去，否则体积显示为 0
      const measured = await measureDir(target, { includeSkipped: artifact.role === 'snapshot' || artifact.role === 'inbox' })
      size += measured.size
      fileCount += measured.files
      mtime = Math.max(mtime, measured.mtime)
      recentLock ||= measured.recentLock
    } else if (st.isFile()) {
      size += st.size
      fileCount++
      mtime = Math.max(mtime, st.mtimeMs)
    }
  }

  if (primaryMissing) return null
  const ageDays = mtime > 0 ? (Date.now() - mtime) / 86_400_000 : Number.POSITIVE_INFINITY
  const kind = artifact.kind === 'session' && artifact.role === 'subagent' ? 'subagent' : artifact.kind
  // solo-lite 会话多条记录共用同一个 state.vscdb 作 primary：id 必须带 sessionId
  //（与 inventory 的算法完全一致，含空 sessionId 时也追加 #，否则 clean 的 freshById 匹配不到）；
  // sizeBytes 置 0，否则 N 条元数据会把整个库的体积重复计入 TRAE 宝 父项与 summary。
  const isSoloLite = artifact.role === 'solo-lite-session'
  const idKey = isSoloLite
    ? String(artifact.primary) + '#' + (artifact.sessionId || '')
    : String(artifact.primary)
  return {
    ...artifact,
    kind,
    id: stableId(artifact.source || '', idKey),
    paths: existingPaths,
    sizeBytes: isSoloLite ? 0 : size,
    fileCount: isSoloLite ? 0 : fileCount,
    mtimeMs: mtime,
    ageDays,
    unsafe: symlinks > 0 || Boolean(artifact.unsafe),
    recentLock,
    missingPaths: missing,
  }
}

function dedupeArtifacts(artifacts) {
  const byKey = new Map()
  for (const artifact of artifacts) {
    // solo-lite 会话元数据等多条记录共用同一个库文件作 primary，key 需带上 sessionId，
    // 否则会被误判为重复而合并成一条。
    const perSession = artifact.role === 'solo-lite-session' && artifact.sessionId
    const key = perSession
      ? `${artifact.source}|${path.resolve(artifact.primary)}#${artifact.sessionId}`
      : `${artifact.source}|${path.resolve(artifact.primary)}`
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, artifact)
      continue
    }
    const addedPaths = artifact.paths.filter((p) => !existing.paths.includes(p))
    if (addedPaths.length === 0) continue // 完全相同的重复工件（多 root 探测同一库）：丢弃，不累加体积
    for (const p of addedPaths) existing.paths.push(p)
    // 部分重叠（bundle 伴随文件）才累加体积；完全相同已在上面丢弃
    existing.sizeBytes += artifact.sizeBytes
    existing.fileCount += artifact.fileCount
    existing.mtimeMs = Math.max(existing.mtimeMs, artifact.mtimeMs)
    existing.ageDays = Math.min(existing.ageDays, artifact.ageDays)
  }
  return [...byKey.values()]
}

export function allowedKinds({ includeSubagents = false, includeAux = false, includeJunk = false } = {}) {
  const kinds = new Set(['session'])
  if (includeSubagents) kinds.add('subagent')
  if (includeAux) kinds.add('aux')
  if (includeJunk) kinds.add('junk')
  return kinds
}

export function selectCandidates(artifacts, opts = {}) {
  const {
    olderThanDays = 90,
    minSize = 0,
    all = false,
    toolFilter = null,
    force = false,
    includeIndexed = false,
  } = opts
  const kinds = allowedKinds(opts)
  const tools = toolFilter ? new Set(toolFilter) : null
  return artifacts
    .filter((a) => {
      if (a.kind === 'db') return false
      if (!kinds.has(a.kind)) return false
      if (a.unsafe) return false
      // 活跃会话永远不进入候选（force 只控制是否在界面显示，不控制可否清理）
      if (a.recentLock) return false
      if (a.indexed && !includeIndexed) return false
      if (tools && !tools.has(a.source)) return false
      if (!all) {
        if (a.ageDays < olderThanDays) return false
        if (a.sizeBytes < minSize) return false
      }
      return true
    })
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.ageDays - b.ageDays)
}

function summarize(artifacts) {
  const byKind = {}
  const bySource = new Map()
  let totalBytes = 0
  for (const artifact of artifacts) {
    totalBytes += artifact.sizeBytes
    const kind = artifact.kind in KIND_LABELS ? artifact.kind : 'other'
    byKind[kind] ??= { count: 0, bytes: 0 }
    byKind[kind].count++
    byKind[kind].bytes += artifact.sizeBytes
    const entry = bySource.get(artifact.source) || {
      source: artifact.source,
      label: artifact.sourceLabel || artifact.source,
      count: 0,
      bytes: 0,
    }
    entry.count++
    entry.bytes += artifact.sizeBytes
    bySource.set(artifact.source, entry)
  }
  return {
    totalArtifacts: artifacts.length,
    totalBytes,
    byKind,
    bySource: [...bySource.values()].sort((a, b) => b.bytes - a.bytes),
  }
}

/**
 * Scan all known roots.
 *
 * The returned object contains every artifact (including report-only databases)
 * plus the currently selected clean candidates.
 */
export async function scan({
  home = os.homedir(),
  platform = process.platform,
  env = process.env,
  toolFilter = null,
  olderThanDays = 90,
  minSize = 0,
  includeSubagents = false,
  includeAux = false,
  includeJunk = false,
  all = false,
  force = false,
  includeIndexed = false,
} = {}) {
  const sources = createSources({ home, platform, env })
  const toolSet = toolFilter ? new Set(toolFilter) : null
  const artifacts = []
  const roots = []
  const errors = []

  for (const source of sources) {
    if (toolSet && !toolSet.has(source.id)) continue
    for (const root of source.roots) {
      const st = await lstatOrNull(root)
      roots.push({
        source: source.id,
        label: source.label,
        root,
        exists: Boolean(st),
        type: st ? (st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other') : null,
      })
      if (!st) continue
      let raw = []
      try {
        raw = await source.collect(root)
      } catch (err) {
        errors.push({ source: source.id, root, error: err && err.message ? err.message : String(err) })
        continue
      }
      const measured = await mapLimit(raw, SCAN_CONCURRENCY, async (artifact) => {
        artifact.source = source.id
        artifact.sourceLabel = source.label
        artifact.sourceNotes = source.notes || ''
        return await measureArtifact(artifact)
      })
      for (const item of measured) if (item) artifacts.push(item)
    }
  }

  if (includeAux && (!toolSet || toolSet.has('aux'))) {
    for (const candidate of createAuxArtifacts({ home, platform, env })) {
      const raw = await collectAuxPath(candidate.path, { label: candidate.label })
      const measured = await mapLimit(raw, SCAN_CONCURRENCY, async (artifact) => {
        artifact.source = 'aux'
        artifact.sourceLabel = candidate.label
        artifact.sourceNotes = '日志 / 缓存（--include-aux 才会列出）'
        // 归属 Agent：inventory 分组时归并到该 Agent 的标签页下
        artifact.auxAgent = candidate.agent || null
        return await measureArtifact(artifact)
      })
      for (const item of measured) if (item) artifacts.push(item)
    }
  }

  const deduped = dedupeArtifacts(artifacts)
  const candidates = selectCandidates(deduped, {
    olderThanDays,
    minSize,
    all,
    toolFilter,
    includeSubagents,
    includeAux,
    includeJunk,
    force,
    includeIndexed,
  })

  return {
    generatedAt: new Date().toISOString(),
    platform,
    home,
    options: {
      toolFilter,
      olderThanDays,
      minSize,
      includeSubagents,
      includeAux,
      includeJunk,
      all,
      force,
      includeIndexed,
    },
    sources: sources
      .filter((source) => !toolSet || toolSet.has(source.id))
      .map((source) => ({
        id: source.id,
        label: source.label,
        notes: source.notes || '',
        roots: source.roots,
      })),
    roots,
    missingRoots: roots.filter((r) => !r.exists),
    artifacts: deduped,
    candidates,
    summary: summarize(deduped),
    errors,
  }
}

export { KIND_LABELS }
