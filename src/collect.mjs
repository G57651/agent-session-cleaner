// Filesystem collectors. They only *describe* cleanable artifacts; measuring and
// safety checks happen later in scan.mjs / safety.mjs.

import { promises as fsp } from 'node:fs'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { SKIP_DIRS, lstatOrNull, readdirOrNull } from './util.mjs'

const MAX_DEPTH = 12

/**
 * Read the first `maxBytes` of a file as text, or null when missing/unreadable.
 * Used by per-source head validators so we never treat a random .jsonl/.json as
 * a session purely because of its file name.
 */
export async function readHeadText(file, maxBytes = 64 * 1024) {
  const st = await lstatOrNull(file)
  if (!st || !st.isFile() || st.size <= 0) return null
  try {
    const handle = await fsp.open(file, 'r')
    try {
      const length = Math.min(maxBytes, Number(st.size))
      const buf = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buf, 0, length, 0)
      return buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/** Parse a bounded head as JSONL (malformed/truncated lines are skipped). */
export async function readHeadJsonl(file, maxBytes = 64 * 1024) {
  const text = await readHeadText(file, maxBytes)
  if (text === null) return []
  const records = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { records.push(JSON.parse(trimmed)) } catch { /* truncated/malformed line */ }
  }
  return records
}

/**
 * Read the first `maxBytes` of a zstd-compressed file as text (decompressing
 * just enough of the first frame — never the whole file), or null when
 * missing / unreadable / zstd unavailable on this Node build.
 *
 * Codex 0.167+ archives finished sessions as `rollout-*.jsonl.zst` (upstream
 * 0.26.6). Requires Node ≥ 22.15 / ≥ 24 for the built-in zstd codec; on older
 * builds callers should still claim the file (the name pattern is specific
 * enough) instead of silently skipping archived sessions.
 */
export async function readHeadZst(file, maxBytes = 64 * 1024) {
  if (typeof zlib.createZstdDecompress !== 'function') return null
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let done = false
    let src = null
    let dec = null
    const finish = (value) => {
      if (done) return
      done = true
      try { if (src) src.destroy() } catch { /* ignored */ }
      try { if (dec) dec.destroy() } catch { /* ignored */ }
      resolve(value)
    }
    try {
      src = fs.createReadStream(file)
      dec = zlib.createZstdDecompress()
    } catch {
      return finish(null)
    }
    dec.on('data', (chunk) => {
      chunks.push(chunk)
      size += chunk.length
      if (size >= maxBytes) finish(Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8'))
    })
    dec.on('error', () => finish(null))
    dec.on('end', () => finish(Buffer.concat(chunks).toString('utf8')))
    src.on('error', () => finish(null))
    src.pipe(dec)
  })
}

/** Parse the last `maxBytes` of a file as JSONL (first partial line is dropped). */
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
        try { records.push(JSON.parse(trimmed)) } catch { /* truncated/malformed line */ }
      }
      return records
    } finally {
      await handle.close()
    }
  } catch {
    return []
  }
}

/** Read and parse a small JSON file, or null when missing/unreadable/too large. */
export async function readJsonHead(file, maxBytes = 1024 * 1024) {
  const text = await readHeadText(file, maxBytes)
  if (text === null) return null
  try { return JSON.parse(text) } catch { return null }
}

function baseNameOf(p) {
  return path.basename(p)
}

/**
 * Recursively collect files under a directory.
 *
 * opts:
 *   match(fullPath, name) -> boolean
 *   roleOf(fullPath, name) -> 'main' | 'subagent' | ...
 *   bundle(fullPath, name) -> string[] companions (existing files only)
 *   validate(fullPath, name) -> Promise<boolean>  content check: a file that
 *                   fails it is NOT a session (upstream-style head validation)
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
          sessionId: baseNameOf(full).replace(/\.(jsonl|json|zstd)$/i, ''),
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
          if (extra && (await lstatOrNull(extra))) paths.push(extra)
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

/** Convert file artifacts returned by collectFiles into DB artifacts (adds sidecars). */
export async function asDbArtifacts(fileArtifacts) {
  const out = []
  for (const file of fileArtifacts) {
    const db = await collectDb(file.primary)
    if (db.length) out.push(...db)
  }
  return out
}
