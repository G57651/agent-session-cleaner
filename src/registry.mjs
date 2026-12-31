// Source registry: where each agent keeps its session data.
//
// The layout knowledge is adapted from dsh-chat-import (MIT),
// https://github.com/Nwflower/dsh-chat-import — see NOTICE.md.
//
// Each source exposes:
//   roots      default absolute paths (macOS / Windows / Linux)
//   collect()  filesystem artifacts for one root
//
// Collectors are deliberately conservative: they only claim paths that the
// upstream tools use as session transcripts or as their shared database.

import path from 'node:path'
import os from 'node:os'
import { existsSync, promises as fsp } from 'node:fs'
import {
  collectFiles, collectDirs, collectDb, collectDirDb,
  readHeadJsonl, readTailJsonl, readJsonHead, readJsonFull,
  readZstdJsonlHead, codexIdFromName,
} from './collect.mjs'
import { isAbsoluteLike, lstatOrNull, readdirOrNull } from './util.mjs'
import { traeDbHasSessions } from './dbstore.mjs'

function makePathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

function absoluteEnv(value, fallback, platform) {
  const raw = value ? String(value).trim() : ''
  return raw && isAbsoluteLike(raw, platform) ? raw : fallback
}

function vscodeUserRoots(home, env, platform) {
  const names = ['Code', 'Code - Insiders', 'VSCodium']
  const P = makePathApi(platform)
  if (platform === 'win32') {
    const base = env.APPDATA || P.join(home, 'AppData', 'Roaming')
    return names.map((name) => P.join(base, name, 'User'))
  }
  if (platform === 'darwin') {
    return names.map((name) => P.join(home, 'Library', 'Application Support', name, 'User'))
  }
  const base = env.XDG_CONFIG_HOME || P.join(home, '.config')
  return names.map((name) => P.join(base, name, 'User'))
}

function traeUserRoots(home, env, platform) {
  const names = ['Trae', 'Trae CN', 'TRAE SOLO CN', 'TRAE SOLO']
  const P = makePathApi(platform)
  if (platform === 'win32') {
    if (!env.APPDATA) return []
    return names.map((name) => P.join(env.APPDATA, name, 'User'))
  }
  if (platform === 'darwin') {
    return names.map((name) => P.join(home, 'Library', 'Application Support', name, 'User'))
  }
  const base = env.XDG_CONFIG_HOME || P.join(home, '.config')
  return names.map((name) => P.join(base, name, 'User'))
}

function traeCnModularRoots(home, env, platform) {
  const names = ['Trae CN', 'TRAE SOLO CN']
  const P = makePathApi(platform)
  if (platform === 'win32') {
    if (!env.APPDATA) return []
    return names.map((name) => P.join(env.APPDATA, name, 'ModularData', 'ai-agent'))
  }
  if (platform === 'darwin') {
    return names.map((name) => P.join(home, 'Library', 'Application Support', name, 'ModularData', 'ai-agent'))
  }
  const base = env.XDG_CONFIG_HOME || P.join(home, '.config')
  return names.map((name) => P.join(base, name, 'ModularData', 'ai-agent'))
}

function gooseSessionsDir(home, env, platform) {
  const P = makePathApi(platform)
  const root = env.GOOSE_PATH_ROOT
  if (root && isAbsoluteLike(root, platform)) return P.join(root, 'data', 'sessions')
  if (platform === 'win32' && env.APPDATA) return P.join(env.APPDATA, 'Block', 'goose', 'data', 'sessions')
  if (platform === 'darwin') return P.join(home, 'Library', 'Application Support', 'Block', 'goose', 'sessions')
  return P.join(home, '.local', 'share', 'goose', 'sessions')
}

function zedThreadsDir(home, env, platform) {
  const P = makePathApi(platform)
  if (platform === 'win32' && env.LOCALAPPDATA) return P.join(env.LOCALAPPDATA, 'Zed', 'threads')
  if (platform === 'darwin') return P.join(home, 'Library', 'Application Support', 'Zed', 'threads')
  const xdg = env.XDG_DATA_HOME
  if (xdg && isAbsoluteLike(xdg, platform)) return P.join(xdg, 'zed', 'threads')
  return P.join(home, '.local', 'share', 'zed', 'threads')
}

function clineSessionsDir(home, env, platform) {
  const P = makePathApi(platform)
  const clineDir = absoluteEnv(env.CLINE_DIR, P.join(home, '.cline'), platform)
  const dataDir = absoluteEnv(env.CLINE_DATA_DIR, P.join(clineDir, 'data'), platform)
  return absoluteEnv(env.CLINE_SESSION_DATA_DIR, P.join(dataDir, 'sessions'), platform)
}

function clineDbDir(home, env, platform) {
  const P = makePathApi(platform)
  if (env.CLINE_DB_DATA_DIR && isAbsoluteLike(env.CLINE_DB_DATA_DIR, platform)) {
    return P.join(env.CLINE_DB_DATA_DIR, 'sessions.db')
  }
  // Upstream layout: <dataDir>/db/sessions.db, while transcripts live in <dataDir>/sessions.
  return P.join(clineSessionsDir(home, env, platform), '..', 'db', 'sessions.db')
}

function clineLegacyStorageDirs(home, env, platform) {
  const P = makePathApi(platform)
  const override = env.CLINE_LEGACY_GLOBAL_STORAGE_DIR || env.CLINE_VSCODE_GLOBAL_STORAGE_DIR
  if (override) return [String(override)]
  return vscodeUserRoots(home, env, platform).map((user) => P.join(user, 'globalStorage', 'saoudrizwan.claude-dev'))
}

/** Cherry Studio 应用目录（Windows APPDATA / macOS Library / Linux XDG 或 .config）。 */
function cherryStudioAppDirs(home, env, platform) {
  const P = makePathApi(platform)
  if (platform === 'win32') {
    const base = env.APPDATA || P.join(home, 'AppData', 'Roaming')
    return [P.join(base, 'CherryStudio')]
  }
  if (platform === 'darwin') {
    return [P.join(home, 'Library', 'Application Support', 'CherryStudio')]
  }
  const base = env.XDG_CONFIG_HOME && isAbsoluteLike(env.XDG_CONFIG_HOME, platform)
    ? env.XDG_CONFIG_HOME
    : P.join(home, '.config')
  return [P.join(base, 'CherryStudio')]
}

/** openCoWork / NextCoWork 的库文件候选（上游 DB_CANDIDATES 同形）。 */
function opencoworkDbCandidates(home, env, platform) {
  const P = makePathApi(platform)
  return [
    P.join(home, '.open-cowork', 'data.db'),
    P.join(home, '.next-cowork', 'data', 'nextcowork.db'),
    P.join(home, '.next-cowork', 'nextcowork.db'),
  ]
}

function doubaoUserRoots(home, env, platform) {
  const P = makePathApi(platform)
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || P.join(home, 'AppData', 'Local')
    return [P.join(local, 'Doubao', 'User Data')]
  }
  if (platform === 'darwin') return [P.join(home, 'Library', 'Application Support', 'Doubao')]
  return [P.join(home, '.config', 'Doubao')]
}

function crushUserDataDir(home, env, platform) {
  const P = makePathApi(platform)
  const override = env.CRUSH_GLOBAL_DATA
  if (override && isAbsoluteLike(override, platform)) return override
  if (platform === 'win32' && env.LOCALAPPDATA) return P.join(env.LOCALAPPDATA, 'crush')
  if (env.XDG_DATA_HOME && isAbsoluteLike(env.XDG_DATA_HOME, platform)) return P.join(env.XDG_DATA_HOME, 'crush')
  return P.join(home, '.local', 'share', 'crush')
}

function vscodeWorkspaceStorageRoots(home, env, platform) {
  const P = makePathApi(platform)
  if (env.COPILOT_VSCODE_STORAGE_DIR && isAbsoluteLike(env.COPILOT_VSCODE_STORAGE_DIR, platform)) {
    return [String(env.COPILOT_VSCODE_STORAGE_DIR)]
  }
  return vscodeUserRoots(home, env, platform).map((user) => P.join(user, 'workspaceStorage'))
}

function copilotCliRoot(home, env, platform) {
  const P = makePathApi(platform)
  const homeDir = absoluteEnv(env.COPILOT_HOME, P.join(home, '.copilot'), platform)
  return P.join(homeDir, 'session-state')
}

function continueSessionsDir(home, env, platform) {
  const P = makePathApi(platform)
  const globalDir = absoluteEnv(env.CONTINUE_GLOBAL_DIR, P.join(home, '.continue'), platform)
  return P.join(globalDir, 'sessions')
}

/** TeleAgent 数据根：TELEAGENT_HOME > XDG_DATA_HOME/TeleAgent > ~/.local/share/TeleAgent
 *  （与上游 0.26.9 的路径解析同口径：环境变量仅认绝对路径）。 */
function teleagentUsersDir(home, env, platform) {
  const P = makePathApi(platform)
  const override = env.TELEAGENT_HOME
  if (override && isAbsoluteLike(override, platform)) return P.join(override, 'users')
  if (env.XDG_DATA_HOME && isAbsoluteLike(env.XDG_DATA_HOME, platform)) {
    return P.join(env.XDG_DATA_HOME, 'TeleAgent', 'users')
  }
  return P.join(home, '.local', 'share', 'TeleAgent', 'users')
}

function vibeUserDirs(home, env, platform) {
  const P = makePathApi(platform)
  const dirs = [P.join(home, '.vibe', 'logs', 'session')]
  if (env.VIBE_HOME && isAbsoluteLike(env.VIBE_HOME, platform)) {
    dirs.unshift(P.join(env.VIBE_HOME, 'logs', 'session'))
  }
  return dirs
}

function codeartsUserDirs(home, env, platform) {
  const P = makePathApi(platform)
  const dirs = [P.join(home, '.codearts', 'kernel', 'sessions')]
  if (env.CODEARTS_HOME && isAbsoluteLike(env.CODEARTS_HOME, platform)) {
    dirs.unshift(P.join(env.CODEARTS_HOME, 'kernel', 'sessions'))
  }
  return dirs
}

function hasName(names, ...candidates) {
  return candidates.some((name) => names.has(name))
}

/** DSH-known workspace paths: DSH 0.4 的 $DSH_HOME/storages/workspace.json 与旧版
 *  $DSH_HOME/profiles/<profile>/storages/workspace.json（上游 0.27.0 口径）。 */
export async function readWorkspacePaths(home, env, platform = process.platform) {
  const P = makePathApi(platform)
  const base = absoluteEnv(env.DSH_HOME, P.join(home, '.dsh'), platform)
  const hints = new Set()
  const collect = (node, depth = 0) => {
    if (depth > 4 || !node) return
    if (typeof node === 'string') {
      if (isAbsoluteLike(node, platform) && !/^file:/i.test(node)) hints.add(node)
      return
    }
    if (Array.isArray(node)) {
      node.forEach((item) => collect(item, depth + 1))
      return
    }
    if (typeof node === 'object') Object.values(node).forEach((item) => collect(item, depth + 1))
  }
  try {
    collect(JSON.parse(await fsp.readFile(P.join(base, 'storages', 'workspace.json'), 'utf8')))
  } catch { /* 0.4 存储域缺失/损坏：继续看旧版 profiles */ }
  try {
    const profilesDir = P.join(base, 'profiles')
    const profiles = await fsp.readdir(profilesDir, { withFileTypes: true })
    for (const profile of profiles) {
      if (!profile.isDirectory() || profile.isSymbolicLink()) continue
      const file = P.join(profilesDir, profile.name, 'storages', 'workspace.json')
      try {
        collect(JSON.parse(await fsp.readFile(file, 'utf8')))
      } catch { /* single profile missing/corrupt: skip */ }
    }
  } catch { /* no profiles root */ }
  return [...hints]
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
        // A LevelDB directory without content files is not a reportable store.
        const names = new Set((await readdirOrNull(full) || []).map((e) => e.name))
        const hasContent = names.has('CURRENT')
          || [...names].some((n) => /^MANIFEST-\d+$/.test(n) || /\.ldb$|\.log$/i.test(n))
        if (hasContent) out.push(full)
        continue
      }
      await visit(full, depth + 1)
    }
  }
  await visit(root, 0)
  return out
}

/** Trae（VS Code 系）的 state.vscdb：globalStorage/、User/ 直下、workspaceStorage/
 *  直下与各工作区目录下的库（上游 listTraeDatabases 同口径的四处落点）。
 *  只有库里确实有 AI 会话数据才认领（上游 scanTraeDatabase 同口径）：workspaceStorage
 *  下大多数 state.vscdb 属于从没开过 AI 对话的工作区，只是编辑器自己的状态存储——
 *  整库搬走不会清掉任何会话，只会白白重置编辑器状态。 */
async function collectVscodeStateDbs(userRoot) {
  const out = []
  const candidates = [
    path.join(userRoot, 'globalStorage', 'state.vscdb'),
    path.join(userRoot, 'state.vscdb'),
    path.join(userRoot, 'workspaceStorage', 'state.vscdb'),
  ]
  const workspaces = await readdirOrNull(path.join(userRoot, 'workspaceStorage'))
  for (const workspace of workspaces || []) {
    if (!workspace.isDirectory() || workspace.isSymbolicLink()) continue
    candidates.push(path.join(userRoot, 'workspaceStorage', workspace.name, 'state.vscdb'))
  }
  const seen = new Set()
  for (const file of candidates) {
    if (!(await lstatOrNull(file))) continue
    // 同一个库可能经符号链接的应用根 / 硬链接出现在多个落点：按真实路径去重，
    // 否则同一个库会列出两条、重复计量、同批清理时第二次搬移必然 ENOENT。
    const real = await fsp.realpath(file).catch(() => path.resolve(file))
    if (seen.has(real)) continue
    seen.add(real)
    if (!(await traeDbHasSessions(file))) continue
    out.push(...await collectDb(file))
  }
  return out
}

/** Codex rollout 的标准文件名：rollout-<YYYY-MM-DDThh-mm-ss>-<uuid>[ _<pageId>].jsonl[.zst]。
 *  解不出内容的归档只在文件名符合这个形状时按文件名认领。 */
const CODEX_ROLLOUT_NAME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/** Codex rollout 首部的 session_meta（格式签名：明文与压缩归档共用这一份判定）。
 *  没有 session_meta → null（不是 rollout）。subagent：'thread_source=subagent' /
 *  'source.subagent'（上游 codexSubagentMarker 同口径），主会话为 null。 */
function codexSessionMeta(records) {
  const meta = records.find((r) => r && r.type === 'session_meta' && r.payload && typeof r.payload === 'object')
  if (!meta) return null
  const payload = meta.payload
  const subagent = payload.thread_source === 'subagent'
    ? 'thread_source=subagent'
    : (payload.source && typeof payload.source === 'object' && payload.source.subagent ? 'source.subagent' : null)
  return { meta, subagent }
}

/** 文件名内嵌的页创建时间（rollout-YYYY-MM-DDThh-mm-ss-…）→ 可比较字符串；取不到 ''。
 *  取文件名时两种分隔符都认：目录名里也可能有 UUID，整条路径去匹配会认错。 */
function codexNameTimestamp(file) {
  const match = fileNameOf(file).match(/rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-/)
  return match ? match[1] : ''
}

function fileNameOf(file) {
  return String(file).split(/[\\/]/).pop() || ''
}

/** 同一页的明文 / 压缩形态（a.jsonl 与 a.jsonl.zst）共用身份键。 */
function codexPageIdentity(file) {
  return String(file).replaceAll('\\', '/').replace(/\.zst$/i, '').toLowerCase()
}

/** Codex 分页 rollout（0.154+）：同一 thread 的各页共享文件名前缀
 *  rollout-<时间戳>-<threadId>，后续页带 _<pageId> 后缀；文件名里第一个 UUID =
 *  thread id（上游 groupCodexThreads 同口径，另一条 thread 的 UUID 不会恰好以本
 *  thread 的 UUID 开头）。一条链合并成**一个**工件：paths = 全部分页（页序：
 *  文件名时间戳 → mtime → 文件名），paths[0] = 首页即 primary。清理一个会话必须
 *  整链一起搬走——只搬其中几页，残留的分页会在下一次扫描里变成一条"缺首页"的
 *  会话。同一页的 .jsonl / .jsonl.zst 两种形态（Codex 归档的过渡态）上游只留
 *  较新的一份；这里两份都进 paths（都得清理），较新的作 primary。
 *  transcriptFiles：每页只列较新的那一份形态——两份内容相同，记录只读一份
 *  （否则预览里同一页的消息会出现两次）。文件名不含 UUID 的 rollout（测试夹具 /
 *  用户改名的副本）按"同一页的两种形态"归并，不同文件各自成链。 */
async function groupCodexPages(artifacts) {
  const slots = []
  const byThread = new Map()
  for (const artifact of artifacts) {
    const threadId = codexIdFromName(artifact.primary)
    const key = threadId ? `thread\0${artifact.root}\0${threadId}` : `page\0${artifact.root}\0${codexPageIdentity(artifact.primary)}`
    let pages = byThread.get(key)
    if (!pages) {
      pages = []
      byThread.set(key, pages)
      slots.push(pages)
    }
    pages.push(artifact)
  }
  const out = []
  for (const pages of slots) {
    if (pages.length === 1) {
      out.push(pages[0])
      continue
    }
    const mtime = new Map()
    for (const page of pages) mtime.set(page.primary, (await lstatOrNull(page.primary))?.mtimeMs ?? 0)
    // 先按"页"归并（同一页的明文 / 压缩形态是一页的两份落盘），组内较新的在前；
    // 再按页序排页。两级各自比较，不做逐对特判——比较器必须满足传递性。
    const byPage = new Map()
    for (const page of pages) {
      const identity = codexPageIdentity(page.primary)
      const forms = byPage.get(identity) || []
      forms.push(page)
      byPage.set(identity, forms)
    }
    const pageGroups = [...byPage.values()]
    // 同一页的两种形态 mtime 相同（同一刻写出的副本）时按路径定序，primary 不随
    // readdir 顺序抖动。
    for (const forms of pageGroups) {
      forms.sort((a, b) => mtime.get(b.primary) - mtime.get(a.primary)
        || (a.primary < b.primary ? -1 : a.primary > b.primary ? 1 : 0))
    }
    pageGroups.sort((a, b) => {
      const leadA = a[0].primary
      const leadB = b[0].primary
      const timeA = codexNameTimestamp(leadA)
      const timeB = codexNameTimestamp(leadB)
      if (timeA !== timeB) return timeA < timeB ? -1 : 1
      const diff = mtime.get(leadA) - mtime.get(leadB)
      if (diff !== 0) return diff
      return leadA < leadB ? -1 : leadA > leadB ? 1 : 0
    })
    const [first, ...rest] = pageGroups.flat()
    const paths = [...first.paths]
    for (const page of rest) {
      for (const file of page.paths) if (!paths.includes(file)) paths.push(file)
    }
    out.push({ ...first, paths, transcriptFiles: pageGroups.map((forms) => forms[0].primary) })
  }
  return out
}

/** Codex 工件的稳定身份 = 首页去掉 .zst 的路径。primary 取的是较新的形态，Codex 把
 *  rollout 压缩归档后它会从 .jsonl 变成 .jsonl.zst——id（受保护标记、日志关联都按它
 *  存）不能跟着变。单页工件同理：明文与压缩形态共用一个 id。 */
function withCodexIdentity(artifact) {
  return { ...artifact, identity: artifact.primary.replace(/\.zst$/i, '') }
}

/** Qwen 的同会话双 slug 副本：一次会话会同时落在 `-sessions-<hash>-mnt` 与
 *  workspace slug 两个目录下（sessionId 相同）。上游按 sessionId 去重只留 mtime
 *  最新的一条；清理工具则必须把几份一起搬走——只清一份，另一份还在，复扫时
 *  同一条会话又冒出来。合并成一个工件：较新的副本作 primary（标题 / cwd 取自它），
 *  paths = 全部副本，transcriptFiles 只有 primary 那一份（几份内容相同，记录只读
 *  一份，否则预览里每条消息都会出现两次）。
 *  sessionIdOf：文件 → 首条记录里的 sessionId（没有则文件名主干）。 */
async function groupQwenCopies(artifacts, sessionIdOf) {
  const slots = []
  const bySession = new Map()
  for (const artifact of artifacts) {
    const sessionId = sessionIdOf.get(artifact.primary) || artifact.sessionId
    let copies = bySession.get(sessionId)
    if (!copies) {
      copies = []
      bySession.set(sessionId, copies)
      slots.push(copies)
    }
    copies.push(artifact)
  }
  const out = []
  for (const copies of slots) {
    if (copies.length === 1) {
      out.push(copies[0])
      continue
    }
    const keyed = await Promise.all(copies.map(async (copy) => ({
      copy,
      mtime: (await lstatOrNull(copy.primary))?.mtimeMs ?? 0,
    })))
    // 较新的副本在前；mtime 相同再按路径定序（readdir 的顺序不保证，结果不能随它抖动）。
    keyed.sort((a, b) => b.mtime - a.mtime || (a.copy.primary < b.copy.primary ? -1 : a.copy.primary > b.copy.primary ? 1 : 0))
    const [first, ...rest] = keyed.map((entry) => entry.copy)
    const paths = [...first.paths]
    for (const copy of rest) {
      for (const file of copy.paths) if (!paths.includes(file)) paths.push(file)
    }
    out.push({ ...first, paths, transcriptFiles: [first.primary] })
  }
  return out
}

export function createSources({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  const P = makePathApi(platform)
  const j = (...parts) => P.join(...parts)
  const dshHome = absoluteEnv(env.DSH_HOME, j(home, '.dsh'), platform)
  const grokHome = absoluteEnv(env.GROK_HOME, j(home, '.grok'), platform)
  // 上游 guide：codex 路径为 ~/.codex 或 $CODEX_HOME（空白串与相对路径一律回退）。
  const codexHome = absoluteEnv(env.CODEX_HOME, j(home, '.codex'), platform)
  const claude3pRoot = env.LOCALAPPDATA && platform === 'win32'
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
          // the parent, so both ends are checked). Subagent transcripts carry
          // the parent's sessionId, so they bypass this rule.
          validate: async (full, name) => {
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
      notes: 'rollout JSONL 或 .jsonl.zst（~/.codex 或 $CODEX_HOME；首部须有 session_meta）；同一 thread 的分页合并为一个会话；subagent rollout 归为子代理',
      roots: [j(codexHome, 'sessions'), j(codexHome, 'archived_sessions')],
      collect: async (root) => {
        // 子代理 rollout（thread_source=subagent / source.subagent）不是独立会话，但
        // 它的文件照样占磁盘：与 Claude 的 agent-*.jsonl 同样的处理——标成 subagent
        // 角色，默认不列出，勾选「包含子代理」后可选可清。此前直接跳过，这些文件在
        // 界面上永远看不见、也永远清不掉。
        const subagentFiles = new Set()
        const claim = (full, found) => {
          if (!found) return false
          if (found.subagent) subagentFiles.add(full)
          return true
        }
        const files = await collectFiles(root, {
          match: (_full, name) => /\.jsonl(?:\.zst)?$/i.test(name),
          archived: /archived_sessions/i.test(root),
          indexed: true,
          // 明文与压缩归档同一判定（上游同口径：都读 256KB 头部）：首部必须有
          // session_meta。两种形态都在"一个记录都解不出"（损坏 / 截断 / 首行超长）时
          // 退回 rollout- 文件名规则——只让压缩形态兜底的话，明文与其 .zst 并存的
          // 那一页会只搬走 .zst、把读不出头的明文留在原地且界面上看不见。上游是
          // 导入工具，读不出就跳过；清理工具不能因为读不出内容就让真实归档消失。
          validate: async (full, name) => {
            const records = /\.zst$/i.test(name)
              ? await readZstdJsonlHead(full)
              : await readHeadJsonl(full, 256 * 1024)
            // 兜底只认标准 rollout 文件名（rollout-<时间>-<uuid>…）：空文件 / 随手
            // 起名的 rollout-notes.jsonl 不是 Codex 归档，不认领。
            if (records.length === 0) return CODEX_ROLLOUT_NAME.test(name)
            return claim(full, codexSessionMeta(records))
          },
        })
        return (await groupCodexPages(files)).map((artifact) => withCodexIdentity(
          // 链的角色看链上任何一页的标记（同一条 thread 的各页同为主会话或同为子代理）。
          artifact.paths.some((file) => subagentFiles.has(file)) ? { ...artifact, role: 'subagent' } : artifact,
        ))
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
        // Upstream only accepts JSON objects with a messages array.
        // 必须读完整 JSON：截断的头部无法 parse，会让 >1MB 的合法会话被漏认领。
        validate: async (full) => {
          const value = await readJsonFull(full)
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
            // 转录在会话目录下三层（.system_generated/logs/）：声明给清单层读
            // 标题 / 预览 / cwd，目录一级扫描看不到它。
            recordFiles: [transcript],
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
          // Sidecar streams are never sessions.
          if (/\.(events|conflicts|guardian)\.jsonl$/i.test(name)) return false
          // Desktop root: projects/<slug>/sessions/*.jsonl (stem is free).
          if (/projects[\\/][^\\/]+[\\/]sessions[\\/]/i.test(full)) return true
          // CLI root: only desktop-* prefixed files are sessions.
          return /^desktop-/i.test(name)
        },
        roleOf: (full, name) => (/^subagent-/i.test(name) || /[\\/]subagents[\\/]/i.test(full) ? 'subagent' : 'main'),
        indexed: true,
        bundle: async (full) => {
          const dir = path.dirname(full)
          const stem = path.basename(full).replace(/\.jsonl$/i, '')
          const companions = []
          for (const file of [`${full}.meta`, path.join(dir, `${stem}.meta.json`)]) {
            if (await lstatOrNull(file)) companions.push(file)
          }
          return companions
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
      notes: '~/.zcode/cli/db/db.sqlite（共享库，只报告）',
      roots: [j(home, '.zcode', 'cli', 'db', 'db.sqlite')],
      collect: (root) => collectDb(root),
    },
    {
      id: 'zcode-tasks',
      label: 'ZCode 任务',
      notes: '~/.zcode/v2/tasks-index.sqlite（任务台账；删除联动 CLI 会话与空草稿工作区）',
      roots: [j(home, '.zcode', 'v2', 'tasks-index.sqlite')],
      collect: (root) => collectDb(root),
    },
    {
      id: 'grokbuild',
      label: 'Grok Build',
      notes: '${GROK_HOME:-~/.grok}/{sessions,archived_sessions}/<id>/（summary.json 为会话标记；chat_history.jsonl 可选）',
      roots: [j(grokHome, 'sessions'), j(grokHome, 'archived_sessions')],
      collect: (root) => collectDirs(root, {
        // 上游 grokbuildIsSessionDir：目录含 summary.json 即会话目录。只有 summary、
        // 还没有 chat_history 的空会话同样是会话，此前要求两个文件都在会把它漏掉。
        // 与上游遍历一致：只判断子目录，扫描根本身永远不是会话——否则根下恰好出现
        // 一个 summary.json，整个会话根会被当成一个会话目录整目录搬走。summary.json
        // 还必须是普通文件（上游 grokbuildIsSessionDir 同口径）：同名目录不算标记。
        marker: (dir, _names, entries) => dir !== root && entries.some((entry) => entry.name === 'summary.json' && entry.isFile()),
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
      }),
    },
    {
      id: 'pi',
      label: 'Pi Coding Agent',
      notes: '~/.pi/agent/sessions/**/*.jsonl（需 session header）',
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
      notes: '~/.omp/agent/sessions/**/*.jsonl（需 session header）',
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
      id: 'jcode',
      label: 'jcode',
      notes: '~/.jcode/sessions/session_*.json（单文件快照，上游 0.26.8；.bak/coord.json/req.json 不认领）',
      roots: [j(home, '.jcode', 'sessions')],
      collect: (root) => collectFiles(root, {
        match: (_full, name) => /^session_[^/\\]+\.json$/i.test(name),
        // 上游同款自拒：整体必须是对象且带 messages 数组。大文件头解析失败
        // （截断）时按文件名认领——上游本就是路径特征独占（session_*.json）。
        validate: async (full) => {
          const value = await readJsonHead(full, 1024 * 1024)
          if (value === null) return true
          return Boolean(value && typeof value === 'object' && !Array.isArray(value)
            && Array.isArray(value.messages))
        },
      }),
    },
    {
      id: 'hermes',
      label: 'Hermes',
      notes: '~/.hermes/state.db + 回退 *.jsonl（Windows 另扫 LOCALAPPDATA）',
      roots: platform === 'win32'
        ? [
            j(env.LOCALAPPDATA || j(home, 'AppData', 'Local'), 'hermes'),
            j(home, '.hermes'),
          ]
        : [j(home, '.hermes')],
      async collect(root) {
        const out = []
        out.push(...await collectDb(P.join(root, 'state.db')))
        out.push(...await collectFiles(root, {
          match: (_full, name) => /\.jsonl$/i.test(name),
          roleOf: () => 'legacy',
          // Upstream claims a JSONL only when it carries a session/user/message
          // shaped record; random JSONL files under the root are not sessions.
          validate: async (full) => {
            const records = await readHeadJsonl(full)
            return records.some((r) => r && typeof r === 'object'
              && (r.type === 'session' || r.type === 'message'
                || r.role === 'user' || r.role === 'assistant'
                || (r.message && typeof r.message === 'object' && typeof r.message.role === 'string')))
          },
        }))
        return out
      },
    },
    {
      id: 'kimi',
      label: 'Kimi',
      notes: '~/.kimi/sessions 与 ~/.kimi-code/sessions（wire.jsonl + state.json）',
      roots: [j(home, '.kimi', 'sessions'), j(home, '.kimi-code', 'sessions')],
      // 主转录文件：旧布局 wire.jsonl、新布局 agents/main/wire.jsonl（子代理的 wire
      // 不算）。声明给清单层读标题 / 预览——嵌套的那一个目录一级扫描看不到。
      collect: async (root) => (await collectDirs(root, {
        marker: async (dir, names) => {
          if (names.has('wire.jsonl')) return true
          if (!names.has('agents')) return false
          return Boolean(await lstatOrNull(P.join(dir, 'agents', 'main', 'wire.jsonl')))
        },
      })).map((artifact) => ({
        ...artifact,
        recordFiles: [P.join(artifact.primary, 'wire.jsonl'), P.join(artifact.primary, 'agents', 'main', 'wire.jsonl')]
          .filter((file) => existsSync(file)),
      })),
    },
    {
      id: 'qoder',
      label: 'Qoder',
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
      notes: '~/.workbuddy/projects 与 ~/.workbuddy-ai/projects（Desktop 5.9.x 双根）',
      roots: [j(home, '.workbuddy', 'projects'), j(home, '.workbuddy-ai', 'projects')],
      collect: (root) => collectFiles(root, { match: (_full, name) => /\.jsonl$/i.test(name) }),
    },
    {
      id: 'cherrystudio',
      label: 'Cherry Studio',
      notes: 'Claude 形态 JSONL（CherryStudio/Data/Agents/.claude/projects 与升级前旧布局，双根并列）',
      roots: cherryStudioAppDirs(home, env, platform).flatMap((base) => [
        j(base, 'Data', 'Agents', '.claude', 'projects'),
        j(base, '.claude', 'projects'),
      ]),
      collect: (root) => collectFiles(root, {
        match: (_full, name) => /\.jsonl$/i.test(name),
        // Claude 形态：文件名主干必须等于头/尾记录里的 sessionId（与 claude 同规）。
        validate: async (full, name) => {
          const stem = name.replace(/\.jsonl$/i, '')
          const head = await readHeadJsonl(full)
          const first = head.find((r) => r && typeof r.sessionId === 'string')
          if (first && first.sessionId === stem) return true
          const tail = await readTailJsonl(full)
          const last = [...tail].reverse().find((r) => r && typeof r.sessionId === 'string')
          return Boolean(last && last.sessionId === stem)
        },
      }),
    },
    {
      id: 'opencowork',
      label: 'openCoWork',
      notes: '~/.open-cowork/data.db（legacy）与 ~/.next-cowork（NextCoWork nextcowork.db，双签名）',
      roots: opencoworkDbCandidates(home, env, platform),
      collect: (root) => collectDb(root),
    },
    {
      id: 'qwen',
      label: 'Qwen Work CN',
      notes: '~/.qwenworkcn/projects/**/*.jsonl（文件名主干须等于记录里的 sessionId；同会话的双 slug 副本合并）',
      roots: [j(home, '.qwenworkcn', 'projects')],
      async collect(root) {
        const sessionIdOf = new Map()
        const files = await collectFiles(root, {
          match: (_full, name) => /\.jsonl$/i.test(name),
          // 上游同款自拒：记录里的 sessionId 与文件名主干不符的是辅助 / 异构转写，
          // 不建会话（同会话的双 slug 副本两者一致）。
          validate: async (full, name) => {
            const stem = name.replace(/\.jsonl$/i, '')
            const head = await readHeadJsonl(full)
            const recorded = head.find((r) => r && typeof r.sessionId === 'string')?.sessionId
            if (recorded && recorded !== stem) return false
            sessionIdOf.set(full, recorded || stem)
            return true
          },
        })
        // 稳定身份 = sessionId：primary 取的是较新的副本，哪一份更新、哪一份被删会变，
        // id（受保护标记、日志关联都按它存）不能跟着变。
        return (await groupQwenCopies(files, sessionIdOf))
          .map((artifact) => ({ ...artifact, identity: `session:${artifact.sessionId}` }))
      },
    },
    {
      id: 'codebuddy',
      label: 'CodeBuddy Code',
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
      roots: [continueSessionsDir(home, env, platform)],
      collect: (root) => collectFiles(root, {
        match: (_full, name) => /\.json$/i.test(name) && name.toLowerCase() !== 'sessions.json',
        indexed: true,
        // Upstream claims a session JSON only when it carries sessionId+history.
        // 读完整 JSON：>64KB 的合法会话（稍长 history 即达到）此前被静默漏认领。
        validate: async (full) => {
          const value = await readJsonFull(full)
          return Boolean(value && typeof value === 'object'
            && typeof value.sessionId === 'string' && Array.isArray(value.history))
        },
      }),
    },
    {
      id: 'cline',
      label: 'Cline',
      notes: '现代 sessions/<id>/<id>.messages.json；旧版 VS Code globalStorage/tasks/<id>',
      roots: [
        clineSessionsDir(home, env, platform),
        ...clineLegacyStorageDirs(home, env, platform),
      ],
      async collect(root) {
        const out = []
        const seen = new Set()
        const pushDb = async (dbPath) => {
          // Several roots can resolve to the same sessions.db; pushing it more
          // than once would double-count its size after deduping.
          const key = path.resolve(dbPath)
          if (seen.has(key)) return
          seen.add(key)
          out.push(...await collectDb(dbPath))
        }
        const modern = await collectDirs(root, {
          marker: (dir, names) => names.has(P.basename(dir) + '.messages.json'),
          indexed: true,
          // <id>.json / <id>.compaction.json 都在会话目录内部，随目录一起移动：
          // collectDirs 会拒收目录内部伴生（加入 paths 会让隔离 ENOENT 回滚），
          // 因此这里不再 bundle；标题/元数据由 inventory 扫描目录一级内容获取。
        })
        out.push(...modern)
        const legacy = await collectDirs(root, {
          marker: (_dir, names) => names.has('api_conversation_history.json'),
          indexed: true,
        })
        out.push(...legacy)
        await pushDb(clineDbDir(home, env, platform))
        await pushDb(P.join(root, 'db', 'sessions.db'))
        await pushDb(P.join(root, '..', 'db', 'sessions.db'))
        return out
      },
    },
    {
      id: 'goose',
      label: 'Goose',
      notes: 'sessions/sessions.db（共享库，只报告）',
      roots: [gooseSessionsDir(home, env, platform)],
      collect: (root) => collectDb(P.join(root, 'sessions.db')),
    },
    {
      id: 'dsh',
      label: 'DSH',
      notes: '${DSH_HOME:-~/.dsh}/sessions/<workspace>/<session>/session[.vN].jsonl[.zstd]',
      roots: [j(dshHome, 'sessions')],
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
          artifact.generation = logName && Number(/\.v(\d+)/i.exec(logName)?.[1] ?? 0) >= 4 ? 'dsh4' : 'dsh'
        }
        return dirs
      },
    },
    {
      id: 'zed',
      label: 'Zed',
      notes: 'threads/threads.db（共享库，只报告）',
      roots: [zedThreadsDir(home, env, platform)],
      collect: (root) => collectDb(P.join(root, 'threads.db')),
    },
    {
      id: 'crush',
      label: 'Crush',
      notes: '用户级 projects.json → <project>/.crush/crush.db（只报告）',
      roots: [crushUserDataDir(home, env, platform)],
      async collect(root) {
        const out = []
        const registry = P.join(root, 'projects.json')
        if (await lstatOrNull(registry)) {
          try {
            const doc = JSON.parse(await fsp.readFile(registry, 'utf8'))
            for (const project of (doc && Array.isArray(doc.projects) ? doc.projects : [])) {
              const dataDir = typeof project?.data_dir === 'string' && isAbsoluteLike(project.data_dir, platform)
                ? project.data_dir
                : null
              const projectPath = typeof project?.path === 'string' && isAbsoluteLike(project.path, platform)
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
        for (const workspace of await readWorkspacePaths(home, env, platform)) {
          out.push(...await collectDb(P.join(workspace, '.crush', 'crush.db')))
        }
        return out
      },
    },
    {
      id: 'teleagent',
      label: 'TeleAgent',
      notes: '${TELEAGENT_HOME:-${XDG_DATA_HOME:-~/.local/share}/TeleAgent}/users/<account>/teleagent.db（只报告；上游 0.26.9 路径口径）',
      roots: [teleagentUsersDir(home, env, platform)],
      async collect(root) {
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
      label: 'Trae CN',
      notes: '{Trae,Trae CN,TRAE SOLO CN,TRAE SOLO}/User/{state.vscdb,workspaceStorage/**/state.vscdb,globalStorage/state.vscdb}（只列含 AI 会话数据的库；整库共享状态，无会话可展开 → 整库移入隔离区，可恢复）',
      roots: traeUserRoots(home, env, platform),
      dbFileCleanable: true,
      async collect(root) {
        return collectVscodeStateDbs(root)
      },
    },
    {
      id: 'trae-cn',
      label: 'Trae CN（新版）',
      notes: '{Trae CN,TRAE SOLO CN}/ModularData/ai-agent/database.db（库内会话；SQLCipher 加密库暂只报告）',
      roots: traeCnModularRoots(home, env, platform),
      async collect(root) {
        const db = P.join(root, 'database.db')
        return collectDb(db)
      },
    },
    {
      id: 'doubao',
      label: 'Doubao',
      notes: 'Doubao/User Data/<profile>/IndexedDB/chrome_doubao-chat*.indexeddb.leveldb（聊天 LevelDB，整库移入隔离区，可恢复）',
      roots: doubaoUserRoots(home, env, platform),
      dbFileCleanable: true,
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
      roots: vibeUserDirs(home, env, platform),
      collect: (root) => collectDirs(root, {
        marker: (_dir, names) => hasName(names, 'messages.jsonl'),
      }),
    },
    {
      id: 'codearts',
      label: 'CodeArts Desktop',
      notes: '${CODEARTS_HOME}/kernel/sessions 与 ~/.codearts/kernel/sessions（桶布局，history.jsonl + meta.json；子代理会话跳过）',
      roots: codeartsUserDirs(home, env, platform),
      // 上游 0.26.8 同款：sessions/<启动桶>/<会话-uuid>/ 两层下钻，外层桶不是
      // 会话；meta.parent.id 存在或 metadata.subagent===true 的子代理线程跳过
      // （子代理结论已随父会话的工具结果回灌，不是独立会话）。兼容平铺布局。
      async collect(root) {
        const out = []
        const isSessionDir = async (dir) => {
          const st = await lstatOrNull(path.join(dir, 'history.jsonl'))
          return Boolean(st && st.isFile())
        }
        const subMarker = async (dir) => {
          const meta = await readJsonHead(path.join(dir, 'meta.json'), 64 * 1024)
          if (!meta || typeof meta !== 'object') return null
          if (meta.parent && typeof meta.parent === 'object'
              && typeof meta.parent.id === 'string' && meta.parent.id) return 'parent.id'
          if (meta.metadata && typeof meta.metadata === 'object' && meta.metadata.subagent === true) {
            return 'metadata.subagent'
          }
          return null
        }
        const pushIfSession = async (dir) => {
          if (!(await isSessionDir(dir))) return
          if (await subMarker(dir)) return
          out.push({
            kind: 'session',
            role: 'main',
            paths: [dir],
            primary: dir,
            root,
            isDir: true,
            sessionId: path.basename(dir),
          })
        }
        if (await isSessionDir(root)) {
          await pushIfSession(root)
          return out
        }
        const buckets = await readdirOrNull(root)
        for (const bucket of buckets || []) {
          if (!bucket.isDirectory() || bucket.isSymbolicLink()) continue
          const bucketDir = path.join(root, bucket.name)
          if (await isSessionDir(bucketDir)) {
            await pushIfSession(bucketDir)
            continue
          }
          const sessions = await readdirOrNull(bucketDir)
          for (const sessionEntry of sessions || []) {
            if (!sessionEntry.isDirectory() || sessionEntry.isSymbolicLink()) continue
            await pushIfSession(path.join(bucketDir, sessionEntry.name))
          }
        }
        return out
      },
    },
    {
      id: 'copilot-vscode',
      label: 'Copilot VS Code',
      notes: '<Code|Insiders|VSCodium>/User/workspaceStorage/**/chatSessions/*.json',
      roots: vscodeWorkspaceStorageRoots(home, env, platform),
      collect: (root) => collectFiles(root, {
        match: (full, name) => /\.json$/i.test(name) && /[\\/]chatSessions[\\/]/i.test(full),
      }),
    },
    {
      id: 'copilot-cli',
      label: 'Copilot CLI',
      notes: '${COPILOT_HOME:-~/.copilot}/session-state/<id>/events.jsonl',
      roots: [copilotCliRoot(home, env, platform)],
      collect: (root) => collectDirs(root, {
        marker: (_dir, names) => hasName(names, 'events.jsonl'),
      }),
    },
  ]

  return sources
}

/** Known log/cache directories, only collected with --include-aux. */
export function createAuxArtifacts({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  const P = makePathApi(platform)
  const j = (...parts) => P.join(...parts)
  const candidates = [
    { path: j(home, '.zcode', 'cli', 'log'), label: 'ZCode CLI logs', agentId: 'zcode' },
    { path: j(home, '.zcode', 'cli', 'rollout'), label: 'ZCode model I/O logs', agentId: 'zcode' },
    { path: j(home, '.qoder-cn', 'logs'), label: 'Qoder CN logs', agentId: 'qoder' },
    { path: j(home, '.qoder', 'logs'), label: 'Qoder logs', agentId: 'qoder' },
    { path: j(home, '.dsh', 'cache'), label: 'DSH cache', agentId: 'dsh' },
    { path: j(home, '.claude', 'shell-snapshots'), label: 'Claude shell snapshots', agentId: 'claude' },
    { path: j(home, '.claude', 'todos'), label: 'Claude todo snapshots', agentId: 'claude' },
    { path: j(home, '.codex', 'log'), label: 'Codex logs', agentId: 'codex' },
    { path: j(home, '.local', 'share', 'opencode', 'log'), label: 'opencode logs', agentId: 'opencode' },
  ]
  return candidates
}
