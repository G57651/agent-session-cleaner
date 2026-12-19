// Discovery + measurement. Nothing here deletes or moves anything.

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createSources, createAuxArtifacts } from './registry.mjs'
import { collectAuxPath, sessionStemOf } from './collect.mjs'
import { SKIP_DIRS, isInside, lstatOrNull, readdirOrNull, stableId } from './util.mjs'

const KIND_LABELS = {
  session: 'sessions',
  subagent: 'subagents',
  db: 'databases',
  aux: 'logs/caches',
}

// A session written within this window is probably the live session of a
// running agent — hidden unless 包含活跃会话 (--force) is checked.
export const ACTIVE_WINDOW_MS = 10 * 60 * 1000

async function measureDir(dir) {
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
        if (SKIP_DIRS.has(entry.name)) continue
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

export async function measureArtifact(artifact, platform = process.platform) {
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
  // 目录路径先登记：目录内/目录之下的文件路径由目录"覆盖"，不再单独计量
  // （防止 bundle 伴随文件被双计）。
  const dirPaths = []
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
    if (st.isDirectory()) {
      dirPaths.push(target)
    }
  }
  const coveredByDir = (target) => dirPaths.some((d) => isInside(d, target, platform))

  for (const target of paths) {
    const st = await lstatOrNull(target)
    if (!st) continue
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      const measured = await measureDir(target)
      size += measured.size
      fileCount += measured.files
      mtime = Math.max(mtime, measured.mtime)
      recentLock ||= measured.recentLock
    } else if (st.isFile()) {
      if (coveredByDir(target)) continue
      size += st.size
      fileCount++
      mtime = Math.max(mtime, st.mtimeMs)
    }
  }

  // identity：采集器为"同一个会话有多种落盘形态 / 副本"指定的稳定身份（见 registry 的
  // Codex 分页 / Qwen 副本）。id 从它派生而不是从 primary——primary 会随哪一份更新
  // 而变（Codex 把 rollout 压缩成 .zst 之后路径就变了），受保护标记、日志关联都按 id
  // 存，跟着变会让保护失效。字段本身只在这里用，不外传。
  const { identity, transcriptFiles, ...rest } = artifact
  // primary 在采集与计量之间消失：带 identity 的多文件会话（Codex 分页链 / Qwen 副本）
  // 用第一个仍存在的文件顶上——Codex 归档时先写出 .zst 再删明文，正撞上这一瞬的话，
  // 整条会话这一次扫描就从界面上消失了。id 取自 identity，不受影响。其余工件（如库
  // 文件与它的 -wal 侧车）主文件没了就不是原来那个东西，照旧丢弃，等下一次扫描。
  const substitute = primaryMissing && identity && existingPaths.length > 0 ? existingPaths[0] : null
  if (primaryMissing && !substitute) return null
  if (substitute) {
    rest.primary = substitute
    rest.sessionId = sessionStemOf(substitute)
  }
  const ageDays = mtime > 0 ? (Date.now() - mtime) / 86_400_000 : Number.POSITIVE_INFINITY
  const kind = artifact.kind === 'session' && artifact.role === 'subagent' ? 'subagent' : artifact.kind
  const id = stableId(rest.source || '', String(identity || rest.primary))
  // aliasIds：带 identity 的工件，旧版本按"每个文件一个 id"给它的每个文件各发过
  // 一个 id。受保护清单按 id 存——在那之前标记过保护的会话，不能因为 id 口径变了
  // 就悄悄失去保护。匹配与取消保护都认这组旧 id（isProtectedArtifact / protect --off）。
  const aliasIds = identity
    ? [...new Set(paths.map((p) => stableId(rest.source || '', p)))].filter((alias) => alias !== id)
    : []
  // transcriptFiles：采集器声明的记录来源（一个会话多份落盘时每页 / 每份只读一份）。
  // 只保留仍存在的，与 paths 同口径；顶替 primary 时声明已不可靠，退回全量读取。
  const transcripts = substitute ? []
    : (transcriptFiles || []).map((p) => path.resolve(p)).filter((p) => existingPaths.includes(p))
  // Activity signals for file sessions: an explicit recent .lock, or the
  // transcript itself written inside the active window (most CLI agents keep
  // no .lock — the JSONL mtime is the only live signal). Aux dirs and shared
  // DB files are written constantly by design and are never "active".
  // 例外是整库清理来源（Trae state.vscdb / Doubao LevelDB）：库文件刚被写入
  // 说明对应应用正在运行，此刻把整库搬走等于运行中抽走它的状态存储。
  // mtime 已含 -wal 侧车与目录内全部文件，WAL 模式的写入同样能测到。
  const wholeFileLive = kind === 'db' && artifact.dbFileCleanable === true
  const recentlyWritten = mtime > 0 && (Date.now() - mtime) < ACTIVE_WINDOW_MS
  const active = (kind === 'session' || kind === 'subagent' || wholeFileLive)
    && (recentLock || recentlyWritten)
  return {
    ...rest,
    kind,
    id,
    ...(aliasIds.length > 0 ? { aliasIds } : {}),
    ...(transcripts.length > 0 ? { transcriptFiles: transcripts } : {}),
    paths: existingPaths,
    sizeBytes: size,
    fileCount,
    mtimeMs: mtime,
    ageDays,
    unsafe: symlinks > 0 || Boolean(artifact.unsafe),
    recentLock,
    active,
    missingPaths: missing,
  }
}

/** 工件是否在受保护清单里：认当前 id，也认它任一文件在旧口径（每个文件一个 id）
 *  下的 id（aliasIds，见 measureArtifact）。 */
export function isProtectedArtifact(artifact, protectedSet) {
  if (!protectedSet) return false
  if (protectedSet.has(artifact.id)) return true
  return Boolean(artifact.aliasIds && artifact.aliasIds.some((alias) => protectedSet.has(alias)))
}

function dedupeArtifacts(artifacts) {
  const byKey = new Map()
  for (const artifact of artifacts) {
    const key = `${artifact.source}|${path.resolve(artifact.primary)}`
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, artifact)
      continue
    }
    // Same source + same primary path = the same file collected twice (e.g.
    // Cline probes one sessions.db from several roots). Keep the first
    // artifact's measurements — summing would inflate sizes 3-4×.
    for (const p of artifact.paths) {
      if (!existing.paths.includes(p)) existing.paths.push(p)
    }
    existing.sizeBytes = Math.max(existing.sizeBytes, artifact.sizeBytes)
    existing.fileCount = Math.max(existing.fileCount, artifact.fileCount)
    existing.mtimeMs = Math.max(existing.mtimeMs, artifact.mtimeMs)
    existing.ageDays = Math.min(existing.ageDays, artifact.ageDays)
  }
  return [...byKey.values()]
}

export function allowedKinds({ includeSubagents = false, includeAux = false } = {}) {
  const kinds = new Set(['session'])
  if (includeSubagents) kinds.add('subagent')
  if (includeAux) kinds.add('aux')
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
    protectedIds = null,
  } = opts
  const kinds = allowedKinds(opts)
  const tools = toolFilter ? new Set(toolFilter) : null
  const protectedSet = Array.isArray(protectedIds) && protectedIds.length > 0
    ? new Set(protectedIds.map(String)) : null
  return artifacts
    .filter((a) => {
      // 受保护清单：永久不可选（用户在 GUI 右键标记，最高优先级）。
      if (isProtectedArtifact(a, protectedSet)) return false
      if (a.unsafe) return false
      if (a.active && !force) return false
      if (a.indexed && !includeIndexed) return false
      // aux artifacts carry the owning client in agentId, so `--tool zcode`
      // keeps ZCode's log dirs selectable alongside its sessions.
      if (tools && !tools.has(a.agentId || a.source) && !tools.has('aux')) return false
      // Shared DB files are report-only unless the source opts into whole-file
      // cleaning (quarantine + restore; never an in-place rewrite); opted-in
      // rows flow through the same age/size filters as everything else.
      if (a.kind === 'db') {
        if (!a.dbFileCleanable) return false
      } else if (!kinds.has(a.kind)) return false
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
  all = false,
  force = false,
  includeIndexed = false,
  protectedIds = null,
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
      for (const artifact of raw) {
        artifact.source = source.id
        artifact.sourceLabel = source.label
        artifact.sourceNotes = source.notes
        // Sources whose shared DB has no per-session path may still allow the
        // DB FILE itself to be cleaned (quarantined wholesale, restorable).
        artifact.dbFileCleanable = Boolean(source.dbFileCleanable)
        const measured = await measureArtifact(artifact)
        if (measured) artifacts.push(measured)
      }
    }
  }

  if (includeAux) {
    for (const candidate of createAuxArtifacts({ home, platform, env })) {
      // A log dir joins its owning client (agentId), so `--tool zcode` keeps
      // ZCode's logs visible; `--tool aux` still means "every log dir".
      if (toolSet && !toolSet.has('aux') && !toolSet.has(candidate.agentId)) continue
      const raw = await collectAuxPath(candidate.path, { label: candidate.label })
      for (const artifact of raw) {
        // Keep the physical source for scanning/safety, but expose the owning
        // client as `agentId` so the GUI can merge logs into one ZCode/Qoder/DSH
        // category instead of showing aux:<...> pseudo-agents.
        artifact.source = 'aux'
        artifact.sourceLabel = candidate.label
        artifact.agentId = candidate.agentId || 'aux'
        artifact.sourceNotes = '日志 / 缓存（--include-aux 才会列出）'
        const measured = await measureArtifact(artifact)
        if (measured) artifacts.push(measured)
      }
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
    force,
    includeIndexed,
    protectedIds,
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
      all,
      force,
      includeIndexed,
      protectedIds,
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
