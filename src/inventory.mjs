// Lightweight metadata extraction: enough to show Agent -> project -> session
// in the selection UI, without parsing full conversation bodies.

import path from 'node:path'
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { ACTIVE_WINDOW_MS, isProtectedArtifact } from './scan.mjs'
import { isAbsoluteLike, lstatOrNull, pathApi, readdirOrNull, stableId } from './util.mjs'
import { listSessions } from './dbstore.mjs'
import { codexIdFromName, readJsonFull, readZstdJsonlHeadTail } from './collect.mjs'

const MAX_HEAD = 256 * 1024
const MAX_TAIL = 64 * 1024
const MAX_JSON = 512 * 1024
const MAX_TITLE = 120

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

async function readTextBounded(file, maxBytes = MAX_JSON) {
  const stat = await lstatOrNull(file)
  if (!stat || !stat.isFile() || stat.size > maxBytes) return null
  try { return (await fsp.readFile(file, 'utf8')).replace(/^\uFEFF/, '') } catch { return null }
}

async function readHeadTail(file) {
  const stat = await lstatOrNull(file)
  if (!stat || !stat.isFile()) return []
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

/** 按目录布局推断项目：返回 { key, label }。label 是给人看的项目名（记录里有 cwd
 *  时以 cwd 为准，这里只是回退），取法与上游各来源的 layoutProject 同口径。
 *  key 是分组键，**只有布局目录本身就是客户端的项目标识时才给**（Claude 的
 *  projects/<slug>、DSH 的 <workspace 键>、Kimi 的 <工作目录 md5>…）——同目录下的
 *  会话永远同组。Codex 的 YYYY/MM、OpenClaw 的 <agent>、Gemini 的 <slot>、
 *  Antigravity 的固定标签只是兜底名称，不是项目身份：给了 key 会把同一个月 /
 *  同一个 agent 下不同项目的会话并成一组，这类布局 key 为 null，交给 cwd 分组。 */
function layoutProject(primary, source, root) {
  const rel = path.relative(root, primary).replaceAll('\\', '/')
  const parts = rel.split('/').filter(Boolean)
  // <root>/projects/<slug>/… 取 slug；扫描根本身就是 projects 目录时
  // （~/.cursor/projects、~/.claude/projects 等）slug 是相对路径的第一段——
  // 此前只在相对路径里找 projects 段，这类布局永远回退不出来。
  const rawSlug = () => {
    const index = parts.findIndex((p) => p.toLowerCase() === 'projects')
    if (index >= 0 && parts[index + 1]) return parts[index + 1]
    if (path.basename(root).toLowerCase() === 'projects' && parts.length > 1) return parts[0]
    return null
  }
  // 扫描根下相对路径的第一段（根下直接就是项目 / 工作目录层时它就是项目目录名）。
  const first = parts.length > 1 ? parts[0] : null
  const after = (name) => {
    const index = parts.findIndex((p) => p.toLowerCase() === name)
    return index >= 0 && parts[index + 1] ? parts[index + 1] : null
  }
  switch (source) {
    // slug 是 cwd 的编码，可按已知规则还原（claude 见 decodeProjectSlug，qoder
    // 是 '/'→'-'）。
    case 'claude':
    case 'cherrystudio':
    case 'qoder':
    case 'cursor':
    case 'reasonix': {
      const slug = rawSlug()
      return slug ? { key: 'slug:' + slug, label: decodeProjectSlug(slug) } : null
    }
    // project-hash / projectKey 是 cwd 的不可逆编码（上游注：只能作标签）。原样
    // 显示——按连字符拆开取末段只是把哈希截断，不是还原。
    case 'workbuddy':
    case 'codebuddy': {
      const slug = rawSlug()
      return slug ? { key: 'slug:' + slug, label: slug } : null
    }
    case 'dsh':
      // 目录名是编码后的 workspace 键：只还原 ~XXXX 转义（上游 decodeDshProjectKey）。
      // 路径分隔符已折叠成 '-'，无法与字面量连字符区分，不臆测路径结构。
      return first ? { key: 'slug:' + first, label: decodeDshProjectKey(first) } : null
    case 'kimi':
      // sessions/<md5>/<session-id>/：上一级目录是工作目录的 md5（或 <kaos>_<md5>），
      // 同一个工作目录可能同时有 `<md5>` 与 `<kaos>_<md5>` 两种目录名——目录名不是
      // 项目身份，只作兜底名称；真实路径由 state.json / kimi.json / workspaces.json
      // 还原（见 indexReaders），分组交给 cwd。还原不了才按目录名各自成组。
      return first ? { key: null, label: first } : null
    case 'codex': {
      // sessions/YYYY/MM/<DD>/ → 'YYYY/MM'（archived_sessions 扁平目录无布局）。月份
      // 不是项目身份：只作兜底名称。
      const [year, month] = parts
      if (path.basename(root).toLowerCase() !== 'sessions') return null
      return /^\d{4}$/.test(year || '') && /^\d{2}$/.test(month || '')
        ? { key: null, label: `${year}/${month}` } : null
    }
    case 'gemini': {
      // history/<slot>/chats/… → slot（扫描根就是 history，slot 是第一段）。slot 是
      // 账号槽位，不是项目身份。
      const slot = parts.length > 1 ? parts[0] : null
      return slot ? { key: null, label: slot } : null
    }
    case 'copilot-vscode':
    case 'trae': {
      // workspaceStorage/<hash>/chatSessions/… → <hash>。扫描根通常就是 workspaceStorage，
      // 此时 hash 是相对路径的第一段——只在相对路径里找 workspacestorage 段的话，
      // 默认根下的会话永远回退不出来。
      const id = after('workspacestorage')
        || (path.basename(root).toLowerCase() === 'workspacestorage' ? first : null)
      return id ? { key: 'workspace:' + id, label: 'workspace:' + id } : null
    }
    case 'openclaw':
      // agents/<agent>/sessions/… → agent。一个 agent 可以在多个目录下开会话，
      // agent 不是项目身份。
      return first ? { key: null, label: first } : null
    case 'grokbuild': {
      // (archived_)sessions/<编码后的 cwd>/<session_id>：项目目录名是 cwd 整路径的
      // encodeURIComponent（原样显示是一串 %XX），解码后取末段作项目名；畸形的
      // %XX 序列原样回退，不臆测。
      const dir = first
      if (!dir) return null
      let label = dir
      try {
        label = decodeURIComponent(dir).split(/[\\/]/).filter(Boolean).pop() || dir
      } catch { /* 畸形 %XX 序列：原样 */ }
      return { key: 'slug:' + dir, label }
    }
    case 'antigravity':
      // brain/<id>/：每会话一个 id 目录，没有项目分目录 → 固定的兜底名称，工作区
      // 由 cwd 归组。
      return after('brain') ? { key: null, label: 'antigravity' } : null
    default:
      return null
  }
}

/** DSH workspace 键的还原（上游 decodeDshProjectKey 同款）：~XXXX → 对应码位的
 *  字符。只还原这一种转义，其余原样。 */
function decodeDshProjectKey(encoded) {
  return String(encoded).replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

/** 项目分组的键。展示名只是目录 basename：不同父目录下的同名项目（work/app 与
 *  personal/app）不能因此并成一组——项目行显示的是其中一个的路径，勾选项目行却
 *  把另一个项目的会话也选上。键优先取客户端自己的项目目录标识，其次取会话记录
 *  里的完整工作目录，都没有才退回展示名。 */
function projectKeyOf(artifact) {
  if (!artifact.project) return '__ungrouped__'
  if (artifact.projectKey) return artifact.projectKey
  if (artifact.cwd) return 'cwd:' + path.resolve(artifact.cwd)
  return 'name:' + artifact.project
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
  const direct = firstText(record, ['customTitle', 'aiTitle', 'title', 'short_name', 'thread_name', 'generated_title', 'custom_title', 'displayName', 'topic_title'])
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
      if (record.type === 'user' && record.message?.role === 'user') return asText(record.message.content)
      return ''
    case 'qwen': {
      // 上游 qwenUserQuery 同口径：人类原话在 humanInput.text（message.content 的
      // text 块被 <system-reminder> 等系统上下文包裹，拼接会污染标题）；没有
      // humanInput 的 user 记录多是 tool_result 载体，跳过 <system 开头的块。
      if (record.type !== 'user' || !record.message) return ''
      const input = record.humanInput
      if (input && typeof input === 'object' && typeof input.text === 'string' && input.text.trim()) {
        return asText(input.text)
      }
      const content = record.message.content
      if (typeof content === 'string') return /^<system/.test(content.trim()) ? '' : content
      if (!Array.isArray(content)) return ''
      const texts = content
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string'
          && block.text.trim() && !/^<system/.test(block.text.trim()))
        .map((block) => block.text)
      return texts.length > 0 ? texts.join('\n') : ''
    }
    case 'jcode': {
      // 上游 0.26.8：首条真实 user 文本（display_role === 'system' 的注入不算）
      const first = (Array.isArray(record.messages) ? record.messages : [])
        .find((m) => m && m.role === 'user' && m.display_role !== 'system')
      return first ? asText(first.content) : ''
    }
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
      return (record.type === 'USER_INPUT' || record.type === 'user' || record.role === 'user')
        ? asText(record.content)
        : ''
    case 'antigravity':
      return record.type === 'USER_INPUT' ? unwrapUserRequest(record.content) : ''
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
    record.working_dir, record.workDir,
    record.projectPath, record.payload?.cwd, record.data?.cwd,
    record.context?.cwd, record.info?.cwd, record.environment?.working_directory,
    record.environment?.workingDirectory,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/** Qwen 的真实工作目录（上游 realWorkspaceDir 同款）：workspace-directories 记录的
 *  directories[] 里第一个不在 .qwenworkcn 下的目录——第 0 个通常是千问的临时工作
 *  区，非 .qwenworkcn 的那个才是用户选的项目文件夹。全在 .qwenworkcn 下（纯聊天）
 *  → null。slug 目录名只是存储层混写，不能当项目。 */
function realWorkspaceDir(directories) {
  if (!Array.isArray(directories)) return null
  for (const dir of directories) {
    if (typeof dir === 'string' && dir && !/[\\/]\.qwenworkcn([\\/]|$)/i.test(dir)) return dir
  }
  return null
}

/** kimi.json 的 work_dirs → { 目录名: { cwd } }（上游 kimiWorkDir 同款：会话目录
 *  的上一级目录名 = md5(path) 或 <kaos>_<md5>，kaos 缺省为 local）。同一个文件对
 *  所有会话共用，所以两种键都登记，映射与具体会话无关、可按文件缓存。只要绝对
 *  路径——这里的 cwd 只用于展示项目名。 */
function kimiWorkDirsMap(value, platform) {
  const map = new Map()
  for (const entry of Array.isArray(value?.work_dirs) ? value.work_dirs : []) {
    const dir = entry && typeof entry === 'object' && typeof entry.path === 'string' ? entry.path : ''
    if (!dir || !isAbsoluteLike(dir, platform)) continue
    const hex = createHash('md5').update(dir, 'utf8').digest('hex')
    const kaos = typeof entry.kaos === 'string' && entry.kaos ? entry.kaos : 'local'
    map.set(hex, { cwd: dir })
    map.set(`${kaos}_${hex}`, { cwd: dir })
  }
  return map
}

/** ~/.kimi-code/workspaces.json 的 workspaces → { 工作区 id: { cwd } }（值是路径
 *  字符串或 { root }；上游 kimiCodeWorkDir 同款，键 = sessions/<工作区 id> 目录名）。 */
function kimiCodeWorkspacesMap(value, platform) {
  const map = new Map()
  const workspaces = value && typeof value === 'object' && !Array.isArray(value) ? value.workspaces : null
  if (!workspaces || typeof workspaces !== 'object') return map
  for (const [key, entry] of Object.entries(workspaces)) {
    const root = typeof entry === 'string' ? entry
      : entry && typeof entry === 'object' && typeof entry.root === 'string' ? entry.root : ''
    const trimmed = root.trim()
    if (key && trimmed && isAbsoluteLike(trimmed, platform)) map.set(key, { cwd: trimmed })
  }
  return map
}

/** 一个会话工件依赖的索引文件及其解析口径（kind: lines = JSONL 逐行，json = 整体 JSON）。 */
function indexReaders(artifact, home, platform = process.platform) {
  const dir = path.dirname(artifact.primary)
  const readers = []
  if (artifact.source === 'codex') {
    // session_index.jsonl 位于 CODEX_HOME 根目录，即 sessions / archived_sessions
    // 这两个扫描根的父目录（真实 Codex 的布局；根目录下并没有索引文件）。
    readers.push({
      file: path.join(path.dirname(artifact.root || dir), 'session_index.jsonl'),
      kind: 'lines',
      parse: (r) => [r.id, r.thread_name],
    })
  }
  if (artifact.source === 'kimi') {
    // state.json 没有 cwd 时的回退（上游同款，先后有序）：
    //   ① kimi.json 的 work_dirs——自会话目录向上最多 6 层内寻找，由目录名（工作
    //      目录的 md5）反查真实路径；
    //   ② <.kimi-code>/workspaces.json——新布局 sessions/<工作区 id>/… 按目录名查。
    // 映射文件都进指纹：新登记了工作目录，旧缓存条目里的项目名要重算。
    // 自会话目录起向上（上游同款）：先看 <hash>/kimi.json，再看更上层的。
    let cursor = dir
    for (let level = 0; level < 6; level++) {
      readers.push({ file: path.join(cursor, 'kimi.json'), kind: 'json', parse: (value) => kimiWorkDirsMap(value, platform) })
      const parent = path.dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
    const raw = String(artifact.primary)
    const marker = raw.toLowerCase().indexOf('.kimi-code')
    const before = marker > 0 ? raw[marker - 1] : ''
    const after = marker >= 0 ? raw[marker + '.kimi-code'.length] : ''
    if (marker >= 0 && (!before || /[\\/]/.test(before)) && (!after || /[\\/]/.test(after))) {
      readers.push({
        file: path.join(raw.slice(0, marker + '.kimi-code'.length), 'workspaces.json'),
        kind: 'json',
        parse: (value) => kimiCodeWorkspacesMap(value, platform),
      })
    }
  }
  if (artifact.source === 'openclaw') {
    readers.push({
      file: path.join(dir, 'sessions.json'),
      kind: 'json',
      parse: (value) => {
        const map = new Map()
        for (const entry of Object.values(value || {})) {
          if (entry && typeof entry.sessionId === 'string' && typeof entry.displayName === 'string') {
            map.set(entry.sessionId, { title: entry.displayName })
          }
        }
        return map
      },
    })
  }
  if (artifact.source === 'continue') {
    readers.push({
      file: path.join(dir, 'sessions.json'),
      kind: 'json',
      parse: (value) => {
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
      },
    })
  }
  if (artifact.source === 'reasonix') {
    readers.push({
      file: path.join(dir, '.titles.json'),
      kind: 'json',
      parse: (value) => {
        const map = new Map()
        for (const [key, title] of Object.entries(value || {})) map.set(key, { title })
        return map
      },
    })
    const stem = path.basename(artifact.primary, path.extname(artifact.primary))
    for (const file of [`${artifact.primary}.meta`, path.join(dir, stem + '.meta.json')]) {
      readers.push({
        file,
        kind: 'json',
        parse: (value) => new Map([[stem, {
          title: value?.topic_title || value?.title || value?.summary,
          cwd: value?.workspace_root || value?.workspace,
        }]]),
      })
    }
  }
  if (artifact.source === 'claude') {
    readers.push({
      file: path.join(home, '.claude.json'),
      kind: 'json',
      // 只提供 cwd 线索（在缓存之外用当前内容重新解析），标题不来自这里：
      // Claude Code 运行时频繁改写该文件，纳入指纹会让全部会话缓存失效。
      staleOk: true,
      parse: (value) => {
        const map = new Map()
        for (const projectPath of Object.keys(value?.projects || {})) {
          map.set(projectPath, { cwd: projectPath })
        }
        return map
      },
    })
  }
  return readers
}

/** 索引文件指纹（mtime:size）。索引内容变化（用户在客户端里改了会话名）而会话
 *  文件本身没动时，仅凭工件指纹的缓存会永远返回旧标题——指纹里必须带上索引。 */
async function indexStamp(readers, statMemo) {
  let stamp = ''
  for (const reader of readers) {
    if (reader.staleOk) continue
    let value = statMemo.get(reader.file)
    if (value === undefined) {
      const st = await lstatOrNull(reader.file)
      value = st ? `${Math.trunc(st.mtimeMs)}:${st.size}` : '-'
      statMemo.set(reader.file, value)
    }
    stamp += value + '|'
  }
  return stamp
}

async function readLinesIndex(file, parseLine) {
  const text = await readTextBounded(file, 4 * 1024 * 1024)
  if (text === null) return null
  const map = new Map()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let record
    try { record = JSON.parse(line) } catch { continue }
    // 合法 JSON 但不是对象（null / 数字 / 字符串 / 数组）：手改写坏或别的程序写进来
    // 的行。跳过它——一个 null 行会让整份清单解析失败，界面上只剩一条错误。
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue
    const [key, value] = parseLine(record)
    if (key) map.set(String(key), value)
  }
  return map
}

/** 读取工件依赖的索引。memo 按文件缓存已解析的映射：同一来源的成百上千个会话
 *  共用一份索引，此前每个会话都重读重解析一遍（冷缓存扫描的主要开销）。 */
async function indexMaps(artifact, home, memo, platform = process.platform) {
  const maps = new Map()
  for (const reader of indexReaders(artifact, home, platform)) {
    let map = memo.get(reader.file)
    if (map === undefined) {
      if (reader.kind === 'lines') {
        map = await readLinesIndex(reader.file, reader.parse)
      } else {
        const value = await readJson(reader.file)
        map = value === null ? null : reader.parse(value)
      }
      memo.set(reader.file, map)
    }
    if (map) maps.set(reader.file, map)
  }
  return maps
}

// Shared databases whose schema supports per-session deletion (SQL row delete
// or JSON rewrite). Doubao (Chromium LevelDB) stays report-only.
// Trae / VS Code-fork state.vscdb is deliberately NOT in this set: ItemTable is
// the application's entire key/value state store, sessions are JSON blobs
// inside arbitrary keys, per-session restore is impossible, and rewriting it
// risks corrupting the editor. 共享状态库只报告，不可清理（用户要求）。
const SUPPORTED_DB_SOURCES = new Set([
  'zcode', 'opencode', 'mimocode', 'kilocode', 'teleagent',
  'goose', 'zed', 'crush', 'hermes', 'opencowork', 'zcode-tasks',
  'trae-cn',
])

async function workspaceHints(home, platform, env = process.env) {
  const hints = new Set()
  const P = pathApi(platform)
  const dshHome = env.DSH_HOME && isAbsoluteLike(env.DSH_HOME, platform)
    ? env.DSH_HOME
    : P.join(home, '.dsh')
  // DSH 0.4 把 workspace.json 移到 $DSH_HOME/storages/（上游 0.27.0 口径）。
  // 整文件读（32MB 上限）：512KB 的元数据上限太小，工作区清单可能更大。
  const dshV4 = await readJsonFull(P.join(dshHome, 'storages', 'workspace.json'))
  if (dshV4 !== null) {
    const strings = []
    const visit = (node, depth = 0) => {
      if (depth > 4 || !node) return
      if (typeof node === 'string' && isAbsoluteLike(node, platform)) strings.push(node)
      else if (Array.isArray(node)) node.forEach((item) => visit(item, depth + 1))
      else if (typeof node === 'object') Object.values(node).forEach((item) => visit(item, depth + 1))
    }
    visit(dshV4)
    strings.forEach((value) => hints.add(value))
  }
  try {
    const profiles = await fsp.readdir(P.join(dshHome, 'profiles'), { withFileTypes: true })
    for (const profile of profiles) {
      if (!profile.isDirectory()) continue
      const file = P.join(dshHome, 'profiles', profile.name, 'storages', 'workspace.json')
      // 整文件读（32MB 上限）：512KB 的元数据上限太小，工作区清单可能更大。
      const value = await readJsonFull(file)
      const strings = []
      const visit = (node, depth = 0) => {
        if (depth > 4 || !node) return
        if (typeof node === 'string' && isAbsoluteLike(node, platform)) strings.push(node)
        else if (Array.isArray(node)) node.forEach((item) => visit(item, depth + 1))
        else if (typeof node === 'object') Object.values(node).forEach((item) => visit(item, depth + 1))
      }
      visit(value)
      strings.forEach((value) => hints.add(value))
    }
  } catch { /* no profiles root */ }
  // ~/.claude.json 实际常超过 512KB（Claude Code 把大量项目 / MCP / 历史状态存在
  // 里面）：用整文件读（32MB 上限），否则已知项目清单为空，slug 还原永远对不上。
  const claudeConfig = await readJsonFull(P.join(home, '.claude.json'))
  for (const projectPath of Object.keys(claudeConfig?.projects || {})) {
    if (isAbsoluteLike(projectPath, platform)) hints.add(projectPath)
  }
  return [...hints]
}

/** Claude 形态的项目目录 slug（projects/<slug>，非字母数字一律换成 '-'）→ 已知
 *  工作区里的真实路径：整串对得上优先，其次目录末段对得上。对不上返回 null
 *  （调用方回退到按 '-' 拆开的解码结果）。 */
function resolveClaudeProject(slug, hints) {
  // 字母 / 数字（含 CJK——Claude 的真实目录名保留中文）以外的字符都算 '-'。
  const slugify = (value) => String(value).replace(/[\\/]+$/, '').replace(/[^\p{L}\p{N}]/gu, '-')
  const target = slugify(slug)
  if (!target) return null
  const exact = hints.find((hint) => slugify(hint) === target)
  if (exact) return exact
  const byName = hints.find((hint) => slugify(path.basename(String(hint).replace(/[\\/]+$/, ''))) === target)
  return byName || null
}

/** 转录 / 伴生文件的记录读取：.zstd/.zst（DSH、Codex 压缩归档）解压后取头尾，
 *  .json 整体解析，其余按 JSONL 头尾窗口解析。 */
async function recordsOfFile(file) {
  if (/\.(zstd|zst)$/i.test(file)) return readZstdJsonlHeadTail(file)
  // 整文件 JSON 的转录（Gemini CLI 的会话 JSON、Continue 快照）用注册层同一个 32MB
  // 上限：这里的 512KB 只够 meta / 索引文件，拿它读转录会让稍大的会话一条记录都
  // 读不出——没有标题也没有 cwd，同一个槽位下的大会话全并进一行。
  if (/\.json$/i.test(file)) {
    const value = await readJsonFull(file)
    return value === null ? [] : [value]
  }
  return readHeadTail(file)
}

/** 工件的伴生文件（标题 / cwd / 预览的读取来源）：
 *  ① artifact.paths 里的文件（随会话一起移动的伴生，如 Antigravity 的注解）；
 *  ② 采集器声明的转录文件 artifact.recordFiles——转录在会话目录更深一层时
 *     （Antigravity 的 .system_generated/logs/transcript.jsonl、Kimi 新布局的
 *     agents/main/wire.jsonl）目录一级扫描看不到它们，此前标题只剩目录名、
 *     预览永远是"未解析到可显示的消息"；
 *  ③ 目录工件的一级内容（伴生文件在目录内部、随目录一起移动，不进 paths）。
 *  aux 日志目录除外：日志内容不应当会话标题。 */
async function companionFilesOf(artifact) {
  const files = []
  const add = (file) => { if (file && !files.includes(file)) files.push(file) }
  for (const file of artifact.paths || []) add(file)
  for (const file of artifact.recordFiles || []) add(file)
  if (artifact.isDir && artifact.kind !== 'aux') {
    for (const entry of await readdirOrNull(artifact.primary) || []) {
      if (entry.isFile()) add(path.join(artifact.primary, entry.name))
    }
  }
  return files
}

/** 伴生文件里能提取对话记录的：JSONL / JSON / zstd 压缩日志。Kimi 的 state.json
 *  只提供标题和 cwd（见伴生解析），不当记录读——否则它的自动标题会盖过正文首问。 */
function transcriptFilesOf(companionFiles, source) {
  return companionFiles.filter((file) => /\.(jsonl|json|zstd|zst)$/i.test(file)
    && !(source === 'kimi' && path.basename(file).toLowerCase() === 'state.json'))
}

/** 记录的读取来源。采集器声明了 artifact.transcriptFiles（一个会话有多份落盘——
 *  Codex 分页 / Qwen 副本——时每页 / 每份只列一份）就用它：几份内容相同，全读
 *  一遍会让标题 / cwd 以外的预览里同一条消息出现两次，还会把后面的分页挤出
 *  "前 4 个文件"的窗口。没有声明就从伴生文件里挑。 */
function transcriptListOf(artifact, companionFiles) {
  const declared = (artifact.transcriptFiles || []).filter((file) => companionFiles.includes(file))
  return transcriptFilesOf(declared.length > 0 ? declared : companionFiles, artifact.source)
}

/** Antigravity 的 USER_REQUEST 正文（上游 unwrapUserRequest 同口径）：提问包在
 *  <USER_REQUEST> 里，前面还可能有一段 <ADDITIONAL_METADATA> 环境信封。 */
function unwrapUserRequest(value) {
  let text = String(value ?? '')
  const inner = text.match(/([\s\S]*?)<\/USER_REQUEST>/i)
  if (inner) text = inner[1]
  text = text.replace(/[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').replace(/<\/?USER_REQUEST>/gi, '')
  return text.trim()
}

/** Antigravity 的工作目录：工具参数里逐次记录 Cwd（值多为带引号的字符串），
 *  取出现次数最多者（上游同口径）。 */
function dominantCwdFromToolCalls(records) {
  const unquote = (value) => {
    if (typeof value !== 'string') return value
    const trimmed = value.trim()
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try { return JSON.parse(trimmed) } catch { return trimmed.slice(1, -1) }
    }
    return value
  }
  const counts = new Map()
  for (const record of records) {
    if (!record || !Array.isArray(record.tool_calls)) continue
    for (const call of record.tool_calls) {
      const cwd = unquote(call && call.args && call.args.Cwd)
      if (typeof cwd === 'string' && cwd.startsWith('/')) counts.set(cwd, (counts.get(cwd) || 0) + 1)
    }
  }
  let best = null
  for (const [cwd, count] of counts) {
    if (best === null || count > counts.get(best)) best = cwd
  }
  return best
}

/** 预览：收集一个工件的可读记录（复用 inventory 的伴生/头尾读取口径）。 */
export async function sessionPreviewRecords(artifact) {
  const recordFiles = transcriptListOf(artifact, await companionFilesOf(artifact))
  const records = []
  for (const file of recordFiles.slice(0, 4)) {
    records.push(...await recordsOfFile(file))
    if (records.length > 400) break
  }
  return records
}

/** 预览：从记录中提取 (role, text) 消息列表（按来源形态解析，截断长文本）。 */
export function previewMessagesFromRecords(records, source, max = 8, maxChars = 400) {
  const out = []
  const truncate = (t) => (t.length > maxChars ? t.slice(0, maxChars - 1) + '…' : t)
  for (const record of records) {
    if (!record || typeof record !== 'object') continue
    let role = null
    let text = ''
    if (source === 'codex') {
      const payload = record.payload || {}
      if (record.type === 'response_item' && payload.type === 'message') {
        role = payload.role
        text = contentText(payload.content)
      }
    } else if (source === 'claude' || source === 'qoder' || source === 'workbuddy') {
      if (record.type === 'user' || record.type === 'assistant') {
        role = record.message?.role || record.type
        text = contentText(record.message?.content)
      }
    } else if (source === 'qwen') {
      // 提问与标题同一口径（humanInput.text 优先，跳过 <system 注入块——否则没有
      // humanInput 的记录会把注入的上下文当成提问显示）；助手消息与其他来源同款。
      if (record.type === 'user') {
        role = 'user'
        text = userTextFromRecord(record, 'qwen')
      } else if (record.type === 'assistant') {
        role = 'assistant'
        text = contentText(record.message?.content)
      }
    } else if (source === 'jcode' || source === 'gemini') {
      // 整文件快照：对话记录嵌在 messages 数组里，一条记录展开成多条消息。
      for (const message of Array.isArray(record.messages) ? record.messages : []) {
        if (!message || typeof message !== 'object') continue
        const kind = source === 'jcode' ? message.role : message.type
        // jcode：display_role === 'system' 的注入不算提问（与标题口径一致）。
        const isUser = kind === 'user' && (source !== 'jcode' || message.display_role !== 'system')
        const isAssistant = kind === 'assistant' || (source === 'gemini' && (kind === 'gemini' || kind === 'model'))
        if (!isUser && !isAssistant) continue
        const body = contentText(message.content)
        if (!body.trim()) continue
        out.push({ role: isUser ? 'user' : 'assistant', text: truncate(body.trim()) })
      }
      continue
    } else if (source === 'cursor') {
      role = record.role
      text = contentText(record.message?.content)
    } else if (source === 'dsh') {
      if (record.type === 'user/message' && record.data) { role = 'user'; text = contentText(record.data.content) }
      else if (record.type === 'assistant/message' && record.data) { role = 'assistant'; text = contentText(record.data.content) }
    } else if (source === 'kimi') {
      const message = record.message
      if (message && (message.type === 'TurnBegin' || message.type === 'SteerInput')) { role = 'user'; text = contentText(message.payload?.user_input) }
    } else if (source === 'copilot-cli') {
      if (record.type === 'user.message') { role = 'user'; text = contentText(record.data?.content) }
    } else if (source === 'antigravity') {
      if (record.type === 'USER_INPUT') { role = 'user'; text = unwrapUserRequest(record.content) }
      else if (record.type === 'PLANNER_RESPONSE') { role = 'assistant'; text = contentText(record.content) }
    } else {
      role = record.role || record.type
      if (role === 'USER_INPUT') role = 'user'
      text = contentText(record.content ?? record.message?.content)
    }
    if ((role === 'user' || role === 'assistant') && text.trim()) {
      out.push({ role, text: truncate(text.trim()) })
    }
  }
  const limit = Number.isFinite(max) && max >= 0 ? Math.trunc(max) : out.length
  if (out.length <= limit) return out
  const head = Math.ceil(limit / 2)
  const tail = Math.floor(limit / 2)
  return tail > 0 ? [...out.slice(0, head), ...out.slice(-tail)] : out.slice(0, head)
}

export async function buildInventory(result, { candidateIds = null, cache = null } = {}) {
  const { artifacts, home, platform } = result
  // "包含活跃会话" (--force) must flow through to the UI: recently-locked
  // file sessions stay unselectable only when force is off.
  const force = result.options?.force === true
  const protectedIds = result.options?.protectedIds
  const protectedSet = Array.isArray(protectedIds) && protectedIds.length > 0
    ? new Set(protectedIds.map(String)) : null
  const hints = await workspaceHints(home, platform)
  const enriched = []
  // 单次 inventory 内复用：索引文件只读一次、只 stat 一次。
  const indexMemo = new Map()
  const statMemo = new Map()

  for (const artifact of artifacts) {
    let title = ''
    let cwd = null
    let project = null
    const primary = artifact.primary
    const id = artifact.id || stableId(artifact.source || '', String(primary))

    // Shared databases: supported schemas expand into per-session rows (SQL
    // deletion with a mandatory backup); unsupported ones stay report-only.
    if (artifact.kind === 'db') {
      // One unreadable/corrupt shared DB must degrade that source to
      // report-only, never fail the whole inventory.
      let rows = null
      if (SUPPORTED_DB_SOURCES.has(artifact.source)) {
        try { rows = await listSessions(primary) } catch { rows = null }
      }
      // Whole-file cleaning: sources whose shared DB is the only handle on the
      // data (Trae state.vscdb, Doubao chat LevelDB) and expose no per-session
      // path. The FILE moves to the quarantine verbatim and can be restored —
      // never an in-place rewrite.
      if (artifact.dbFileCleanable === true) {
        const isCandidate = candidateIds === null || candidateIds.has(id)
        // 正在写入的整库（对应应用在运行）与活跃文件会话同语义：不勾选
        // 「包含活跃会话」既不列出也不可清理——运行中抽走它的状态存储会
        // 让应用在已搬走的文件句柄上继续写，重启后状态全丢。
        const live = artifact.active === true
        enriched.push({
          ...artifact,
          id,
          title: normalizeTitle(artifact.sessionId || path.basename(primary)),
          project: null,
          projectLabel: '共享数据库',
          candidate: isCandidate,
          safe: isCandidate && !artifact.unsafe && (!live || force),
          selectable: isCandidate && !artifact.unsafe && (!live || force),
          readOnly: false,
          active: live,
          wholeFile: true,
          note: live && force ? '最近 10 分钟有写入，对应应用可能正在运行' : '整库移入隔离区（可恢复）；对应应用的状态会被重置',
        })
        continue
      }
      if (rows === null || rows.length === 0) {
        enriched.push({
          ...artifact,
          id,
          title: normalizeTitle(artifact.sessionId || path.basename(primary)),
          project: null,
          projectLabel: '共享数据库',
          candidate: false,
          safe: false,
          selectable: false,
          readOnly: true,
          active: false,
          note: rows === null ? '共享状态库不做库内清理，仅报告占用' : '库内没有可识别会话',
        })
        continue
      }
      const opts = result.options || {}
      const withinFilters = (ageDays, sizeBytes) => opts.all
        || ((ageDays ?? Infinity) >= (opts.olderThanDays ?? 0) && (sizeBytes ?? 0) >= (opts.minSize ?? 0))
      for (const row of rows) {
        const ageDays = row.updatedAtMs ? (Date.now() - row.updatedAtMs) / 86_400_000 : Infinity
        // A session written within the active window is probably the live
        // session of a running agent — hidden unless 包含活跃会话 is checked.
        const hot = Boolean(row.updatedAtMs && (Date.now() - row.updatedAtMs) < ACTIVE_WINDOW_MS)
        if (hot && !force) continue
        const within = withinFilters(ageDays, row.bytes)
        const childId = stableId(artifact.source || '', artifact.primary + '#' + row.id)
        // 受保护的库内会话行与文件会话同语义：永久不可选（右键菜单对两类
        // 工件都提供保护入口，此处若不过滤会让整批 clean 被硬拒绝拖垮）。
        const isProtectedRow = protectedSet?.has(childId) === true
        const project = projectFromPath(row.directory)
        enriched.push({
          id: childId,
          kind: 'db-session',
          source: artifact.source,
          sourceLabel: artifact.sourceLabel,
          sessionId: row.id,
          title: row.title || `未命名会话 ${row.id.slice(0, 8)}`,
          cwd: row.directory,
          project,
          projectLabel: project || '未分组',
          primary: artifact.primary,
          root: artifact.root,
          paths: [],
          dbFile: artifact.primary,
          dbSessionId: row.id,
          isDir: false,
          sizeBytes: row.bytes,
          fileCount: row.messageCount,
          mtimeMs: row.updatedAtMs,
          ageDays,
          unsafe: false,
          recentLock: false,
          indexed: false,
          archived: false,
          active: hot,
          candidate: within && !isProtectedRow,
          safe: within && !isProtectedRow && (!hot || opts.force === true),
          selectable: within && !isProtectedRow && (!hot || opts.force === true),
          readOnly: false,
          note: isProtectedRow
            ? '受保护（右键可取消保护）'
            : (hot ? '最近 10 分钟有写入，疑似使用中的会话' : null),
        })
      }
      continue
    }

    // 伴生文件（标题 / cwd 的读取来源）：见 companionFilesOf。
    const companionFiles = await companionFilesOf(artifact)

    for (const file of companionFiles) {
      const name = path.basename(file)
      const lower = name.toLowerCase()
      if (lower.endsWith('.pbtxt')) {
        // protobuf 文本格式的标题注解（Antigravity annotations/<id>.pbtxt：
        // `title: "…"`，重命名后同步的权威标题）。此前这段解析嵌在只认
        // meta/summary 等文件名的分支里，<id>.pbtxt 永远走不到。
        const text = await readTextBounded(file)
        // \b：不要让 `subtitle:` / `ai_title:` 之类的字段被当成标题。
        const match = String(text || '').match(/\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/)
        if (match) {
          try { title ||= normalizeTitle(JSON.parse(`"${match[1]}"`)) } catch { /* 转义不规范：放弃 */ }
        }
        continue
      }
      if (artifact.source === 'kimi' && lower === 'state.json') {
        // Kimi：只有用户改过的名字才算标题（custom_title，或 isCustomTitle 时的
        // title）；自动标题可能是占位文案，留给正文首问。
        const value = await readJson(file)
        if (value) {
          const custom = (typeof value.custom_title === 'string' && value.custom_title.trim())
            || (value.isCustomTitle === true && typeof value.title === 'string' ? value.title.trim() : '')
          if (custom) title ||= normalizeTitle(custom)
          cwd ||= cwdFromRecord(value)
        }
        continue
      }
      if (/(^|\.)(meta|summary|state|sessions|titles)\.json$/i.test(name)
        || lower === 'meta.json' || lower === 'summary.json'
        || lower === 'state.json' || lower === '.titles.json') {
        const value = await readJson(file)
        if (value) {
          title ||= normalizeTitle(firstText(value, ['title', 'custom_title', 'generated_title', 'thread_name', 'name', 'session_summary']))
          cwd ||= cwdFromRecord(value)
        }
      }
    }

    // Active file sessions (recent .lock, or transcript written inside the
    // active window) are the live session of a running agent — hidden unless
    // 包含活跃会话 is checked.
    if (artifact.active && !force) continue

    // 项目目录标识只取决于路径布局，缓存命中与否都现算（开销可忽略）。
    const layout = layoutProject(primary, artifact.source, artifact.root || path.dirname(primary))
    // 扫描缓存：mtime+size 指纹未变时直接复用上次解析的标题/cwd/项目，
    // 跳过伴生读取、记录解析与索引查找（大会话库的主要扫描开销）。
    // 索引文件的指纹同样参与命中判定：用户在客户端里改了会话名（只动索引、
    // 不动会话文件）后，下一次扫描必须拿到新标题。
    const cacheKey = `${artifact.source}|${primary}`
    const cached = cache?.entries?.[cacheKey]
    const readers = indexReaders(artifact, home, platform)
    const stamp = await indexStamp(readers, statMemo)
    const cacheHit = Boolean(cached
      && cached.mtimeMs === artifact.mtimeMs
      && cached.sizeBytes === artifact.sizeBytes
      && cached.index === stamp)
    let sessionIdOverride = null
    if (cacheHit) {
      title = cached.title || ''
      cwd = cached.cwd ?? null
      project = cached.project ?? null
      if (artifact.source === 'jcode' && typeof cached.sessionId === 'string') {
        sessionIdOverride = cached.sessionId
      }
    } else {
    const recordFiles = transcriptListOf(artifact, companionFiles)
    let records = []
    for (const file of recordFiles.slice(0, 4)) {
      // .zstd/.zst（DSH、Codex 压缩归档）解压后按头/尾窗口解析，与裸 JSONL 同口径。
      records.push(...await recordsOfFile(file))
      if (records.length > 400) break
    }
    // jcode：真实会话 id 在快照本体（session.id），文件名主干只是回退（上游同口径）
    // codex：session_index.jsonl 以 session_meta.payload.id 为键，而文件名主干是
    // rollout-<时间>-<id>；不提取真实 id 会让索引标题永远取不到。
    // 注意：sessionIdOverride 在上方缓存分支声明（外层作用域）——
    // 此处只赋值不再声明，否则缓存未命中路径的赋值会被遮蔽丢失。
    if (artifact.source === 'jcode' || artifact.source === 'codex') {
      for (const record of records) {
        const candidate = artifact.source === 'jcode'
          ? (record?.id)
          : (record?.payload?.id ?? record?.payload?.session_id)
        if (typeof candidate === 'string' && candidate) { sessionIdOverride = candidate; break }
      }
    }
    // codex 压缩归档解不出 session_meta 时，会话 id 仍能从文件名里的 thread id 取到。
    if (artifact.source === 'codex' && !sessionIdOverride) sessionIdOverride = codexIdFromName(primary)
    if (artifact.source === 'qwen') {
      // 项目 / cwd 只取 workspace-directories 里的真实工作目录（见 realWorkspaceDir）：
      // slug 目录名是存储层混写，记录里的 cwd 是千问的临时工作区，都不能当项目。
      for (const record of records) {
        if (!record || record.type !== 'workspace-directories') continue
        const workspace = realWorkspaceDir(record.directories)
        if (workspace) { cwd = workspace; break }
      }
    } else {
      for (const record of records) cwd ||= cwdFromRecord(record)
    }
    if (records.length > 0) {
      // Antigravity 的转录记录本身不带 cwd：工作目录从工具调用的 Cwd 参数取。
      if (artifact.source === 'antigravity' && !cwd) cwd = dominantCwdFromToolCalls(records)
      // Gemini CLI 的整文件 JSON：{ directories, messages: [{ type, content }] }——对话
      // 记录嵌在 messages 里，通用提取看不到；首条 user 消息的 parts 文本即标题，
      // directories[0] 是会话目录（上游同口径）。
      if (artifact.source === 'gemini') {
        const chat = records.find((r) => r && typeof r === 'object' && Array.isArray(r.messages))
        if (chat) {
          cwd ||= (Array.isArray(chat.directories) ? chat.directories : [])
            .find((value) => typeof value === 'string' && value) || null
          title ||= firstUserTitle(chat.messages, (message) => (message && message.type === 'user' ? contentText(message.content) : ''))
        }
      }
      // Explicit title events win over the first user prompt. Renames are
      // usually appended near the tail, so scan backwards.
      for (let i = records.length - 1; i >= 0; i--) {
        const explicit = explicitTitleFromRecord(records[i], artifact.source)
        if (explicit) { title = explicit; break }
      }
      title ||= firstUserTitle(records, (record) => userTextFromRecord(record, artifact.source))
    }

    const maps = await indexMaps(artifact, home, indexMemo, platform)
    for (const map of maps.values()) {
      // 索引键用真实会话 id（codex 的文件名主干不含真实 id）；不改变输出
      // 的 sessionId 字段——删除路由与索引同步依赖 scan 层的文件名主干。
      // kimi 的映射（kimi.json / workspaces.json）以会话目录的上一级目录名为键。
      const key = artifact.source === 'kimi'
        ? path.basename(path.dirname(primary))
        : (artifact.source === 'codex' && sessionIdOverride)
          ? sessionIdOverride
          : (artifact.sessionId || path.basename(primary).replace(/\.(jsonl|json)$/i, ''))
      const entry = map.get(key)
      // 索引里的标题（用户在客户端改过的名字）优先于正文首问——原先用 ||=
      // 导致正文标题已占位后索引永远无法覆盖。
      if (typeof entry === 'string') title = normalizeTitle(entry) || title
      else if (entry && typeof entry === 'object') {
        title = normalizeTitle(entry.title) || title
        cwd ||= typeof entry.cwd === 'string' ? entry.cwd : null
      }
    }

    project = projectFromPath(cwd)
    project ||= layout?.label ?? null
    // Logs/caches are project-level rows themselves: each directory is a
    // sibling parent of the client's session projects, never nested inside one.
    if (artifact.kind === 'aux') {
      project = artifact.sourceLabel || path.basename(primary)
      cwd = primary
    }
    if (cache) {
      cache.entries[cacheKey] = {
        mtimeMs: artifact.mtimeMs,
        sizeBytes: artifact.sizeBytes,
        index: stamp,
        title,
        cwd,
        project,
        sessionId: artifact.source === 'jcode' ? sessionIdOverride : undefined,
        at: new Date().toISOString(),
      }
      cache.dirty = true
    }
    }

    // 记录里没有 cwd 时，slug 能在已知工作区（~/.claude.json 的 projects、DSH 的
    // workspace.json）里对上真实路径就用它：Claude 的目录名把非字母数字都换成 '-'，
    // 按 '-' 拆开还原出的路径在带连字符 / 点的目录名上是错的（my-project →
    // my/project）。放在缓存分支之外、每次现算：.claude.json 被 Claude Code 频繁
    // 改写，不能进缓存指纹（见 indexReaders 的 staleOk），它变了缓存条目不会失效。
    // （此前这段逻辑拿"已解码的项目名"去比对 /^--.*--$/，永远匹配不上，是死代码。）
    if (!cwd && layout?.key?.startsWith('slug:')
      && (artifact.source === 'claude' || artifact.source === 'cherrystudio')) {
      const resolved = resolveClaudeProject(layout.key.slice('slug:'.length), hints)
      if (resolved) {
        cwd = resolved
        project = projectFromPath(cwd)
      }
    }

    const isCandidate = candidateIds === null || candidateIds.has(id)
    title ||= normalizeTitle(sessionIdOverride || artifact.sessionId || basename(primary))
    enriched.push({
      ...artifact,
      id,
      // codex 保留文件名主干（删除路由依赖），jcode 用快照真实 id。
      sessionId: artifact.source === 'jcode' && sessionIdOverride ? sessionIdOverride : artifact.sessionId,
      title,
      cwd,
      project,
      projectKey: layout?.key || null,
      projectLabel: project ? project : '未分组',
      candidate: isCandidate,
      active: artifact.active === true,
      safe: isCandidate && artifact.kind !== 'db' && !artifact.unsafe && (!artifact.active || force) && !artifact.indexed,
      selectable: isCandidate && artifact.kind !== 'db' && !artifact.unsafe && (!artifact.active || force),
    })
  }

  const AGENT_LABELS = {
    zcode: 'ZCode', qoder: 'Qoder', dsh: 'DSH', claude: 'Claude Code',
    codex: 'Codex', opencode: 'opencode',
  }
  // Prefer the primary source's own label so a future aux dir whose agentId
  // is missing here still shows the client name, never a raw log-dir name.
  const primaryLabel = (id) => result.sources.find((s) => s.id === id)?.label
  // 分组归并：Tab/分类层把子来源并进所属客户端大类。条目自身的 source 字段
  // 保持不变（删除路由与测试契约依赖 zcode-tasks），只影响展示分组。
  const SOURCE_GROUPS = { 'zcode-tasks': 'zcode' }
  const bySource = new Map()
  for (const artifact of enriched) {
    // Logs/caches join their owning client (ZCode CLI logs -> ZCode, etc.),
    // so the tab strip shows one ZCode label with all its projects under it.
    // ZCode 任务台账（tasks-index）同样并入 ZCode 大类。
    const sourceId = SOURCE_GROUPS[artifact.source]
      || (artifact.kind === 'aux' ? (artifact.agentId || 'aux') : artifact.source)
    const sourceLabel = primaryLabel(sourceId)
      || (artifact.kind === 'aux'
        ? (AGENT_LABELS[sourceId] || artifact.sourceLabel || '日志/缓存')
        : (artifact.sourceLabel || artifact.source))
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


  const sources = [...bySource.values()].map((source) => {
    for (const artifact of source.artifacts) {
      const key = projectKeyOf(artifact)
      const project = source.projects.get(key) || {
        key,
        label: artifact.projectLabel,
        cwd: artifact.cwd || null,
        artifacts: [],
        bytes: 0,
      }
      project.artifacts.push(artifact)
      project.bytes += artifact.sizeBytes
      source.projects.set(key, project)
    }
    return {
      id: source.id,
      label: source.label,
      found: source.found,
      count: source.artifacts.length,
      bytes: source.bytes,
      projects: [...source.projects.values()].map((project) => ({
        ...project,
        artifacts: project.artifacts.map((artifact) => ({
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
          unsafe: artifact.unsafe,
          recentLock: artifact.recentLock,
          indexed: artifact.indexed,
          active: artifact.active === true,
          sizeBytes: artifact.sizeBytes,
          ageDays: artifact.ageDays,
          selectable: artifact.selectable,
          safe: artifact.safe,
          readOnly: artifact.kind === 'db' && artifact.wholeFile !== true,
          wholeFile: artifact.wholeFile === true,
          dbFile: artifact.dbFile ?? null,
          dbSessionId: artifact.dbSessionId ?? null,
          generation: artifact.generation ?? null,
          project: artifact.project ?? null,
          projectLabel: artifact.projectLabel ?? null,
          cwd: artifact.cwd ?? null,
          note: artifact.note ?? (isProtectedArtifact(artifact, protectedSet) ? '受保护（右键可取消保护）' : null),
          flags: [
            artifact.kind === 'db' && artifact.wholeFile !== true ? 'report-only' : null,
            artifact.kind === 'db-session' ? 'db-session' : null,
            artifact.wholeFile ? 'whole-file' : null,
            artifact.active ? 'active' : null,
            artifact.indexed ? 'indexed' : null,
            artifact.unsafe ? 'unsafe' : null,
            isProtectedArtifact(artifact, protectedSet) ? 'protected' : null,
            !artifact.candidate ? 'filtered' : null,
          ].filter(Boolean),
        })),
      })),
    }
  })

  return {
    generatedAt: result.generatedAt,
    platform: result.platform,
    home: result.home,
    options: result.options,
    summary: result.summary,
    roots: result.roots,
    missingRoots: result.missingRoots.length,
    errors: result.errors,
    sources: sources.sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label)),
  }
}
