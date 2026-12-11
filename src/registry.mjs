// Source registry: where each agent keeps its session data.
//
// The layout knowledge is adapted from dsh-chat-import (MIT),
// https://github.com/Nwflower/dsh-chat-import — see NOTICE.md.
//
// Each source exposes:
//   roots      default absolute paths (Windows)
//   collect()  filesystem artifacts for one root
//
// Collectors are deliberately conservative: they only claim paths that the
// upstream tools use as session transcripts or as their shared database.

import path from 'node:path'
import os from 'node:os'
import { promises as fsp, existsSync, readFileSync } from 'node:fs'
import {
  collectFiles, collectDirs, collectDb, collectDirDb, readHeadJsonl, readHeadText, readJsonHead, readTailJsonl, readHeadZst,
} from './collect.mjs'
import { isAbsoluteLike, lstatOrNull, readdirOrNull } from './util.mjs'

function makePathApi() {
  return path.win32
}

function absoluteEnv(value, fallback) {
  const raw = value ? String(value).trim() : ''
  return raw && isAbsoluteLike(raw) ? raw : fallback
}

function vscodeUserRoots(home, env) {
  const base = env.APPDATA || path.win32.join(home, 'AppData', 'Roaming')
  return ['Code', 'Code - Insiders', 'VSCodium'].map((name) => path.win32.join(base, name, 'User'))
}

function traeUserRoots(env) {
  if (!env.APPDATA) return []
  return ['Trae', 'Trae CN', 'TRAE SOLO CN', 'TRAE SOLO'].map((name) => path.win32.join(env.APPDATA, name, 'User'))
}

function gooseSessionsDir(home, env) {
  const root = env.GOOSE_PATH_ROOT
  if (root && isAbsoluteLike(root)) return path.win32.join(root, 'data', 'sessions')
  if (env.APPDATA) return path.win32.join(env.APPDATA, 'Block', 'goose', 'data', 'sessions')
  return path.win32.join(home, '.local', 'share', 'goose', 'sessions')
}

function zedThreadsDir(home, env) {
  if (env.LOCALAPPDATA) return path.win32.join(env.LOCALAPPDATA, 'Zed', 'threads')
  const xdg = env.XDG_DATA_HOME
  if (xdg && isAbsoluteLike(xdg)) return path.win32.join(xdg, 'zed', 'threads')
  return path.win32.join(home, '.local', 'share', 'zed', 'threads')
}

function clineSessionsDir(home, env) {
  const clineDir = absoluteEnv(env.CLINE_DIR, path.win32.join(home, '.cline'))
  const dataDir = absoluteEnv(env.CLINE_DATA_DIR, path.win32.join(clineDir, 'data'))
  return absoluteEnv(env.CLINE_SESSION_DATA_DIR, path.win32.join(dataDir, 'sessions'))
}

/**
 * ZCode v2 任务台账：<dataBaseDir>\.zcode\v2\tasks-index.sqlite。
 * dataBaseDir 记在 <home>\.zcode\v2\setting.json（设置与数据分开放）。
 * 声明了 dataBaseDir 且该库确实存在时就用它（旧位置可能留着过期副本，别一起列出来）；
 * 没声明或文件不在时才回落 <home>\.zcode。
 */
function zcodeV2TaskDbFiles(home, env) {
  const fallback = path.win32.join(home, '.zcode', 'v2', 'tasks-index.sqlite')
  let base = ''
  try {
    const setting = JSON.parse(readFileSync(path.win32.join(home, '.zcode', 'v2', 'setting.json'), 'utf8'))
    const dir = setting && typeof setting.dataBaseDir === 'string' ? setting.dataBaseDir.trim() : ''
    if (dir && isAbsoluteLike(dir)) base = dir
  } catch { /* 未安装 v2 / 设置缺失：只用默认位置 */ }
  if (base) {
    const declared = path.win32.join(base, '.zcode', 'v2', 'tasks-index.sqlite')
    if (declared.toLowerCase() === fallback.toLowerCase() || existsSync(declared)) return [declared]
  }
  return [fallback]
}

function clineDbDir(home, env) {
  if (env.CLINE_DB_DATA_DIR && isAbsoluteLike(env.CLINE_DB_DATA_DIR)) {
    return path.win32.join(env.CLINE_DB_DATA_DIR, 'sessions.db')
  }
  // Upstream layout: <dataDir>/db/sessions.db, while transcripts live in <dataDir>/sessions.
  return path.win32.join(clineSessionsDir(home, env), '..', 'db', 'sessions.db')
}

function clineLegacyStorageDirs(home, env) {
  const override = env.CLINE_LEGACY_GLOBAL_STORAGE_DIR || env.CLINE_VSCODE_GLOBAL_STORAGE_DIR
  if (override) return [String(override)]
  return vscodeUserRoots(home, env).map((user) => path.win32.join(user, 'globalStorage', 'saoudrizwan.claude-dev'))
}

function doubaoUserRoots(home, env) {
  const local = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
  return [path.win32.join(local, 'Doubao', 'User Data')]
}

function crushUserDataDir(home, env) {
  const override = env.CRUSH_GLOBAL_DATA
  if (override && isAbsoluteLike(override)) return override
  if (env.LOCALAPPDATA) return path.win32.join(env.LOCALAPPDATA, 'crush')
  if (env.XDG_DATA_HOME && isAbsoluteLike(env.XDG_DATA_HOME)) return path.win32.join(env.XDG_DATA_HOME, 'crush')
  return path.win32.join(home, '.local', 'share', 'crush')
}

function vscodeWorkspaceStorageRoots(home, env) {
  if (env.COPILOT_VSCODE_STORAGE_DIR && isAbsoluteLike(env.COPILOT_VSCODE_STORAGE_DIR)) {
    return [String(env.COPILOT_VSCODE_STORAGE_DIR)]
  }
  return vscodeUserRoots(home, env).map((user) => path.win32.join(user, 'workspaceStorage'))
}

/** DSH-known workspace paths: $DSH_HOME/profiles/<profile>/storages/workspace.json. */
export async function readDshWorkspacePaths(home, env) {
  const base = absoluteEnv(env.DSH_HOME, path.win32.join(home, '.dsh'))
  const hints = new Set()
  const collect = (node, depth = 0) => {
    if (depth > 4 || !node) return
    if (typeof node === 'string') {
      if (isAbsoluteLike(node) && !/^file:/i.test(node)) hints.add(node)
      return
    }
    if (Array.isArray(node)) {
      node.forEach((item) => collect(item, depth + 1))
      return
    }
    if (typeof node === 'object') Object.values(node).forEach((item) => collect(item, depth + 1))
  }
  try {
    const profilesDir = path.win32.join(base, 'profiles')
    const profiles = await fsp.readdir(profilesDir, { withFileTypes: true })
    for (const profile of profiles) {
      if (!profile.isDirectory() || profile.isSymbolicLink()) continue
      const file = path.win32.join(profilesDir, profile.name, 'storages', 'workspace.json')
      try {
        collect(JSON.parse(await fsp.readFile(file, 'utf8')))
      } catch { /* single profile missing/corrupt: skip */ }
    }
  } catch { /* no profiles root */ }
  return [...hints]
}

function copilotCliRoot(home, env) {
  const homeDir = absoluteEnv(env.COPILOT_HOME, path.win32.join(home, '.copilot'))
  return path.win32.join(homeDir, 'session-state')
}

function continueSessionsDir(home, env) {
  const globalDir = absoluteEnv(env.CONTINUE_GLOBAL_DIR, path.win32.join(home, '.continue'))
  return path.win32.join(globalDir, 'sessions')
}

function teleagentUsersDir(home, env) {
  // 上游 0.26.9 起路径解析为三级链：$TELEAGENT_HOME > $XDG_DATA_HOME/TeleAgent >
  // ~/.local/share/TeleAgent（仅认绝对路径，与 zedThreadsDir / crush 的 XDG 口径一致）。
  const override = env.TELEAGENT_HOME
  if (override && isAbsoluteLike(override)) return path.win32.join(override, 'users')
  const xdg = env.XDG_DATA_HOME
  if (xdg && isAbsoluteLike(xdg)) return path.win32.join(xdg, 'TeleAgent', 'users')
  return path.win32.join(home, '.local', 'share', 'TeleAgent', 'users')
}

function vibeUserDirs(home, env) {
  const dirs = [path.win32.join(home, '.vibe', 'logs', 'session')]
  if (env.VIBE_HOME && isAbsoluteLike(env.VIBE_HOME)) {
    dirs.unshift(path.win32.join(env.VIBE_HOME, 'logs', 'session'))
  }
  return dirs
}

function codeartsUserDirs(home, env) {
  const dirs = [path.win32.join(home, '.codearts', 'kernel', 'sessions')]
  if (env.CODEARTS_HOME && isAbsoluteLike(env.CODEARTS_HOME)) {
    dirs.unshift(path.win32.join(env.CODEARTS_HOME, 'kernel', 'sessions'))
  }
  return dirs
}

function hasName(names, ...candidates) {
  return candidates.some((name) => names.has(name))
}

/** Chromium/Electron `<profile>/IndexedDB/<origin>_0.indexeddb.leveldb` directories. */
async function findIndexedDbDirs(root, originPrefix = 'chrome_doubao-chat', maxDepth = 8) {
  const out = []
  async function visit(dir, depth) {
    if (depth > maxDepth) return
    const entries = await readdirOrNull(dir)
    if (!entries) return
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      const full = path.join(dir, entry.name)
      const lower = entry.name.toLowerCase()
      if (lower.startsWith(originPrefix) && lower.endsWith('.indexeddb.leveldb')) {
        // Upstream requires actual LevelDB content files, not just the directory name.
        if (await hasLevelDbFiles(full)) out.push(full)
        continue
      }
      await visit(full, depth + 1)
    }
  }
  await visit(root, 0)
  return out
}

async function hasLevelDbFiles(dir) {
  const entries = await readdirOrNull(dir)
  if (!entries) return false
  return entries.some((e) => e.isFile() && (
    e.name === 'CURRENT' || /^MANIFEST-\d+$/.test(e.name) || /\.ldb$|\.log$/i.test(e.name)
  ))
}

/** state.vscdb under <User>/workspaceStorage/<hash>/ and <User>/globalStorage/. */
async function collectVscodeStateDbs(userRoot) {
  const out = []
  const direct = path.join(userRoot, 'globalStorage', 'state.vscdb')
  if (await lstatOrNull(direct)) out.push(...await collectDb(direct))
  // Upstream also probes a state.vscdb placed directly under the User root.
  const userLevel = path.join(userRoot, 'state.vscdb')
  if (await lstatOrNull(userLevel)) out.push(...await collectDb(userLevel))
  const workspaces = await readdirOrNull(path.join(userRoot, 'workspaceStorage'))
  for (const workspace of workspaces || []) {
    if (!workspace.isDirectory() || workspace.isSymbolicLink()) continue
    const db = path.join(userRoot, 'workspaceStorage', workspace.name, 'state.vscdb')
    if (await lstatOrNull(db)) out.push(...await collectDb(db))
  }
  return out
}

/**
 * Trae 新版把会话正文迁到 <用户数据>/ModularData/ai-agent/：
 * - database.db（+ -wal/-shm）：加密会话库，非 SQLite，只能整库处理
 * - snapshot/<会话id>/：每个会话的代码快照（普通目录）
 * - inbox/<会话id>/：跨会话消息队列
 * 全部按“库/目录”工件返回，标 encrypted 便于界面区分。
 */
async function collectTraeAgentData(userDataDir) {
  const agentDir = path.win32.join(userDataDir, 'ModularData', 'ai-agent')
  if (!(await lstatOrNull(agentDir))) return []
  const out = []
  const mainDb = path.win32.join(agentDir, 'database.db')
  if (await lstatOrNull(mainDb)) {
    for (const artifact of await collectDb(mainDb, { kind: 'db' })) {
      out.push({
        ...artifact,
        encrypted: true,
        label: 'Trae 加密会话库',
        notes: 'Trae 新版把会话正文迁到此处；库已加密（非 SQLite），无法按会话拆读或拆分删除，只能整库处理',
      })
    }
  }
  const snapshots = await readdirOrNull(path.win32.join(agentDir, 'snapshot'))
  for (const entry of snapshots || []) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const dir = path.win32.join(agentDir, 'snapshot', entry.name)
    out.push({
      kind: 'session',
      role: 'snapshot',
      paths: [dir],
      primary: dir,
      root: path.win32.join(agentDir, 'snapshot'),
      isDir: true,
      archived: false,
      sessionId: entry.name,
      label: 'Trae 会话快照',
      notes: '该会话的代码快照仓库（不含对话正文）',
    })
  }
  const inbox = await readdirOrNull(path.win32.join(agentDir, 'inbox'))
  for (const entry of inbox || []) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.isSymbolicLink()) continue
    const dir = path.win32.join(agentDir, 'inbox', entry.name)
    out.push({
      kind: 'session',
      role: 'inbox',
      paths: [dir],
      primary: dir,
      root: path.win32.join(agentDir, 'inbox'),
      isDir: true,
      archived: false,
      sessionId: entry.name,
      label: 'Trae 会话消息队列',
      notes: '该会话的跨会话消息投递队列',
    })
  }
  return out
}

/**
 * TRAE 宝（solo-lite）会话元数据：Trae 的 globalStorage/state.vscdb 里
 * `solo-lite-mode-state-map-<userId>` 键的 JSON（{ work|code|design: { session } }）。
 * 只有标题/id/时间，正文在加密库 database.db 里。按会话逐个产出只报告条目。
 */
async function collectTraeBaoSessions(env) {
  const out = []
  const base = env.APPDATA || null
  if (!base) return out
  for (const name of ['Trae', 'Trae CN', 'TRAE SOLO CN', 'TRAE SOLO']) {
    const dbPath = path.win32.join(base, name, 'User', 'globalStorage', 'state.vscdb')
    if (!(await lstatOrNull(dbPath))) continue
    let rows
    try {
      rows = await readTraeSoloLiteState(dbPath)
    } catch {
      continue
    }
    for (const row of rows) {
      out.push({
        kind: 'db',
        role: 'solo-lite-session',
        paths: [dbPath],
        primary: dbPath,
        root: path.win32.dirname(dbPath),
        isDir: false,
        archived: false,
        sessionId: row.id,
        label: 'TRAE 宝会话',
        title: row.title,
        notes: `TRAE 宝（solo-lite）会话「${row.title}」：元数据在此，对话正文在同目录的加密库 database.db 中，无法单独删除`,
      })
    }
  }
  return out
}

/** 用 node:sqlite 只读打开 state.vscdb，抽出 solo-lite 的会话元数据 */
async function readTraeSoloLiteState(dbPath) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const rows = []
  try {
    const keys = db.prepare(
      "SELECT key FROM ItemTable WHERE key LIKE 'solo-lite-mode-state-map%'",
    ).all()
    for (const { key } of keys) {
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key)
      if (!row) continue
      const text = Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value)
      let parsed
      try { parsed = JSON.parse(text) } catch { continue }
      for (const [mode, value] of Object.entries(parsed || {})) {
        const session = value && typeof value === 'object' ? value.session : null
        if (!session || typeof session !== 'object') continue
        // Trae 会随版本改字段名：旧版 chat_session_id/title/updated_at，新版 sessionId/name/updateAt
        const id = String(session.chat_session_id || session.sessionId || '').trim()
        if (!id) continue
        rows.push({
          id,
          mode,
          title: String(session.title || session.name || `TRAE 宝会话 ${id.slice(0, 8)}`),
          updatedAtMs: Number(session.updated_at ?? session.updateAt ?? session.updatedAt) || 0,
        })
      }
    }
  } finally {
    db.close()
  }
  return rows
}

/** ~/.trae-cn/work/.trae/toolcall-output/*.txt —— TRAE 宝的工具调用输出缓存（可清理） */
async function collectTraeToolcallOutput(traeCnHome) {
  const dir = path.win32.join(traeCnHome, 'work', '.trae', 'toolcall-output')
  const entries = await readdirOrNull(dir)
  if (!entries) return []
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue
    files.push(path.win32.join(dir, entry.name))
  }
  if (files.length === 0) return []
  return [{
    // 用 session 类而不是 aux：默认就列出，且可勾选清理（纯文本缓存）
    kind: 'session',
    role: 'toolcall-output',
    paths: files,
    primary: dir,
    root: path.win32.join(traeCnHome, 'work', '.trae'),
    isDir: true,
    archived: false,
    sessionId: 'toolcall-output',
    label: 'TRAE 宝工具输出缓存',
    notes: 'TRAE 宝每次调用工具的输出快照（纯文本，删除不影响会话）',
  }]
}

/** ~/.trae-cn/memory/projects/<project>/<date>/session_memory_<id>.jsonl —— 会话记忆摘要 */
async function collectTraeMemory(memoryRoot) {
  const out = []
  const projects = await readdirOrNull(path.win32.join(memoryRoot, 'projects'))
  for (const project of projects || []) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue
    const projectDir = path.win32.join(memoryRoot, 'projects', project.name)
    const days = await readdirOrNull(projectDir)
    for (const day of days || []) {
      if (!day.isDirectory() || day.isSymbolicLink()) continue
      const dayDir = path.win32.join(projectDir, day.name)
      const files = await readdirOrNull(dayDir)
      for (const file of files || []) {
        if (!file.isFile() || !/^session_memory_.*\.jsonl$/i.test(file.name)) continue
        const full = path.win32.join(dayDir, file.name)
        out.push({
          kind: 'aux',
          role: 'session-memory',
          paths: [full],
          primary: full,
          root: path.win32.join(memoryRoot, 'projects'),
          isDir: false,
          archived: false,
          sessionId: file.name.replace(/^session_memory_/i, '').replace(/\.jsonl$/i, ''),
          label: 'Trae 会话记忆',
          notes: '会话记忆摘要（不含完整对话）',
        })
      }
    }
  }
  return out
}

export function createSources({ home = os.homedir(), env = process.env } = {}) {
  const P = path.win32
  const j = (...parts) => P.join(...parts)
  // trae 的全局收集（TRAE 宝元数据 + toolcall 输出）只做一次的守卫：trae 有 4 个变体 root
  const traeGlobalsDone = { value: false }
  // cline 的共享库收集去重：多个 root/变体会探测到同一个 sessions.db（跨 collect 调用共享）
  const seenDbPrimaries = new Set()
  const dshHome = absoluteEnv(env.DSH_HOME, j(home, '.dsh'))
  const grokHome = absoluteEnv(env.GROK_HOME, j(home, '.grok'))
  const claude3pRoot = env.LOCALAPPDATA
    ? j(env.LOCALAPPDATA, 'Claude-3p', 'claude-code-sessions')
    : null

  const sources = [
    {
      id: 'claude',
      label: 'Claude Code',
      notes: '~/.claude/projects/**/*.jsonl；Windows Claude-3p 元数据根（只报告）',
      roots: [
        j(home, '.claude', 'projects'),
        ...(claude3pRoot ? [claude3pRoot] : []),
      ],
      async collect(root) {
        if (claude3pRoot && /claude-code-sessions/i.test(root)) {
          return collectFiles(root, {
            match: (_full, name) => /\.json$/i.test(name),
            kind: 'db',
            roleOf: () => 'database',
          })
        }
        return collectFiles(root, {
          match: (_full, name) => /\.jsonl$/i.test(name),
          roleOf: (_full, name) => (/^agent-/i.test(name) ? 'subagent' : 'main'),
          // Upstream isMain rule: the filename stem must appear as sessionId in
          // the head OR the tail (fork transcripts open with a verbatim copy of
          // the parent, so both ends are checked).
          validate: async (full, name) => {
            // Subagent transcripts carry the PARENT's sessionId — the isMain
            // rule does not apply to them (upstream skips them entirely; this
            // cleaner keeps them as subagent artifacts behind --include-subagents).
            if (/^agent-/i.test(name)) return true
            const stem = name.replace(/\.jsonl$/i, '')
            const head = await readHeadJsonl(full)
            const first = head.find((r) => r && typeof r.sessionId === 'string')
            if (first && first.sessionId === stem) return true
            const tail = await readTailJsonl(full)
            const last = [...tail].reverse().find((r) => r && typeof r.sessionId === 'string')
            return Boolean(last && last.sessionId === stem)
          },
        })
      },
    },
    {
      id: 'codex',
      label: 'Codex',
      // Codex 0.167+ 把已结束会话归档为 rollout-*.jsonl.zst（上游 0.26.6）：
      // 明文与压缩形态并存时按 mtime 取较新的一份。分页链（同一会话多页文件）
      // 在清理场景下保持逐文件列出——每页都是独立的磁盘字节。
      notes: '~/.codex/{sessions,archived_sessions}/**/rollout-*.jsonl[.zst]',
      roots: [j(home, '.codex', 'sessions'), j(home, '.codex', 'archived_sessions')],
      async collect(root) {
        const archived = /archived_sessions/i.test(root)
        const validateMeta = (records) => {
          const meta = records.find((r) => r && r.type === 'session_meta' && r.payload && typeof r.payload === 'object')
          if (!meta) return false
          const payload = meta.payload
          if (payload.thread_source === 'subagent') return false
          if (payload.source && typeof payload.source === 'object' && payload.source.subagent) return false
          return true
        }
        const plain = await collectFiles(root, {
          match: (_full, name) => /\.jsonl$/i.test(name),
          archived,
          indexed: true,
          validate: async (full) => {
            // Upstream: the head must carry a session_meta record, and subagent
            // rollouts (thread_source=subagent / source.subagent) are skipped.
            return validateMeta(await readHeadJsonl(full))
          },
        })
        const compressed = await collectFiles(root, {
          match: (_full, name) => /\.jsonl\.zst$/i.test(name),
          archived,
          indexed: true,
          // 解压文件头验证 session_meta（只解到够用即停）；zstd 编解码器不可用
          // 或解压失败时仍认领——文件名模式已足够特异，漏掉归档会话的代价更大
          validate: async (full) => {
            const head = await readHeadZst(full)
            if (head === null) return true
            return validateMeta(await (async () => {
              const records = []
              for (const line of head.split(/\r?\n/)) {
                const trimmed = line.trim()
                if (!trimmed) continue
                try { records.push(JSON.parse(trimmed)) } catch { /* truncated head line */ }
              }
              return records
            })())
          },
        })
        const out = [...plain, ...compressed]
        // sessionId 统一归一为纯 uuid（collectFiles 只剥一层 .zst，会残留 .jsonl）：
        // session_index.jsonl 与 inventory 的标题索引都以 uuid 为键
        for (const a of out) {
          const m = String(a.primary).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i)
          if (m) a.sessionId = m[1].toLowerCase()
          if (/\.jsonl\.zst$/i.test(String(a.primary))) a.compressed = true
        }
        // 同一 uuid 的明文与压缩归档并存时只保留 mtime 较新的一份（上游同语义）
        const byUuid = new Map()
        for (const a of out) {
          const key = a.sessionId || 'path:' + String(a.primary)
          const prev = byUuid.get(key)
          if (!prev) { byUuid.set(key, a); continue }
          const aSt = await lstatOrNull(a.primary)
          const pSt = await lstatOrNull(prev.primary)
          byUuid.set(key, (aSt ? aSt.mtimeMs : 0) > (pSt ? pSt.mtimeMs : 0) ? a : prev)
        }
        return [...byUuid.values()]
      },
    },
    {
      id: 'cursor',
      label: 'Cursor',
      notes: '~/.cursor/projects/**/agent-transcripts/<id>/<id>.jsonl',
      roots: [j(home, '.cursor', 'projects')],
      collect: (root) => collectFiles(root, {
        match: (full, name) => {
          if (!/\.jsonl$/i.test(name) || !/[\\/]agent-transcripts[\\/]/i.test(full)) return false
          const stem = name.replace(/\.jsonl$/i, '')
          return P.basename(P.dirname(full)) === stem
        },
      }),
    },
    {
      id: 'gemini',
      label: 'Gemini CLI',
      notes: '~/.gemini/history/session-*.json',
      roots: [j(home, '.gemini', 'history')],
      collect: (root) => collectFiles(root, {
        match: (_full, name) => /^session-.+\.json$/i.test(name),
        validate: async (full) => {
          // Upstream only accepts JSON objects with a messages array.
          const value = await readJsonHead(full)
          return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.messages))
        },
      }),
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      notes: '~/.gemini/antigravity*/brain/<id> + conversations/<id>.(db|pb)',
      roots: [
        j(home, '.gemini', 'antigravity'),
        j(home, '.gemini', 'antigravity-cli'),
        j(home, '.gemini', 'antigravity-ide'),
      ],
      async collect(root) {
        const out = []
        const brainDir = P.join(root, 'brain')
        const entries = await readdirOrNull(brainDir)
        for (const entry of entries || []) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue
          const dir = P.join(brainDir, entry.name)
          const transcript = P.join(dir, '.system_generated', 'logs', 'transcript.jsonl')
          if (!(await lstatOrNull(transcript))) continue
          const paths = [dir]
          for (const ext of ['.db', '.pb']) {
            const conv = P.join(root, 'conversations', entry.name + ext)
            if (await lstatOrNull(conv)) paths.push(conv)
          }
          const annotation = P.join(root, 'annotations', entry.name + '.pbtxt')
          if (await lstatOrNull(annotation)) paths.push(annotation)
          out.push({
            kind: 'session',
            role: 'main',
            paths,
            primary: dir,
            root,
            isDir: true,
            sessionId: entry.name,
          })
        }
        return out
      },
    },
    {
      id: 'reasonix',
      label: 'Reasonix',
      notes: '~/.reasonix/sessions 与 %APPDATA%\\reasonix（CLI 仅 desktop-*；共享 .titles.json 索引）',
      roots: [
        j(home, '.reasonix', 'sessions'),
        ...(env.APPDATA ? [j(env.APPDATA, 'reasonix')] : []),
      ],
      collect: (root) => collectFiles(root, {
        match: (full, name) => {
          if (!/\.jsonl$/i.test(name)) return false
          // Upstream excludes WAL/sidecar streams from session discovery.
          if (/\.(events|conflicts|guardian)\.jsonl$/i.test(name)) return false
          // Upstream filters subagent rollouts out entirely.
          if (/^subagent-/i.test(name)) return false
          // Desktop root: projects/<slug>/sessions/*.jsonl; CLI root: desktop-*.jsonl only.
          if (/projects[\\/][^\\/]+[\\/]sessions[\\/]/i.test(full)) return true
          return /^desktop-/i.test(name)
        },
        // Directory-level .titles.json is a shared index -> excluded by default.
        indexed: true,
        bundle: async (full, name) => {
          const stem = name.replace(/\.jsonl$/i, '')
          return [
            `${full}.meta`,
            path.join(path.dirname(full), stem + '.meta.json'),
          ]
        },
      }),
    },
    {
      id: 'opencode',
      label: 'opencode',
      notes: '~/.local/share/opencode/opencode.db（共享库，只报告）',
      roots: [j(home, '.local', 'share', 'opencode', 'opencode.db')],
      collect: (root) => collectDb(root),
    },
    {
      id: 'mimocode',
      label: 'MiMo Code',
      notes: '~/.local/share/mimocode/mimocode.db（共享库，只报告）',
      roots: [j(home, '.local', 'share', 'mimocode', 'mimocode.db')],
      collect: (root) => collectDb(root),
    },
    {
      id: 'kilocode',
      label: 'Kilo Code',
      notes: '~/.local/share/kilo/kilo.db（共享库，只报告）',
      roots: [j(home, '.local', 'share', 'kilo', 'kilo.db')],
      collect: (root) => collectDb(root),
    },
    {
      id: 'zcode',
      label: 'ZCode',
      notes: '~/.zcode/cli/db/db.sqlite + <dataBaseDir>/.zcode/v2/tasks-index.sqlite（共享库，库内可删）',
      roots: [
        j(home, '.zcode', 'cli', 'db', 'db.sqlite'),
        // v2 任务台账（新版 ZCode 的会话列表来源）；dataBaseDir 可能不在 home 下
        ...zcodeV2TaskDbFiles(home, env),
      ],
      collect: (root) => collectDb(root),
    },
    {
      id: 'grokbuild',
      label: 'Grok Build',
      notes: '${GROK_HOME:-~/.grok}/{sessions,archived_sessions}/<id>/（summary.json + chat_history.jsonl）',
      roots: [j(grokHome, 'sessions'), j(grokHome, 'archived_sessions')],
      collect: (root) => collectDirs(root, {
        marker: (_dir, names) => hasName(names, 'summary.json') && hasName(names, 'chat_history.jsonl'),
        archived: /archived_sessions/i.test(root),
      }),
    },
    {
      id: 'openclaw',
      label: 'OpenClaw',
      notes: '~/.openclaw/agents/**/sessions/*.jsonl',
      roots: [j(home, '.openclaw', 'agents')],
      collect: (root) => collectFiles(root, {
        match: (full, name) => /\.jsonl$/i.test(name) && /[\\/]sessions[\\/]/i.test(full),
        indexed: true,
        validate: async (full) => {
          // Upstream requires session/message records before claiming a jsonl.
          const records = await readHeadJsonl(full)
          return records.some((r) => r && typeof r === 'object' && (r.type === 'session' || r.type === 'message'))
        },
      }),
    },
    {
      id: 'pi',
      label: 'Pi Coding Agent',
      notes: '~/.pi/agent/sessions/**/*.jsonl',
      roots: [j(home, '.pi', 'agent', 'sessions')],
      collect: (root) => collectFiles(root, {
        match: (_full, name) => /\.jsonl$/i.test(name),
        validate: async (full) => {
          const records = await readHeadJsonl(full)
          return records.some((r) => r && r.type === 'session' && typeof r.version === 'number')
        },
      }),
    },
    {
      id: 'omp',
      label: 'oh-my-pi',
      notes: '~/.omp/agent/sessions/**/*.jsonl',
      roots: [j(home, '.omp', 'agent', 'sessions')],
      collect: (root) => collectFiles(root, {
        match: (_full, name) => /\.jsonl$/i.test(name),
        validate: async (full) => {
          const records = await readHeadJsonl(full)
          return records.some((r) => r && r.type === 'session'
            && (typeof r.version === 'number' || typeof r.id === 'string'))
        },
      }),
    },
    {
      id: 'hermes',
      label: 'Hermes',
      notes: '~/.hermes/state.db + 回退 *.jsonl（Windows 另扫 LOCALAPPDATA）',
      roots: [
        j(env.LOCALAPPDATA || j(home, 'AppData', 'Local'), 'hermes'),
        j(home, '.hermes'),
      ],
      async collect(root) {
        const out = []
        out.push(...await collectDb(P.join(root, 'state.db')))
        out.push(...await collectFiles(root, {
          match: (_full, name) => /\.jsonl$/i.test(name),
          roleOf: () => 'legacy',
          validate: async (full) => {
            // Upstream JSONL fallback requires user/session/message records.
            const records = await readHeadJsonl(full)
            return records.some((r) => r && typeof r === 'object'
              && (r.role === 'user' || r.type === 'session' || r.type === 'message'))
          },
        }))
        return out
      },
    },
    {
      id: 'kimi',
      label: 'Kimi CLI / Kimi Code',
      notes: '~/.kimi/sessions 与 ~/.kimi-code/sessions（wire.jsonl + state.json）',
      roots: [j(home, '.kimi', 'sessions'), j(home, '.kimi-code', 'sessions')],
      collect: (root) => collectDirs(root, {
        marker: async (dir, names) => {
          if (names.has('wire.jsonl')) return true
          if (!names.has('agents')) return false
          return Boolean(await lstatOrNull(P.join(dir, 'agents', 'main', 'wire.jsonl')))
        },
      }),
    },
    {
      id: 'qoder',
      label: 'Qoder CLI',
      notes: '~/.qoder/projects 与 ~/.qoder-cn/projects（subagents 视为子代理）',
      roots: [j(home, '.qoder', 'projects'), j(home, '.qoder-cn', 'projects')],
      collect: (root) => collectFiles(root, {
        match: (_full, name) => /\.jsonl$/i.test(name),
        roleOf: (full) => (/[\\/]subagents[\\/]/i.test(full) ? 'subagent' : 'main'),
      }),
    },
    {
      id: 'chatgpt',
      label: 'ChatGPT',
      notes: '无默认根；官方导出 conversations.json 只能用 import 工具处理',
      roots: [],
      collect: async () => [],
    },
    {
      id: 'workbuddy',
      label: 'WorkBuddy',
      notes: '~/.workbuddy/projects 与 ~/.workbuddy-ai/projects；索引在 ~/.workbuddy/workbuddy.db，清理正文时同步删行',
      roots: [j(home, '.workbuddy', 'projects'), j(home, '.workbuddy-ai', 'projects')],
      collect: (root) => collectFiles(root, { match: (_full, name) => /\.jsonl$/i.test(name) }),
    },
    {
      id: 'qwen',
      label: 'Qwen Work CN',
      notes: '~/.qwenworkcn/projects/**/*.jsonl',
      roots: [j(home, '.qwenworkcn', 'projects')],
      collect: (root) => collectFiles(root, { match: (_full, name) => /\.jsonl$/i.test(name) }),
    },
    {
      id: 'codebuddy',
      label: 'CodeBuddy',
      notes: '~/.codebuddy/projects/**/*.jsonl + 同名 .meta.json',
      roots: [j(home, '.codebuddy', 'projects')],
      collect: (root) => collectFiles(root, {
        match: (_full, name) => /\.jsonl$/i.test(name),
        roleOf: (full, name) => (/^agent-/i.test(name) || /[\\/]subagents[\\/]/i.test(full) ? 'subagent' : 'main'),
        bundle: async (full) => {
          const meta = full.replace(/\.jsonl$/i, '.meta.json')
          return (await lstatOrNull(meta)) ? [meta] : []
        },
      }),
    },
    {
      id: 'continue',
      label: 'Continue',
      notes: '${CONTINUE_GLOBAL_DIR:-~/.continue}/sessions/*.json',
      roots: [continueSessionsDir(home, env)],
      collect: (root) => collectFiles(root, {
        match: (_full, name) => /\.json$/i.test(name) && name.toLowerCase() !== 'sessions.json',
        indexed: true,
        validate: async (full) => {
          // Upstream signature: Continue session objects start with sessionId + history.
          const head = await readHeadText(full)
          return Boolean(head && /"sessionId"\s*:/.test(head) && /"history"\s*:/.test(head))
        },
      }),
    },
    {
      id: 'cline',
      label: 'Cline',
      notes: '现代 sessions/<id>/<id>.messages.json；旧版 VS Code globalStorage/tasks/<id>',
      roots: [
        clineSessionsDir(home, env),
        ...clineLegacyStorageDirs(home, env),
      ],
      async collect(root) {
        const out = []
        const modern = await collectDirs(root, {
          marker: (dir, names) => names.has(P.basename(dir) + '.messages.json'),
          indexed: true,
          bundle: async (dir) => {
            const id = P.basename(dir)
            const companions = []
            for (const name of [`${id}.json`, `${id}.compaction.json`]) {
              const file = P.join(dir, name)
              if (await lstatOrNull(file)) companions.push(file)
            }
            return companions
          },
        })
        out.push(...modern)
        const legacy = await collectDirs(root, {
          marker: (_dir, names) => names.has('api_conversation_history.json'),
          indexed: true,
        })
        out.push(...legacy)
        for (const dbFile of [clineDbDir(home, env), P.join(root, 'db', 'sessions.db'), P.join(root, '..', 'db', 'sessions.db')]) {
          for (const artifact of await collectDb(dbFile)) {
            const key = P.resolve(String(artifact.primary))
            if (seenDbPrimaries.has(key)) continue
            seenDbPrimaries.add(key)
            out.push(artifact)
          }
        }
        return out
      },
    },
    {
      id: 'goose',
      label: 'Goose',
      notes: 'sessions/sessions.db（共享库，只报告）',
      roots: [gooseSessionsDir(home, env)],
      collect: (root) => collectDb(P.join(root, 'sessions.db')),
    },
    {
      id: 'dsh',
      label: 'DSH',
      notes: '${DSH_HOME:-~/.dsh}/sessions（Windows 桌面端另有 %APPDATA%\\dsh-desktop\\harness\\sessions）',
      roots: [
        j(dshHome, 'sessions'),
        // DSH desktop app keeps sessions under its own harness dir (upstream docs,
        // USAGE.md). Only when DSH_HOME is not explicitly overridden.
        ...(env.APPDATA && !env.DSH_HOME
          ? [j(env.APPDATA, 'dsh-desktop', 'harness', 'sessions')]
          : []),
      ],
      async collect(root) {
        const dirs = await collectDirs(root, {
          marker: (_dir, names) => [...names].some((name) => /^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/i.test(name)),
        })
        // Upstream splits dsh (V0–V3) and dsh4 (V4+) by log generation. Same
        // physical root, so this cleaner keeps one source and tags the
        // generation for display parity instead of duplicating the root.
        for (const artifact of dirs) {
          const entries = await readdirOrNull(artifact.primary)
          const logName = (entries || []).map((e) => e.name)
            .find((name) => /^session(?:\.v([1-9]\d*))?\.jsonl(?:\.zstd)?$/i.test(name))
          if (logName) {
            const version = Number((logName.match(/^session(?:\.v([1-9]\d*))?\.jsonl/i) || [])[1] || 0)
            artifact.generation = version >= 4 ? 'dsh4' : 'dsh'
          }
        }
        return dirs
      },
    },
    {
      id: 'zed',
      label: 'Zed',
      notes: 'threads/threads.db（共享库，只报告）',
      roots: [zedThreadsDir(home, env)],
      collect: (root) => collectDb(P.join(root, 'threads.db')),
    },
    {
      id: 'crush',
      label: 'Crush',
      notes: '用户级 projects.json → <project>/.crush/crush.db（只报告）',
      roots: [crushUserDataDir(home, env)],
      async collect(root) {
        const out = []
        const registry = P.join(root, 'projects.json')
        if (await lstatOrNull(registry)) {
          try {
            const doc = JSON.parse(await fsp.readFile(registry, 'utf8'))
            for (const project of (doc && Array.isArray(doc.projects) ? doc.projects : [])) {
              const dataDir = typeof project?.data_dir === 'string' && isAbsoluteLike(project.data_dir)
                ? project.data_dir
                : null
              const projectPath = typeof project?.path === 'string' && isAbsoluteLike(project.path)
                ? project.path
                : null
              const db = dataDir ? P.join(dataDir, 'crush.db')
                : projectPath ? P.join(projectPath, '.crush', 'crush.db')
                  : null
              if (db) out.push(...await collectDb(db))
            }
          } catch {
            // Corrupt registry: report nothing rather than guessing project paths.
          }
        }
        // Upstream also probes DSH-known workspaces for <ws>/.crush/crush.db.
        for (const workspace of await readDshWorkspacePaths(home, env)) {
          out.push(...await collectDb(P.join(workspace, '.crush', 'crush.db')))
        }
        return out
      },
    },
    {
      id: 'teleagent',
      label: 'TeleAgent',
      notes: 'TELEAGENT_HOME > XDG_DATA_HOME/TeleAgent > ~/.local/share/TeleAgent；users/<account>/teleagent.db（只报告）',
      roots: [teleagentUsersDir(home, env)],
      async collect(root) {
        // 单账户故障隔离（对齐上游 0.26.9 的发现层语义）：某账户的库损坏/缺失只影响
        // 该账户自己的条目——collectDb 只 stat 不打开库，坏库不会抛错拖垮同目录其他
        // 账户；readdirOrNull 失败时返回 null，整个来源按「无会话」上报。
        const out = []
        out.push(...await collectDb(P.join(root, 'teleagent.db')))
        const accounts = await readdirOrNull(root)
        for (const account of accounts || []) {
          if (!account.isDirectory() || account.isSymbolicLink()) continue
          out.push(...await collectDb(P.join(root, account.name, 'teleagent.db')))
        }
        return out
      },
    },
    {
      id: 'trae',
      label: 'TRAE CN',
      // TRAE 宝父项的专属图标（assistant 盒子脸），不用 TRAE CN 本体的图标
      baoIcon: 'trae-bao',
      notes: 'state.vscdb（含 TRAE 宝/solo-lite 会话元数据）+ ModularData/ai-agent 加密会话库与快照 + toolcall 输出',
      roots: traeUserRoots(env),
      async collect(root) {
        const out = await collectVscodeStateDbs(root)
        // Trae 新版把会话正文迁到 <用户数据>\ModularData\ai-agent\：
        //   database.db（SQLCipher v4 加密，非 SQLite）、database.db-wal、snapshot\<会话id>、inbox\<会话id>
        // state.vscdb 里只剩 chatHistoryNeedToBeMigrated 残标。
        // 上游 0.26.10 起对同一路径单列了 trae-cn 来源（只收 database.db 本体）；
        // 这里按清理场景收成超集：WAL 边车 + 快照/inbox 目录，一并进隔离区。
        const userData = path.win32.dirname(root)
        out.push(...await collectTraeAgentData(userData))
        // TRAE 宝（solo-lite）已并入 TRAE CN：它的会话元数据（state.vscdb 的
        // solo-lite-mode-state-map）与工具输出缓存也归入本来源，不再单列。
        // 注意：trae 有 4 个变体 root，collect 会对每个 root 各调一次——
        // 这两项是全局收集（扫全部变体），只做一次，否则 sizeBytes 被 N 倍虚增。
        if (!traeGlobalsDone.value) {
          traeGlobalsDone.value = true
          out.push(...await collectTraeBaoSessions(env))
          out.push(...await collectTraeToolcallOutput(path.win32.join(home, '.trae-cn')))
        }
        return out
      },
    },
    {
      id: 'trae-memory',
      label: 'TRAE CN 会话记忆',
      notes: '~/.trae-cn/memory/projects/<project>/<date>/session_memory_<id>.jsonl（只报告）',
      roots: [path.win32.join(home, '.trae-cn', 'memory')],
      async collect(root) {
        return collectTraeMemory(root)
      },
    },
    {
      id: 'doubao',
      label: 'Doubao',
      notes: 'Doubao/User Data/<profile>/IndexedDB/chrome_doubao-chat*.indexeddb.leveldb（只报告）',
      roots: doubaoUserRoots(home, env),
      async collect(root) {
        const dirs = await findIndexedDbDirs(root)
        const out = []
        for (const dir of dirs) out.push(...await collectDirDb(dir))
        return out
      },
    },
    {
      id: 'vibe',
      label: 'Mistral Vibe',
      notes: '${VIBE_HOME}/logs/session 与 ~/.vibe/logs/session（messages.jsonl + meta.json）',
      roots: vibeUserDirs(home, env),
      collect: (root) => collectDirs(root, {
        marker: (_dir, names) => hasName(names, 'messages.jsonl'),
      }),
    },
    {
      id: 'codearts',
      label: 'CodeArts Desktop',
      notes: '${CODEARTS_HOME}/kernel/sessions 与 ~/.codearts/kernel/sessions（history.jsonl + meta.json）',
      roots: codeartsUserDirs(home, env),
      collect: (root) => collectDirs(root, {
        marker: (_dir, names) => hasName(names, 'history.jsonl'),
      }),
    },
    {
      id: 'copilot-vscode',
      label: 'Copilot VS Code',
      notes: '<Code|Insiders|VSCodium>/User/workspaceStorage/**/chatSessions/*.json',
      roots: vscodeWorkspaceStorageRoots(home, env),
      collect: (root) => collectFiles(root, {
        match: (full, name) => /\.json$/i.test(name) && /[\\/]chatSessions[\\/]/i.test(full),
      }),
    },
    {
      id: 'copilot-cli',
      label: 'Copilot CLI',
      notes: '${COPILOT_HOME:-~/.copilot}/session-state/<id>/events.jsonl',
      roots: [copilotCliRoot(home, env)],
      collect: (root) => collectDirs(root, {
        marker: (_dir, names) => hasName(names, 'events.jsonl'),
      }),
    },
    {
      // openCoWork（旧）与 NextCoWork（新）：两个独立的 SQLite 共享库。
      // schema 与 opencode 家族不同（content+sort_order / parts+ordinal），
      // 未列入 SUPPORTED_DB_SOURCES → 只报告大小，不支持库内按会话删除。
      id: 'opencowork',
      label: 'openCoWork / NextCoWork',
      notes: '~/.open-cowork/data.db（旧）与 ~/.next-cowork/data/nextcowork.db（新）——共享库，只报告',
      roots: [
        j(home, '.open-cowork', 'data.db'),
        j(home, '.next-cowork', 'data', 'nextcowork.db'),
      ],
      collect: (root) => collectDb(root),
    },
    {
      // jcode：每个会话一份完整 JSON 快照（Anthropic 风格块）。同目录的 .bak
      // 备份与 coord.json / req.json 运行状态文件不匹配 session_ 前缀，天然排除。
      id: 'jcode',
      label: 'JCode',
      notes: '~/.jcode/sessions/session_*.json（完整 JSON 快照；.bak 与 coord/req 状态文件不扫）',
      roots: [j(home, '.jcode', 'sessions')],
      collect: (root) => collectFiles(root, {
        match: (_full, name) => /^session_.+\.json$/i.test(name),
        validate: async (full) => {
          const st = await lstatOrNull(full)
          if (!st || !st.isFile()) return false
          // 大快照超过读取上限时头部 JSON 必然截断：目录与文件名前缀已足够特异，直接认领
          if (st.size > 64 * 1024) return true
          const value = await readJsonHead(full, 64 * 1024)
          return Boolean(value && typeof value === 'object' && !Array.isArray(value))
        },
      }),
    },
    {
      // Cherry Studio 的 Agent 把会话写成 Claude Code 同构 JSONL（上游 0.26.8）。
      // 同一条回复随流式追加 3-4 份前缀快照——那是导入层折叠的事，清理按文件算。
      id: 'cherrystudio',
      label: 'Cherry Studio',
      notes: '%APPDATA%\\CherryStudio\\Data\\Agents\\.claude\\projects\\<workspace>\\<sessionId>.jsonl（Claude 同构；subagents 转录跳过）',
      roots: [j(env.APPDATA || j(home, 'AppData', 'Roaming'), 'CherryStudio', 'Data', 'Agents', '.claude', 'projects')],
      collect: (root) => collectFiles(root, {
        match: (full, name) => /\.jsonl$/i.test(name) && !/[\\/]subagents[\\/]/i.test(full),
        validate: async (full) => {
          const records = await readHeadJsonl(full)
          return records.some((r) => r && typeof r.sessionId === 'string')
        },
      }),
    },
  ]

  return sources
}

/** Known log/cache directories, only collected with --include-aux. */
export function createAuxArtifacts({ home = os.homedir(), env = process.env } = {}) {
  const j = (...parts) => path.win32.join(...parts)
  const localAppData = env.LOCALAPPDATA || j(home, 'AppData', 'Local')
  const candidates = [
    { path: j(home, '.zcode', 'cli', 'log'), label: 'ZCode CLI logs', agent: 'zcode' },
    { path: j(home, '.zcode', 'cli', 'rollout'), label: 'ZCode model I/O logs', agent: 'zcode' },
    { path: j(home, '.qoder-cn', 'logs'), label: 'Qoder CN logs', agent: 'qoder' },
    { path: j(home, '.qoder', 'logs'), label: 'Qoder logs', agent: 'qoder' },
    { path: j(home, '.dsh', 'cache'), label: 'DSH cache', agent: 'dsh' },
    { path: j(home, '.claude', 'shell-snapshots'), label: 'Claude shell snapshots', agent: 'claude' },
    { path: j(home, '.claude', 'todos'), label: 'Claude todo snapshots', agent: 'claude' },
    { path: j(home, '.codex', 'log'), label: 'Codex logs', agent: 'codex' },
    { path: j(home, '.local', 'share', 'opencode', 'log'), label: 'opencode logs', agent: 'opencode' },
    // CodeBuddy：运行日志与诊断（diagnostics 常为空，有内容时自动出现）
    { path: j(home, '.codebuddy', 'logs'), label: 'CodeBuddy logs', agent: 'codebuddy' },
    { path: j(home, '.codebuddy', 'diagnostics'), label: 'CodeBuddy diagnostics', agent: 'codebuddy' },
    // Trae：内置浏览器截图缓存、事件缓存（不含 Electron Cache/GPUCache——运行中会锁定，
    // 也不含 ~/.zcode/backup——那是 ZCode 自身备份，绝不清理）
    { path: j(home, '.trae-cn', 'trae-browser-screenshots'), label: 'Trae browser screenshots', agent: 'trae' },
    { path: j(home, '.trae-cn', 'hub_event_cache'), label: 'Trae hub event cache', agent: 'trae' },
    // WorkBuddy：运行日志、配置缓存、追踪、文件树清单、遥测、shell 快照、桌面端日志
    { path: j(home, '.workbuddy', 'logs'), label: 'WorkBuddy logs', agent: 'workbuddy' },
    { path: j(home, '.workbuddy', 'cache'), label: 'WorkBuddy cache', agent: 'workbuddy' },
    { path: j(home, '.workbuddy', 'traces'), label: 'WorkBuddy traces', agent: 'workbuddy' },
    { path: j(home, '.workbuddy', 'file-tree-manifests'), label: 'WorkBuddy file-tree manifests', agent: 'workbuddy' },
    { path: j(home, '.workbuddy', 'pending-telemetry'), label: 'WorkBuddy pending telemetry', agent: 'workbuddy' },
    { path: j(home, '.workbuddy', 'shell-snapshots'), label: 'WorkBuddy shell snapshots', agent: 'workbuddy' },
    { path: j(localAppData, 'WorkBuddy', 'logs'), label: 'WorkBuddy desktop logs', agent: 'workbuddy' },
  ]
  return candidates
}
