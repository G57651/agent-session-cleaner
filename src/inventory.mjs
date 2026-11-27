// Lightweight metadata extraction: enough to show Agent -> project -> session
// in the selection UI, without parsing full conversation bodies.

import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { backupRootDir, formatAgeDays, formatBytes, isAbsoluteLike, lstatOrNull, mapLimit, readdirOrNull, shortPath, stableId } from './util.mjs'
import { readDshWorkspacePaths, createSources } from './registry.mjs'
import { listSqliteSessions } from './dbmeta.mjs'
import { readHeadZst } from './collect.mjs'

const MAX_HEAD = 256 * 1024
const MAX_TAIL = 64 * 1024
const MAX_JSON = 512 * 1024
const MAX_TITLE = 120

// Shared databases whose schema supports per-session deletion (SQL row delete
// or JSON rewrite). Doubao (Chromium LevelDB) stays report-only.
const SUPPORTED_DB_SOURCES = new Set([
  'zcode', 'opencode', 'mimocode', 'kilocode', 'teleagent',
  'goose', 'zed', 'crush', 'hermes', 'trae',
])

function normalizeTitle(value) {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ')
  if (!text) return ''
  return text.length <= MAX_TITLE ? text : text.slice(0, MAX_TITLE - 1) + '…'
}

function contentText(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  if (value && typeof value === 'object' && typeof value.text === 'string') return value.text
  return ''
}

function firstText(value, keys) {
  if (!value || typeof value !== 'object') return ''
  for (const key of keys) {
    const text = normalizeTitle(value[key])
    if (text) return text
  }
  return ''
}

function parseJsonl(text) {
  const records = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { records.push(JSON.parse(trimmed)) } catch { /* truncated head/tail line */ }
  }
  return records
}

function injected(text) {
  const value = String(text || '').trim()
  if (!value) return true
  return /^<system-reminder>|^<environment|^\{\s*"type"\s*:\s*"plugin"|^\[plugin\]/i.test(value)
}

function firstUserTitle(records, extract) {
  for (const record of records) {
    const raw = String(extract(record) || '').trim()
    if (!raw || injected(raw)) continue
    return normalizeTitle(raw.replace(/<\/?user_query>/g, '').replace(/<timestamp>.*?<\/timestamp>/g, ''))
  }
  return ''
}

// 全局索引（~/.claude.json、Codex session_index.jsonl、sessions.json …）会被
// 每个会话各读一遍。几千个会话时这是几十 MB 的重复读盘 + 重复 JSON.parse。
// 按 path+size+mtime 缓存，文件一变就失效，单次扫描内只读一次。
const textCache = new Map()
const MAX_CACHE_ENTRIES = 64

function rememberText(key, value) {
  if (textCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = textCache.keys().next().value
    if (oldest !== undefined) textCache.delete(oldest)
  }
  textCache.set(key, value)
  return value
}

async function readTextBounded(file, maxBytes = MAX_JSON) {
  const stat = await lstatOrNull(file)
  if (!stat || !stat.isFile() || stat.size > maxBytes) return null
  const key = `${file}\0${stat.size}\0${stat.mtimeMs}`
  if (textCache.has(key)) return textCache.get(key)
  try {
    return rememberText(key, await fsp.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function readHeadTail(file) {
  const stat = await lstatOrNull(file)
  if (!stat || !stat.isFile()) return []
  // zstd 压缩会话日志（DSH `session[.vN].jsonl.zstd`、Codex `rollout-*.jsonl.zst`）：
  // 直接按 UTF-8 读只会得到乱码。解压头部（只解到够用即停）后按 JSONL 解析；
  // 解码器不可用/解压失败时返回空，标题退回会话 id（不影响清理本身）。
  if (/\.(zstd|zst)$/i.test(file)) {
    const text = await readHeadZst(file)
    return text === null ? [] : parseJsonl(text)
  }
  const size = stat.size
  try {
    const handle = await fsp.open(file, 'r')
    try {
      if (size <= MAX_HEAD) return parseJsonl(await handle.readFile({ encoding: 'utf8' }))
      const head = Buffer.alloc(MAX_HEAD)
      await handle.read(head, 0, MAX_HEAD, 0)
      const tailLen = Math.min(MAX_TAIL, size)
      const tail = Buffer.alloc(tailLen)
      await handle.read(tail, 0, tailLen, size - tailLen)
      return [...parseJsonl(head.toString('utf8')), ...parseJsonl(tail.toString('utf8'))]
    } finally {
      await handle.close()
    }
  } catch {
    return []
  }
}

async function readJson(file) {
  const text = await readTextBounded(file)
  if (text === null) return null
  try { return JSON.parse(text) } catch { return null }
}

function basename(value) {
  return path.basename(String(value || ''))
}

function projectFromPath(value) {
  if (!value || typeof value !== 'string') return null
  const cleaned = value.replace(/[\\/]+$/, '')
  const name = basename(cleaned)
  return name || cleaned || null
}

function pathFromLayout(primary, source, root) {
  const rel = path.relative(root, primary).replaceAll('\\', '/')
  const parts = rel.split('/').filter(Boolean)
  switch (source) {
    case 'claude':
    case 'qoder':
    case 'workbuddy':
    case 'qwen':
    case 'codebuddy':
    case 'cursor': {
      const projectsIndex = parts.findIndex((p) => p.toLowerCase() === 'projects')
      if (projectsIndex >= 0 && parts[projectsIndex + 1]) return decodeProjectSlug(parts[projectsIndex + 1])
      return null
    }
    case 'dsh':
      // DSH 宿主 projectKey()：非安全字符按 ~XXXX（四位十六进制 UTF-16 code unit）转义，
      // 如 'D--demo-DSH~0020Repo' → 'D--demo-DSH Repo'。路径分隔符已折叠成 '-'，无法无损
      // 还原，这里只还原 ~XXXX（与上游同口径，不臆测目录结构）。
      return parts.length > 1 ? decodeDshProjectKey(parts[0]) : null
    case 'gemini': {
      const historyIndex = parts.findIndex((p) => p.toLowerCase() === 'history')
      return historyIndex >= 0 && parts[historyIndex + 1] ? parts[historyIndex + 1] : null
    }
    case 'reasonix': {
      const projectsIndex = parts.findIndex((p) => p.toLowerCase() === 'projects')
      return projectsIndex >= 0 && parts[projectsIndex + 1] ? decodeProjectSlug(parts[projectsIndex + 1]) : null
    }
    case 'kimi':
      return parts.length > 1 ? decodeProjectSlug(parts[0]) : null
    case 'copilot-vscode': {
      const storageIndex = parts.findIndex((p) => p.toLowerCase() === 'workspacestorage')
      return storageIndex >= 0 && parts[storageIndex + 1] ? `workspace:${parts[storageIndex + 1]}` : null
    }
    case 'trae': {
      const storageIndex = parts.findIndex((p) => p.toLowerCase() === 'workspacestorage')
      return storageIndex >= 0 && parts[storageIndex + 1] ? `workspace:${parts[storageIndex + 1]}` : null
    }
    default:
      return null
  }
}

// DSH 宿主 projectKey() 的 ~XXXX 转义还原（见 pathFromLayout 的 dsh 分支）
function decodeDshProjectKey(encoded) {
  return String(encoded).replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

function decodeProjectSlug(slug) {
  const text = String(slug || '')
  if (!text) return ''
  if (/^[A-Za-z]:/.test(text)) return text
  if (/^--.*--$/.test(text)) {
    const inner = text.replace(/^--/, '').replace(/--$/, '')
    const decoded = inner.replace(/-/g, '/')
    return decoded.startsWith('/') ? decoded : '/' + decoded
  }
  const decoded = text.replace(/-/g, '/')
  const tail = decoded.split('/').filter(Boolean).pop()
  return tail || text
}

function explicitTitleFromRecord(record, source) {
  if (!record || typeof record !== 'object') return ''
  const direct = firstText(record, ['customTitle', 'aiTitle', 'title', 'thread_name', 'generated_title', 'custom_title', 'displayName', 'topic_title'])
  if (direct) return direct
  if (record.type === 'custom-title') return normalizeTitle(record.customTitle)
  if (record.type === 'ai-title') return normalizeTitle(record.aiTitle)
  if (record.type === 'summary') return normalizeTitle(record.summary || record.title)
  if (record.type === 'session/title' && record.data && typeof record.data.title === 'string') {
    return normalizeTitle(record.data.title)
  }
  if (record.type === 'title' && typeof record.title === 'string') return normalizeTitle(record.title)
  if (record.type === 'title_change' && typeof record.title === 'string') return normalizeTitle(record.title)
  return ''
}

function userTextFromRecord(record, source) {
  if (!record || typeof record !== 'object') return ''
  const asText = (value) => String(contentText(value) || '').trim()
  switch (source) {
    case 'claude':
    case 'qoder':
    case 'workbuddy':
    case 'qwen':
      if (record.type === 'user' && record.message?.role === 'user') return asText(record.message.content)
      return ''
    case 'codex': {
      const payload = record.payload || record
      if (record.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
        return asText(payload.content)
      }
      return typeof record.input === 'string' ? record.input : ''
    }
    case 'cursor':
      return record.role === 'user' ? asText(record.message?.content) : ''
    case 'reasonix':
      return (record.type ?? record.role) === 'user' ? asText(record.content) : ''
    case 'openclaw':
    case 'pi':
    case 'omp':
    case 'hermes':
      if (record.type === 'message' && record.message?.role === 'user') return asText(record.message.content)
      return (record.type ?? record.role) === 'user' ? asText(record.content ?? record.message?.content) : ''
    case 'dsh':
      return record.type === 'user/message' && record.data ? asText(record.data.content) : ''
    case 'copilot-cli':
      return record.type === 'user.message' && record.data && typeof record.data.content === 'string'
        ? record.data.content : ''
    case 'kimi': {
      const message = record.message
      if (message && (message.type === 'TurnBegin' || message.type === 'SteerInput')) {
        return asText(message.payload?.user_input)
      }
      return record.type === 'turn.prompt' ? asText(record.input) : ''
    }
    case 'grokbuild':
    case 'vibe':
    case 'codearts':
    case 'antigravity':
      return (record.type === 'USER_INPUT' || record.type === 'user' || record.role === 'user')
        ? asText(record.content)
        : ''
    default:
      return (record.role === 'user' || record.type === 'user')
        ? asText(record.content ?? record.message?.content)
        : ''
  }
}

function cwdFromRecord(record) {
  if (!record || typeof record !== 'object') return null
  const candidates = [
    record.cwd, record.directory, record.workspace_root, record.workspaceRoot,
    record.workspaceDirectory, record.workingDirectory, record.working_directory,
    record.projectPath, record.payload?.cwd, record.data?.cwd,
    record.context?.cwd, record.info?.cwd, record.environment?.working_directory,
    record.environment?.workingDirectory,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

async function indexMaps(artifact, home) {
  const maps = new Map()
  const addLines = async (file, parseLine) => {
    const text = await readTextBounded(file, 4 * 1024 * 1024)
    if (text === null) return
    const map = new Map()
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      let record
      try { record = JSON.parse(line) } catch { continue }
      const [key, value] = parseLine(record)
      if (key) map.set(String(key), value)
    }
    maps.set(file, map)
  }
  const addJson = async (file, parseJson) => {
    const value = await readJson(file)
    if (value === null) return
    maps.set(file, parseJson(value))
  }
  const dir = path.dirname(artifact.primary)
  const primaryDir = artifact.isDir ? artifact.primary : dir

  if (artifact.source === 'codex') {
    const matches = String(artifact.primary).match(/^(.*[\\/])(?:sessions|archived_sessions)[\\/]/)
    if (matches) await addLines(matches[1] + 'session_index.jsonl', (r) => [r.id, r.thread_name])
  }
  if (artifact.source === 'openclaw') {
    await addJson(path.join(dir, 'sessions.json'), (value) => {
      const map = new Map()
      for (const entry of Object.values(value || {})) {
        if (entry && typeof entry.sessionId === 'string' && typeof entry.displayName === 'string') {
          map.set(entry.sessionId, { title: entry.displayName })
        }
      }
      return map
    })
  }
  if (artifact.source === 'continue') {
    await addJson(path.join(dir, 'sessions.json'), (value) => {
      const map = new Map()
      for (const entry of Array.isArray(value) ? value : []) {
        if (entry && typeof entry.sessionId === 'string') {
          map.set(entry.sessionId, {
            title: entry.title,
            cwd: entry.workspaceDirectory,
          })
        }
      }
      return map
    })
  }
  if (artifact.source === 'reasonix') {
    await addJson(path.join(dir, '.titles.json'), (value) => {
      const map = new Map()
      for (const [key, title] of Object.entries(value || {})) map.set(key, { title })
      return map
    })
    const stem = path.basename(artifact.primary, path.extname(artifact.primary))
    for (const file of [`${artifact.primary}.meta`, path.join(dir, stem + '.meta.json')]) {
      await addJson(file, (value) => new Map([[stem, {
        title: value?.topic_title || value?.title || value?.summary,
        cwd: value?.workspace_root || value?.workspace,
      }]]))
    }
  }
  if (artifact.source === 'claude') {
    await addJson(path.join(home, '.claude.json'), (value) => {
      const map = new Map()
      for (const projectPath of Object.keys(value?.projects || {})) {
        map.set(projectPath, { cwd: projectPath })
      }
      return map
    })
  }
  // Cursor project resolution goes through workspace hints (see workspaceHints):
  // the composer -> workspace mapping lives in Cursor's own state.vscdb, not in
  // any file next to the transcripts.
  return maps
}

async function workspaceHints(home) {
  const hints = new Set()
  const P = path.win32
  // DSH-known workspaces (profiles/*/storages/workspace.json), shared with the registry.
  for (const value of await readDshWorkspacePaths(home, process.env)) hints.add(value)
  // Claude authoritative project map (~/.claude.json).
  const claudeConfig = await readJson(P.join(home, '.claude.json'))
  for (const projectPath of Object.keys(claudeConfig?.projects || {})) {
    if (isAbsoluteLike(projectPath)) hints.add(projectPath)
  }
  // VS Code / Cursor workspaceStorage folders (workspace.json -> folder).
  // Windows-only adaptation in this copy — Mac logic left untouched.
  const bases = []
  bases.push(P.join(home, 'AppData', 'Roaming'))
  for (const base of bases) {
    for (const name of ['Code', 'Code - Insiders', 'VSCodium', 'Cursor']) {
      const storageDir = P.join(base, name, 'User', 'workspaceStorage')
      let entries
      try { entries = await fsp.readdir(storageDir, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        const value = await readJson(P.join(storageDir, entry.name, 'workspace.json'))
        if (typeof value?.folder === 'string' && isAbsoluteLike(value.folder)) hints.add(value.folder)
      }
    }
  }
  return [...hints]
}

function resolveClaudeProject(slug, hints) {
  const slugify = (value) => String(value).replace(/[^\p{L}\p{N}]/gu, '-')
  const target = slugify(slug)
  const exact = hints.find((hint) => slugify(hint) === target)
  if (exact) return exact
  const byName = hints.find((hint) => slugify(path.basename(hint)) === target)
  return byName || null
}

// Mirror upstream encodeCursorSlug (Windows drive paths); posix paths fall back
// to a generic separator encoding for best-effort matching.
function encodeCursorSlug(absPath) {
  const p = String(absPath).replace(/\\/g, '/').replace(/\/+$/, '')
  const m = p.match(/^([A-Za-z]):\/?(.*)$/)
  if (!m) {
    return p.split('/').filter(Boolean).join('-').replace(/\./g, '-').toLowerCase() || null
  }
  const tail = m[2].split('/').filter(Boolean).map((seg) => seg.replace(/\./g, '-')).join('-')
  return tail ? m[1].toLowerCase() + '-' + tail : m[1].toLowerCase()
}

function resolveCursorProject(slug, hints) {
  const value = String(slug || '')
  if (!value) return null
  // Upstream skips non-repo slugs (unknown / numeric ids / special buckets).
  if (/^(unknown|memory-wildcard|attachments|chat-editor|global-?)$/i.test(value)) return null
  if (/^\d+$/.test(value)) return null
  const target = value.toLowerCase().replace(/^-+|-+$/g, '')
  if (!target) return null
  for (const hint of hints) {
    const encoded = encodeCursorSlug(hint)
    if (encoded && encoded.replace(/^-+|-+$/g, '') === target) return hint
  }
  return null
}

function cursorSlugFromPath(primary, root) {
  const rel = path.relative(root, primary).replaceAll('\\', '/')
  const m = rel.match(/(?:^|\/)projects\/([^/]+)\/agent-transcripts\//i)
  return m ? m[1] : null
}

export async function buildInventory(result, { candidateIds = null } = {}) {
  const { artifacts, home } = result
  const hints = await workspaceHints(home)
  const enriched = []
  // Filter gates mirrored from scan options, so the GUI checkboxes behave
  // exactly like the CLI flags.
  const opts = result.options || {}
  const includeSubagents = opts.includeSubagents === true
  const includeIndexed = opts.includeIndexed === true

  const options = result.options || {}
  // 「显示活跃会话」只影响是否列出，不影响能否清理：活跃会话永远不可选
  const showActive = opts.force === true
  const withinFilters = (ageDays, sizeBytes) => options.all
    || ((ageDays ?? Infinity) >= (options.olderThanDays ?? 0) && (sizeBytes ?? 0) >= (options.minSize ?? 0))

  // 每个会话都要读标题/项目（有界读头尾 + 索引查找）。串行时 3000 个会话要
  // 几十秒；这里保持原顺序并发处理，结果与串行完全一致。
  const enrichedByIndex = await mapLimit(artifacts, 8, (artifact) => enrichOne(artifact))
  for (const list of enrichedByIndex) {
    if (Array.isArray(list)) enriched.push(...list)
    else if (list) enriched.push(list)
  }

  async function enrichOne(artifact) {
    const primary = artifact.primary
    const id = artifact.id || stableId(artifact.source || '', String(primary))

    // 「显示活跃会话」未勾选时，活跃会话连列出都不列出（勾选后只显示、不可选）
    if (!showActive && artifact.recentLock) return []

    // Shared databases: supported schemas expand into per-session rows (SQL
    // deletion with a mandatory backup); unsupported ones stay report-only.
    if (artifact.kind === 'db') {
      // 加密库（如 Trae 新版 database.db）：无法按会话拆分，只能整库处理
      if (artifact.encrypted) {
        return [{
          ...artifact,
          id,
          title: artifact.label || normalizeTitle(path.basename(primary)),
          project: null,
          projectLabel: '加密会话库',
          candidate: false,
          safe: false,
          selectable: false,
          readOnly: true,
          note: artifact.notes
            || '加密库，无法按会话拆分；只能在 Trae 完全关闭后整库清空（不可恢复）',
        }]
      }
      // TRAE 宝（solo-lite）会话：元数据可读、正文在加密库里，只报告
      if (artifact.role === 'solo-lite-session') {
        return [{
          ...artifact,
          // 多个会话元数据共用同一个 state.vscdb 作 primary，id 必须带 sessionId 才唯一
          id: stableId(artifact.source || '', String(primary) + '#' + (artifact.sessionId || '')),
          title: artifact.title || normalizeTitle(path.basename(primary)),
          project: null,
          projectLabel: 'TRAE 宝',
          candidate: false,
          safe: false,
          selectable: false,
          readOnly: true,
          note: artifact.notes,
        }]
      }
      const rows = SUPPORTED_DB_SOURCES.has(artifact.source) ? await listSqliteSessions(primary) : null
      if (rows === null) {
        // note 要直接回答"这是什么 + 为什么不能删"，而不是一句"不支持"
        const note = artifact.isDir
          ? 'Chromium LevelDB 聊天库：LevelDB 没有事务级单条删除，外部改写会损坏库。请在应用内删除聊天记录，或完全退出应用后整库删除（不可恢复）'
          : (artifact.source === 'opencowork'
            ? '该库的会话表结构尚未支持按会话删除，只能整库处理（会丢掉库里所有会话）'
            : '这是应用的编辑器状态/索引库（主题、模型列表、窗口布局等），不含会话正文；会话正文在应用的加密库内，删它腾不出会话空间')
        return [{
          ...artifact,
          id,
          title: normalizeTitle(artifact.sessionId || path.basename(primary)),
          project: null,
          projectLabel: '共享数据库',
          candidate: false,
          safe: false,
          selectable: false,
          readOnly: true,
          note,
        }]
      }
      if (rows.length === 0) {
        return [{
          ...artifact,
          id,
          title: normalizeTitle(artifact.sessionId || path.basename(primary)),
          project: null,
          projectLabel: '共享数据库',
          candidate: false,
          safe: false,
          selectable: false,
          readOnly: true,
          note: '库内没有可识别的会话（正文可能已迁移到应用的加密库，或被应用自己清理过）——删这个库只会丢失编辑器配置，腾不出会话空间',
        }]
      }
      const out = []
      for (const row of rows) {
        const updatedAtMs = row.updatedAtMs
        const ageDays = updatedAtMs ? (Date.now() - updatedAtMs) / 86_400_000 : Infinity
        // A session written within the last 10 minutes is probably the live
        // session of a running agent — refuse to touch it from the UI.
        const hot = Boolean(updatedAtMs && (Date.now() - updatedAtMs) < 10 * 60 * 1000)
        // 未勾选「显示活跃会话」时，使用中的库内会话不列出
        if (hot && !showActive) continue
        const within = withinFilters(ageDays, row.bytes)
        out.push({
          id: stableId(artifact.source || '', artifact.primary + '#' + row.id),
          kind: 'db-session',
          source: artifact.source,
          sourceLabel: artifact.sourceLabel,
          sessionId: row.id,
          title: row.title || `未命名会话 ${row.id.slice(0, 8)}`,
          cwd: row.directory,
          project: projectFromPath(row.directory),
          projectLabel: projectFromPath(row.directory) || '未分组',
          primary: artifact.primary,
          root: artifact.root,
          paths: [],
          dbFile: artifact.primary,
          dbSessionId: row.id,
          isDir: false,
          sizeBytes: row.bytes,
          fileCount: row.messageCount,
          mtimeMs: updatedAtMs,
          ageDays,
          unsafe: false,
          recentLock: hot,
          indexed: false,
          archived: false,
          generation: null,
          candidate: within,
          // 活跃（最近 10 分钟有写入）的库内会话一律不可选，只能查看；等它冷却后再清理
          safe: within && !hot,
          selectable: within && !hot,
          readOnly: false,
          note: hot ? '最近 10 分钟有写入，正在使用中：不可清理，需等待其冷却' : null,
        })
      }
      return out
    }

    let title = ''
    let cwd = null
    let project = null
    const files = artifact.paths || []

    for (const file of files) {
      const name = path.basename(file)
      if (/(^|\.)(meta|summary|state|sessions|titles)\.(json|pbtxt)$/i.test(name)
        || name.toLowerCase() === 'meta.json' || name.toLowerCase() === 'summary.json'
        || name.toLowerCase() === 'state.json' || name.toLowerCase() === '.titles.json') {
        const value = await readJson(file)
        if (value) {
          title ||= normalizeTitle(firstText(value, ['title', 'custom_title', 'generated_title', 'thread_name', 'name', 'session_summary']))
          cwd ||= cwdFromRecord(value)
        }
        if (file.endsWith('.pbtxt')) {
          const text = await readTextBounded(file)
          const match = String(text || '').match(/title\s*:\s*"((?:[^"\\]|\\.)*)"/)
          if (match) {
            try { title ||= normalizeTitle(JSON.parse(`"${match[1]}"`)) } catch { /* ignored */ }
          }
        }
      }
    }

    const recordFiles = files.filter((file) => /\.(jsonl|json)$/i.test(file))
    // 目录型工件（DSH / Kimi / Vibe / CodeArts / Copilot CLI / Grok Build…）的 paths
    // 指向会话目录本身，上面按文件名的过滤会全部落空 → 标题永远退化成会话 id。
    // 这里把目录内的一层文件补进来（只看直接子项，不递归：会话目录结构是扁平的）。
    if (recordFiles.length === 0) {
      for (const dir of files) {
        const entries = await readdirOrNull(dir)
        if (!entries) continue
        for (const entry of entries) {
          if (!entry.isFile() || entry.isSymbolicLink()) continue
          if (!/\.(jsonl|json)(\.zstd|\.zst)?$/i.test(entry.name)) continue
          // 伴生状态文件不是会话正文，别当标题来源
          if (/^(coord|req|state|sessions|titles|meta|summary)\.json$/i.test(entry.name)) continue
          recordFiles.push(path.join(dir, entry.name))
          if (recordFiles.length >= 4) break
        }
        if (recordFiles.length >= 4) break
      }
    }
    let records = []
    for (const file of recordFiles.slice(0, 4)) {
      const parsed = /\.(json|jsonl)(\.zstd|\.zst)?$/i.test(file)
        ? (/\.json$/i.test(file) ? [await readJson(file)].filter(Boolean) : await readHeadTail(file))
        : []
      records.push(...parsed)
      if (records.length > 400) break
    }
    if (records.length > 0) {
      for (const record of records) cwd ||= cwdFromRecord(record)
      // Explicit title events win over the first user prompt. Renames are
      // usually appended near the tail, so scan backwards.
      for (let i = records.length - 1; i >= 0; i--) {
        const explicit = explicitTitleFromRecord(records[i], artifact.source)
        if (explicit) { title = explicit; break }
      }
      title ||= firstUserTitle(records, (record) => userTextFromRecord(record, artifact.source))
    }

    const maps = await indexMaps(artifact, home)
    for (const map of maps.values()) {
      const key = artifact.sessionId || path.basename(primary).replace(/\.(jsonl|json)$/i, '')
      const entry = map.get(key)
      if (typeof entry === 'string') title ||= normalizeTitle(entry)
      else if (entry && typeof entry === 'object') {
        title ||= normalizeTitle(entry.title)
        cwd ||= typeof entry.cwd === 'string' ? entry.cwd : null
      }
    }

    project = projectFromPath(cwd)
    project ||= pathFromLayout(primary, artifact.source, artifact.root || path.dirname(primary))
    if (project && /^(--|.*--)$/.test(project)) {
      const resolved = resolveClaudeProject(project, hints)
      if (resolved) {
        cwd ||= resolved
        project = resolved
      }
    }

    // Cursor: resolve the encoded project slug against known workspace paths.
    if (artifact.source === 'cursor' && !cwd) {
      const slug = cursorSlugFromPath(primary, artifact.root || path.dirname(primary))
      const resolved = slug ? resolveCursorProject(slug, hints) : null
      if (resolved) {
        cwd = resolved
        project = projectFromPath(resolved)
      }
    }

    const isCandidate = candidateIds === null || candidateIds.has(id)
    title ||= normalizeTitle(artifact.label || '')
    title ||= normalizeTitle(artifact.sessionId || basename(primary))
    // 日志/缓存来源（source==='aux'）没有项目概念：归并进 Agent 标签页后显示为「日志/缓存」组。
    // 注意不能只看 kind==='aux'——trae-memory 等来源的工件 kind 也是 aux，但有自己的来源分组。
    const fromAuxSource = artifact.source === 'aux'
    return [{
      ...artifact,
      id,
      title,
      cwd,
      project: fromAuxSource ? (project || '__aux__') : project,
      projectLabel: project ? project : (fromAuxSource ? '日志/缓存' : '未分组'),
      candidate: isCandidate,
      safe: isCandidate && !artifact.unsafe && !artifact.recentLock && !artifact.indexed,
      selectable: isCandidate && !artifact.unsafe
        && !artifact.recentLock
        && (!artifact.indexed || includeIndexed)
        && (artifact.kind !== 'subagent' || includeSubagents),
      note: artifact.recentLock ? '最近 1 小时内有写入，正在使用中：不可清理，需等待其冷却' : null,
    }]
  }

  const bySource = new Map()
  // 日志/缓存（aux）整合进所属 Agent 的组（auxAgent），在组内作为独立父项展示；
  // 没有归属 Agent 的 aux 保持独立 aux: 分组。Agent 本体与整合后的组都按体积排序。
  const regSources = createSources({ home: '', platform: process.platform, env: {} })
  const agentLabels = new Map(regSources.map((s) => [s.id, s.label]))
  const baoIcons = new Map(regSources.filter((s) => s.baoIcon).map((s) => [s.id, s.baoIcon]))
  for (const artifact of enriched) {
    // 只把真正来自 aux 收集器（source==='aux'）的工件归并到所属 Agent；
    // trae-memory 等来源的工件 kind 也是 aux，但必须留在自己的来源分组里。
    const isAuxSource = artifact.source === 'aux'
    const auxAgent = isAuxSource ? artifact.auxAgent || null : null
    const sourceId = isAuxSource
      ? (auxAgent || `aux:${String(artifact.sessionId || artifact.sourceLabel || 'aux').replace(/[^\w.-]+/g, '-').toLowerCase()}`)
      : artifact.source
    const sourceLabel = isAuxSource
      ? (auxAgent ? (agentLabels.get(auxAgent) || auxAgent) : (artifact.sessionId || artifact.sourceLabel || '日志/缓存'))
      : (artifact.sourceLabel || artifact.source)
    const source = bySource.get(sourceId) || {
      id: sourceId,
      label: sourceLabel,
      artifacts: [],
      bytes: 0,
      found: true,
      projects: new Map(),
    }
    source.artifacts.push(artifact)
    source.bytes += artifact.sizeBytes
    bySource.set(sourceId, source)
  }

  const artifactOut = (artifact) => ({
    id: artifact.id,
    title: artifact.title,
    sessionId: artifact.sessionId,
    kind: artifact.kind,
    source: artifact.source,
    sourceLabel: artifact.sourceLabel,
    root: artifact.root,
    paths: artifact.paths,
    primary: artifact.primary,
    isDir: artifact.isDir,
    role: artifact.role,
    generation: artifact.generation || null,
    unsafe: artifact.unsafe,
    recentLock: artifact.recentLock,
    indexed: artifact.indexed,
    dbFile: artifact.dbFile || null,
    dbSessionId: artifact.dbSessionId || null,
    encrypted: Boolean(artifact.encrypted),
    compressed: Boolean(artifact.compressed),
    note: artifact.note || null,
    sizeBytes: artifact.sizeBytes,
    ageDays: artifact.ageDays,
    selectable: artifact.selectable,
    safe: artifact.safe,
    readOnly: artifact.kind === 'db',
    flags: [
      artifact.kind === 'db' ? 'report-only' : null,
      artifact.encrypted ? '加密库·整库' : null,
      artifact.compressed ? '压缩归档' : null,
      artifact.kind === 'db-session' ? '库内会话' : null,
      artifact.role === 'snapshot' ? '快照' : null,
      artifact.role === 'inbox' ? '消息队列' : null,
      artifact.role === 'session-memory' ? '记忆摘要' : null,
      artifact.role === 'solo-lite-session' ? 'TRAE 宝' : null,
      artifact.role === 'toolcall-output' ? '工具输出' : null,
      artifact.kind === 'subagent' ? 'subagent' : null,
      artifact.source === 'aux' ? '日志/缓存' : null,
      artifact.recentLock ? 'active' : null,
      artifact.indexed ? 'indexed' : null,
      artifact.unsafe ? 'unsafe' : null,
      // 整库（kind=db）永远不可选，标 filtered 只会让人误以为"被筛掉了"——
      // 它们的原因是类型层面不支持，已由「只报告」表达
      (!artifact.candidate && artifact.kind !== 'db') ? 'filtered' : null,
      artifact.generation || null,
    ].filter(Boolean),
  })

  const sources = [...bySource.values()].map((source) => {
    const auxItems = []
    const baoItems = []
    for (const artifact of source.artifacts) {
      // 整合进 Agent 的日志/缓存不进项目分组，GUI 里作为与 [项目] 平级的父项渲染
      if (artifact.source === 'aux' && artifact.auxAgent) { auxItems.push(artifact); continue }
      // TRAE 宝（solo-lite）会话同理：并入 Agent 组但单独成父项，不进项目分组
      if (artifact.role === 'solo-lite-session') { baoItems.push(artifact); continue }
      const key = artifact.project || '__ungrouped__'
      const project = source.projects.get(key) || {
        key,
        label: artifact.projectLabel,
        cwd: artifact.cwd || null,
        artifacts: [],
        bytes: 0,
      }
      project.artifacts.push(artifact)
      project.bytes += artifact.kind === 'db' ? 0 : artifact.sizeBytes
      source.projects.set(key, project)
    }
    return {
      id: source.id,
      label: source.label,
      found: source.found,
      count: source.artifacts.length,
      bytes: source.bytes,
      baoIcon: baoIcons.get(source.id) || null,
      aux: auxItems.sort((a, b) => b.sizeBytes - a.sizeBytes).map(artifactOut),
      bao: baoItems.sort((a, b) => b.sizeBytes - a.sizeBytes).map(artifactOut),
      projects: [...source.projects.values()].map((project) => ({
        ...project,
        artifacts: project.artifacts.map(artifactOut),
      })),
    }
  })

  return {
    generatedAt: result.generatedAt,
    platform: result.platform,
    home: result.home,
    options: result.options,
    summary: result.summary,
    backupRoot: backupRootDir(),
    roots: result.roots,
    missingRoots: result.missingRoots.length,
    errors: result.errors,
    sources: sources.sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label)),
  }
}

export { normalizeTitle, formatAgeDays, formatBytes, shortPath }
