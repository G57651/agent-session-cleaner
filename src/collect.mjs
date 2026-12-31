// Filesystem collectors. They only *describe* cleanable artifacts; measuring and
// safety checks happen later in scan.mjs / safety.mjs.

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { Decompress } from 'fzstd'
import { SKIP_DIRS, isInside, lstatOrNull, readdirOrNull } from './util.mjs'

const MAX_DEPTH = 12

function baseNameOf(p) {
  return path.basename(p)
}

/** 会话文件名主干：剥离全部已知的转录后缀（`a.jsonl.zst` → `a`，
 *  只剥一层会留下 `a.jsonl`，让压缩归档的会话 id 与索引键永远对不上）。 */
export function sessionStemOf(p) {
  return path.basename(String(p)).replace(/(?:\.(jsonl|json|zstd|zst))+$/i, '')
}

/** Codex 的 thread id：取文件名里的**第一个** UUID（上游 codexThreadIdFromName
 *  同口径）。单页 rollout 是 rollout-<时间>-<uuid>；分页 rollout（0.154+）的后续页
 *  是 rollout-<时间>-<threadId>_<pageId>——取末尾的 UUID 拿到的是 pageId，只有
 *  首个 UUID 才是各页共享的 thread id。session_index.jsonl 以它为键；正文头部读
 *  不到 session_meta 时（压缩归档）还能从文件名取。 */
export function codexIdFromName(p) {
  // 只看文件名，两种分隔符都认：目录名里也可能有 UUID，拿整条路径去匹配会认错。
  const fileName = String(p).split(/[\\/]/).pop() || ''
  const match = sessionStemOf(fileName).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
  return match ? match[0].toLowerCase() : null
}

// ── Bounded head/tail readers used by per-source `validate` checks ──────────

export async function readHeadText(file, maxBytes = 64 * 1024) {
  const st = await lstatOrNull(file)
  if (!st || !st.isFile() || st.size <= 0) return null
  try {
    const handle = await fsp.open(file, 'r')
    try {
      const length = Math.min(maxBytes, Number(st.size))
      const buf = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buf, 0, length, 0)
      // 剥离 UTF-8 BOM：部分编辑器会写出带 BOM 的文件，否则首行 JSON 永远解析失败。
      return buf.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '')
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

export async function readHeadJsonl(file, maxBytes = 64 * 1024) {
  const text = await readHeadText(file, maxBytes)
  if (text === null) return []
  const records = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { records.push(JSON.parse(trimmed)) } catch { /* truncated/malformed head line */ }
  }
  return records
}

export async function readTailJsonl(file, maxBytes = 64 * 1024) {
  const st = await lstatOrNull(file)
  if (!st || !st.isFile() || st.size <= 0) return []
  try {
    const handle = await fsp.open(file, 'r')
    try {
      const length = Math.min(maxBytes, Number(st.size))
      const buf = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buf, 0, length, st.size - length)
      let text = buf.subarray(0, bytesRead).toString('utf8')
      if (st.size > length) {
        const newline = text.indexOf('\n')
        if (newline >= 0) text = text.slice(newline + 1)
      }
      const records = []
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try { records.push(JSON.parse(trimmed)) } catch { /* truncated/malformed tail line */ }
      }
      return records
    } finally {
      await handle.close()
    }
  } catch {
    return []
  }
}

/** 头/尾两个定长窗口的汇：只保留解压输出的前 headBytes 与最后 tailBytes 字节
 *  （尾部是环形缓冲）。流式解压时内存占用恒定，与归档解压后的体积无关。 */
function createHeadTailSink(headBytes, tailBytes) {
  const head = Buffer.alloc(headBytes)
  const tail = Buffer.alloc(tailBytes)
  let headLen = 0
  let tailLen = 0
  let total = 0
  return {
    push(chunk) {
      total += chunk.length
      if (headLen < headBytes) {
        const n = Math.min(chunk.length, headBytes - headLen)
        head.set(chunk.subarray(0, n), headLen)
        headLen += n
      }
      if (chunk.length >= tailBytes) {
        tail.set(chunk.subarray(chunk.length - tailBytes))
        tailLen = tailBytes
        return
      }
      const n = Math.min(chunk.length, tailBytes - tailLen)
      tail.set(chunk.subarray(0, n), tailLen)
      tailLen += n
      if (n < chunk.length) {
        // 环形缓冲已满：整体前移，把余下部分接到末尾。
        const rest = chunk.length - n
        tail.copyWithin(0, rest)
        tail.set(chunk.subarray(n), tailBytes - rest)
      }
    },
    // 解压输出不超过 head 窗口时 head 即全文；否则取 head 全窗 + 尾部环里
    // 最后 (total - headBytes) 字节（环内 [0, tailLen) 恒为输出的最后一段）。
    // 解压体积在 320KB～head+tail 之间时环形缓冲尚未填满，tailLen < total - headBytes：
    // 起点必须钳到 0，否则 subarray 的负起点会从末尾倒数、丢掉尾部标题；
    // 同时尾部环按解压流顺序写满时 [0, tailLen) 已是最后 tailLen 字节，
    // 只需从 tailLen 起回溯 (total - headBytes) 字节即可覆盖中间断点。
    slices() {
      if (total <= headBytes) return [head.subarray(0, total)]
      const start = Math.max(0, tailLen - (total - headBytes))
      return [head, tail.subarray(start, tailLen)]
    },
  }
}

function parseJsonlText(text) {
  const records = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { records.push(JSON.parse(trimmed)) } catch { /* 截断行跳过 */ }
  }
  return records
}

/** 解压 .zstd/.zst 并按头/尾窗口解析 JSONL 记录（DSH session[.vN].jsonl.zstd、
 *  Codex rollout*.jsonl.zst；上游同口径：头部给会话头/首问，尾部给最新
 *  session/title 标题）。流式解压：此前整包解压后再切片，几十 MB 的压缩日志
 *  会瞬间展开成数百 MB 字符串（内存峰值与解压体积成正比）。 */
export async function readZstdJsonlHeadTail(file, headBytes = 256 * 1024, tailBytes = 64 * 1024) {
  const st = await lstatOrNull(file)
  if (!st || !st.isFile() || st.size <= 0 || st.size > 256 * 1024 * 1024) return []
  try {
    const sink = createHeadTailSink(headBytes, tailBytes)
    const handle = await fsp.open(file, 'r')
    try {
      // ondata 交出的块是解压器内部窗口的临时视图，必须当场拷走。
      const decompressor = new Decompress((chunk) => { sink.push(chunk) })
      const CHUNK = 256 * 1024
      let offset = 0
      while (offset < st.size) {
        // 每次读取都用新缓冲：push 会把"数据不足一帧"的块留到下次拼接，
        // 复用同一块缓冲会改写被保留的那一段。
        const buffer = Buffer.allocUnsafe(CHUNK)
        const { bytesRead } = await handle.read(buffer, 0, CHUNK, offset)
        if (bytesRead <= 0) break
        offset += bytesRead
        decompressor.push(bytesRead === CHUNK ? buffer : buffer.subarray(0, bytesRead))
      }
      decompressor.push(new Uint8Array(0), true)
    } finally {
      await handle.close()
    }
    return sink.slices().flatMap((slice) => parseJsonlText(slice.toString('utf8')))
  } catch { return [] }
}

/** 只解压归档的头部：解压输出攒够 maxBytes 就停，不再读剩余的压缩数据。采集
 *  阶段要给每个压缩 rollout 验一次头，走整包流式解压会让扫描耗时随归档总体积
 *  增长。损坏 / 截断的归档返回损坏点之前已解出的记录（解不出任何记录 → []）。 */
export async function readZstdJsonlHead(file, maxBytes = 256 * 1024) {
  const st = await lstatOrNull(file)
  if (!st || !st.isFile() || st.size <= 0) return []
  const parts = []
  let total = 0
  // 攒够窗口立刻中止解压：只在外层按压缩块检查的话，一个高度可压缩的块（压缩后
  // 几百字节、展开上百 KB）会把整块都解完——结果不变，耗时却不受 maxBytes 约束。
  // 从 ondata 里抛哨兵沿 fzstd 的调用栈直接跳出来（它不捕回调异常；解压器随即丢弃）。
  const STOP = new Error('zstd head window reached')
  try {
    const handle = await fsp.open(file, 'r')
    const decompressor = new Decompress((chunk) => {
      // ondata 交出的是解压器内部窗口的临时视图，同样必须当场拷走。
      const take = Math.min(chunk.length, maxBytes - total)
      if (take > 0) {
        parts.push(Buffer.from(chunk.subarray(0, take)))
        total += take
      }
      if (total >= maxBytes) throw STOP
    })
    const CHUNK = 256 * 1024
    let offset = 0
    try {
      try {
        while (offset < st.size && total < maxBytes) {
          const buffer = Buffer.allocUnsafe(CHUNK)
          const { bytesRead } = await handle.read(buffer, 0, CHUNK, offset)
          if (bytesRead <= 0) break
          offset += bytesRead
          decompressor.push(bytesRead === CHUNK ? buffer : buffer.subarray(0, bytesRead))
        }
        // 整个归档都喂进去了才收尾；头部已够用就中途丢下解压器（不占资源）。
        if (total < maxBytes) decompressor.push(new Uint8Array(0), true)
      } catch (err) {
        if (err !== STOP) throw err
      }
    } finally {
      await handle.close()
    }
  } catch { /* 损坏 / 截断：保留损坏点之前已解出的部分 */ }
  return parseJsonlText(Buffer.concat(parts).toString('utf8'))
}

/**
 * 读取并解析一个完整 JSON；默认上限 32MB（会话元数据 JSON 通常远小于此）。
 * 超限时返回 null 而不是截断解析——截断的 JSON 必然 parse 失败，会让合法
 * 会话被静默漏认领（continue/gemini 曾有此 bug）。调用方对 null 可自行按
 * 路径特征兜底认领。
 */
export async function readJsonFull(file, maxBytes = 32 * 1024 * 1024) {
  const st = await lstatOrNull(file)
  if (!st || !st.isFile() || st.size > maxBytes) return null
  try { return JSON.parse(await fsp.readFile(file, 'utf8').then((t) => t.replace(/^\uFEFF/, ''))) } catch { return null }
}

export async function readJsonHead(file, maxBytes = 1024 * 1024) {
  const text = await readHeadText(file, maxBytes)
  if (text === null) return null
  try { return JSON.parse(text) } catch { return null }
}

/**
 * Recursively collect files under a directory.
 *
 * opts:
 *   match(fullPath, name) -> boolean
 *   roleOf(fullPath, name) -> 'main' | 'subagent' | ...
 *   bundle(fullPath, name) -> string[] companions (existing files only)
 *   validate(fullPath, name) -> Promise<boolean>; false = not a session
 *   kind, archived, excludeDirs, maxDepth
 */
export async function collectFiles(root, opts = {}) {
  const {
    match = () => true,
    roleOf = () => 'main',
    bundle = null,
    validate = null,
    kind = 'session',
    archived = false,
    indexed = false,
    excludeDirs = SKIP_DIRS,
    maxDepth = MAX_DEPTH,
  } = opts

  const out = []
  async function visit(dir, depth) {
    if (depth > maxDepth) return
    const entries = await readdirOrNull(dir)
    if (!entries) return
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (excludeDirs.has(entry.name)) continue
        await visit(full, depth + 1)
      } else if (entry.isFile() && match(full, entry.name)) {
        if (validate && !(await validate(full, entry.name))) continue
        const paths = [full]
        if (bundle) {
          for (const extra of (await bundle(full, entry.name)) || []) {
            if (extra && !paths.includes(extra) && (await lstatOrNull(extra))) paths.push(extra)
          }
        }
        out.push({
          kind,
          role: roleOf(full, entry.name),
          paths,
          primary: full,
          root,
          isDir: false,
          archived,
          indexed,
          sessionId: sessionStemOf(full),
        })
      }
    }
  }
  await visit(root, 0)
  return out
}

/**
 * Recursively collect directories that satisfy marker(dir, names, entries).
 * Once a directory matches it becomes one artifact and is not descended into.
 */
export async function collectDirs(root, opts = {}) {
  const {
    marker = async () => false,
    bundle = null,
    kind = 'session',
    role = 'main',
    archived = false,
    indexed = false,
    excludeDirs = SKIP_DIRS,
    maxDepth = MAX_DEPTH,
  } = opts

  const out = []
  async function visit(dir, depth) {
    if (depth > maxDepth) return
    const entries = await readdirOrNull(dir)
    if (!entries) return
    const names = new Set(entries.map((e) => e.name))
    if (await marker(dir, names, entries)) {
      const paths = [dir]
      if (bundle) {
        for (const extra of (await bundle(dir, entries)) || []) {
          // 目录内部的伴生文件随目录一起移动：加入 paths 会让隔离先搬目录、
          // 再搬内部文件时必然 ENOENT（并触发整批回滚）。只接受目录外的伴随路径。
          if (!extra || isInside(dir, extra, process.platform)) continue
          if (await lstatOrNull(extra)) paths.push(extra)
        }
      }
      out.push({
        kind,
        role,
        paths,
        primary: dir,
        root,
        isDir: true,
        archived,
        indexed,
        sessionId: baseNameOf(dir),
      })
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      if (excludeDirs.has(entry.name)) continue
      await visit(path.join(dir, entry.name), depth + 1)
    }
  }
  await visit(root, 0)
  return out
}

/** One SQLite database plus its WAL/SHM sidecars. Report-only by default. */
export async function collectDb(dbPath, opts = {}) {
  const { kind = 'db', sessionId = null } = opts
  const st = await lstatOrNull(dbPath)
  if (!st || !st.isFile()) return []
  const paths = [dbPath]
  for (const suffix of ['-wal', '-shm']) {
    const side = dbPath + suffix
    const sideStat = await lstatOrNull(side)
    if (sideStat && sideStat.isFile()) paths.push(side)
  }
  return [{
    kind,
    role: 'database',
    paths,
    primary: dbPath,
    root: path.dirname(dbPath),
    isDir: false,
    archived: false,
    sessionId: sessionId || baseNameOf(dbPath),
  }]
}

/** A directory that is itself one database (Chromium LevelDB). Report-only. */
export async function collectDirDb(dirPath, opts = {}) {
  const { kind = 'db' } = opts
  const st = await lstatOrNull(dirPath)
  if (!st || !st.isDirectory()) return []
  return [{
    kind,
    role: 'database',
    paths: [dirPath],
    primary: dirPath,
    root: path.dirname(dirPath),
    isDir: true,
    archived: false,
    sessionId: baseNameOf(dirPath),
  }]
}

/** A fixed directory/file as an auxiliary (log/cache) artifact. */
export async function collectAuxPath(target, opts = {}) {
  const { kind = 'aux', label = null } = opts
  const st = await lstatOrNull(target)
  if (!st) return []
  return [{
    kind,
    role: 'aux',
    paths: [target],
    primary: target,
    root: path.dirname(target),
    isDir: st.isDirectory(),
    archived: false,
    sessionId: label || baseNameOf(target),
  }]
}
