// SQLite shared-database support: per-session metadata listing and surgical
// per-session deletion (with a mandatory full-file backup taken first).
//
// Families (mirroring dsh-chat-import table layouts):
//   opencode-v1 : session/message/part           (zcode, opencode, mimocode, kilocode, teleagent)
//   opencode-v2 : session_v2/session_message     (opencode 2.x)
//   goose       : sessions/messages              (sub_agent rows = children)
//   zed         : threads (single table, zstd blob per row)
//   crush       : sessions/messages/read_files
//   hermes      : sessions/messages
//   trae        : state.vscdb ItemTable key/value with JSON-embedded sessions
//                 (deletion = JSON rewrite; requires Trae to be fully closed)
// Doubao (Chromium LevelDB) is NOT supported here: rewriting LevelDB records
// is not safely feasible, so it stays report-only.

import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { lstatOrNull } from './util.mjs'

function openDatabase(file, { readOnly = true } = {}) {
  const mod = process.getBuiltinModule('node:sqlite')
  if (!mod?.DatabaseSync) throw new Error('当前 Node.js 缺少 node:sqlite（需要 Node.js 22.13+），无法读取共享库')
  const db = new mod.DatabaseSync(file, readOnly ? { readOnly: true } : {})
  // 读写路径统一设 busy_timeout：应用持有写锁时读操作等待而不是立即 SQLITE_BUSY
  try { db.exec('PRAGMA busy_timeout = 10000') } catch { /* 只读连接个别版本可能拒绝 */ }
  return db
}

function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name)))
}

function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)))
}

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? Math.trunc(value) : Math.trunc(value * 1000)
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return toMs(numeric)
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return null
}

function quoteSqlString(value) {
  return "'" + String(value).replaceAll("'", "''") + "'"
}

const TRAE_KEY_EXACT = [
  'memento/icube-ai-agent-storage',
  'chat.ChatSessionStore.index',
  'ChatStore',
]
const TRAE_KEY_LIKE = ['%icube-ai-chat-storage-%', '%icube-ai-ng-chat-storage-%']
const TRAE_ID_KEYS = ['sessionId', 'id', 'uuid', 'session_id']
const TRAE_TITLE_KEYS = ['title', 'name', 'topic', 'summary']
const TRAE_DIR_KEYS = ['cwd', 'directory', 'workspacePath', 'workspace', 'projectPath']
const TRAE_TIME_KEYS = ['createdAt', 'created_at', 'createTime', 'created', 'startTime', 'timestamp', 'updatedAt', 'updated_at']

// Per-family shape descriptors used by listing and deletion.
const FAMILIES = {
  'opencode-v1': {
    sessions: 'session',
    parentCols: ['parent_id'],
    messages: { table: 'message', sessionCol: 'session_id', dataCols: ['data'] },
    parts: { table: 'part', via: { table: 'message', linkCol: 'message_id', sessionCol: 'session_id', dataCols: ['data'] } },
  },
  'opencode-v2': {
    sessions: 'session_v2',
    parentCols: [],
    messages: { table: 'session_message', sessionCol: 'session_id', dataCols: ['data'] },
    parts: null,
  },
  // ZCode v2 任务台账：会话是 tasks 表的一行（主键 task_id），没有消息表，
  // 附属信息分散在 task_group_members / task_group_admissions /
  // session_creation_commands / automation_runs 里（见 deleteZcodeTaskSessions）。
  'zcode-tasks': {
    sessions: 'tasks',
    idCol: 'task_id',
    parentCols: [],
    messages: null,
    parts: null,
  },
  goose: {
    sessions: 'sessions',
    parentCols: ['parent_session_id'],
    messages: { table: 'messages', sessionCol: 'session_id', dataCols: ['content_json'] },
    parts: null,
  },
  zed: {
    sessions: 'threads',
    parentCols: ['parent_id'],
    messages: null,
    parts: null,
  },
  crush: {
    sessions: 'sessions',
    parentCols: ['parent_session_id'],
    messages: { table: 'messages', sessionCol: 'session_id', dataCols: ['parts'] },
    parts: null,
  },
  hermes: {
    sessions: 'sessions',
    parentCols: [],
    messages: { table: 'messages', sessionCol: 'session_id', dataCols: null },
    parts: null,
  },
  trae: {
    sessions: 'ItemTable',
    parentCols: [],
    messages: null,
    parts: null,
  },
}

/**
 * Detect the database family. Returns { family, ...familyDescriptor, tables? }
 * or null when the file is missing / not SQLite / has no recognizable session storage.
 */
export async function detectSqliteFamily(file) {
  const st = await lstatOrNull(file)
  if (!st || !st.isFile()) return null
  let db
  try { db = openDatabase(file) } catch { return null }
  try {
    const tables = tableNames(db)
    let family = null
    if (tables.has('session') && columnsOf(db, 'session').has('id')) {
      family = 'opencode-v1'
    } else if (tables.has('tasks') && columnsOf(db, 'tasks').has('task_id')
      && (columnsOf(db, 'tasks').has('workspace_path') || columnsOf(db, 'tasks').has('workspace_key'))) {
      family = 'zcode-tasks'
    } else if (tables.has('session_v2') && columnsOf(db, 'session_v2').has('id')) {
      family = 'opencode-v2'
    } else if (tables.has('sessions') && tables.has('messages')) {
      const sCols = columnsOf(db, 'sessions')
      if (sCols.has('id') && sCols.has('working_dir') && sCols.has('session_type')) {
        family = 'goose'
      } else if (sCols.has('id') && sCols.has('parent_session_id') && sCols.has('summary_message_id')) {
        family = 'crush'
      } else if (sCols.has('id')) {
        family = 'hermes'
      }
    } else if (tables.has('threads') && columnsOf(db, 'threads').has('summary')) {
      family = 'zed'
    } else if (tables.has('ItemTable')) {
      // Trae state.vscdb: only when a Trae chat-storage key family is present.
      const like = TRAE_KEY_LIKE.map(() => 'key LIKE ?').join(' OR ')
      const exact = TRAE_KEY_EXACT.map(() => 'key = ?').join(' OR ')
      const row = db.prepare(
        `SELECT key FROM ItemTable WHERE (${like}) OR (${exact}) LIMIT 1`,
      ).all(...TRAE_KEY_LIKE, ...TRAE_KEY_EXACT)
      if (row.length > 0) family = 'trae'
    }
    if (!family) return null
    const desc = FAMILIES[family]
    return {
      family,
      ...desc,
      tables: {
        sessions: desc.sessions || null,
        messages: desc.messages?.table || null,
        parts: desc.parts?.table || null,
      },
    }
  } catch {
    // Not a SQLite database / corrupted / locked: treat as unsupported.
    return null
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

function pickExpr(cols, candidates) {
  const found = candidates.find((c) => cols.has(c))
  return found ? `"${found}"` : 'NULL'
}

/** Per-session rows for the selection UI. Returns null when unsupported. */
export async function listSqliteSessions(file) {
  const fam = await detectSqliteFamily(file)
  if (!fam) return null
  if (fam.family === 'trae') return listTraeStateSessions(file)

  const db = openDatabase(file)
  try {
    const sTable = fam.tables.sessions
    const sCols = columnsOf(db, sTable)
    const idCol = fam.idCol || 'id'
    const titleExpr = pickExpr(sCols, ['title', 'name', 'summary'])
    const dirExpr = pickExpr(sCols, ['directory', 'cwd', 'working_dir', 'workspace_path'])
    const createdExpr = pickExpr(sCols, ['time_created', 'created_at', 'started_at'])
    const updatedExpr = pickExpr(sCols, ['time_updated', 'updated_at', 'ended_at'], ) || createdExpr
    const parentCol = (fam.parentCols || []).find((c) => sCols.has(c)) || null
    const where = parentCol ? ` WHERE "${parentCol}" IS NULL OR "${parentCol}" = ''` : ''
    let rows = db.prepare(
      `SELECT * FROM ${sTable}${where}`,
    ).all()

    if (fam.family === 'goose') {
      rows = rows.filter((r) => r.session_type !== 'sub_agent' && r.session_type !== 'hidden')
    }
    if (fam.family === 'crush') {
      rows = rows.filter((r) => !(typeof r.id === 'string' && r.id.startsWith('title-')))
    }

    // Per-session byte usage from the message table (or inline blob for zed).
    const bytes = new Map()
    const counts = new Map()
    if (fam.family === 'zed') {
      for (const row of rows) {
        const dataCol = 'data'
        if (row[dataCol] !== undefined) {
          const blob = row[dataCol]
          bytes.set(String(row.id), blob ? blob.length || Buffer.byteLength(String(blob)) : 0)
        }
      }
    } else if (fam.tables.messages && tables(db).has(fam.tables.messages)) {
      const mTable = fam.tables.messages
      const mCols = columnsOf(db, mTable)
      const sessionCol = (fam.messages && fam.messages.sessionCol) || 'session_id'
      if (mCols.has(sessionCol)) {
        const dataCols = (fam.messages && fam.messages.dataCols) || [...mCols].filter((c) => c !== sessionCol && c !== 'id')
        const sumExpr = dataCols
          .filter((c) => mCols.has(c))
          .map((c) => `LENGTH(CAST(COALESCE("${c}",'') AS BLOB))`)
          .join(' + ')
        if (sumExpr) {
          for (const row of db.prepare(
            `SELECT "${sessionCol}" AS sid, COUNT(*) AS cnt, SUM(${sumExpr}) AS bytes FROM ${mTable} GROUP BY "${sessionCol}"`,
          ).all()) {
            bytes.set(String(row.sid), Number(row.bytes) || 0)
            counts.set(String(row.sid), Number(row.cnt) || 0)
          }
        }
      }
    }

    return rows.map((row) => {
      const id = String(row[idCol])
      const updatedAtMs = toMs(row[updatedExpr.replace(/"/g, '')])
      const createdAtMs = toMs(row[createdExpr.replace(/"/g, '')])
      const directory = typeof row[dirExpr.replace(/"/g, '')] === 'string' ? row[dirExpr.replace(/"/g, '')] : null
      return {
        id,
        title: typeof row[titleExpr.replace(/"/g, '')] === 'string' && row[titleExpr.replace(/"/g, '')].trim()
          ? row[titleExpr.replace(/"/g, '')].trim() : '',
        directory,
        bytes: bytes.get(id) || 0,
        messageCount: counts.get(id) || 0,
        createdAtMs,
        updatedAtMs: updatedAtMs ?? createdAtMs,
      }
    })
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

function tables(db) {
  return tableNames(db)
}

// --- Trae state.vscdb (ItemTable JSON) --------------------------------------

function traeKeyRows(db) {
  const like = TRAE_KEY_LIKE.map(() => 'key LIKE ?').join(' OR ')
  const exact = TRAE_KEY_EXACT.map(() => 'key = ?').join(' OR ')
  return db.prepare(`SELECT key, value FROM ItemTable WHERE (${like}) OR (${exact})`).all(
    ...TRAE_KEY_LIKE, ...TRAE_KEY_EXACT,
  )
}

function decodeValue(value) {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
  return value === undefined || value === null ? '' : String(value)
}

function matchesTraeId(item, idSet) {
  if (!item || typeof item !== 'object') return null
  // 返回命中的会话 id（而非布尔）：统计口径按「不同会话数」计——同一个会话
  // 会同时出现在会话列表和 ChatSessionStore.index 等多个位置，按移除条目数
  // 统计会把 1 个会话虚报成 N 个
  const found = TRAE_ID_KEYS.find((k) => typeof item[k] === 'string' && idSet.has(item[k]))
  return found ? item[found] : null
}

function stripTraeSessions(node, idSet, stats, depth = 0) {
  if (depth > 12 || !node) return node
  if (Array.isArray(node)) {
    const kept = []
    for (const item of node) {
      const hit = matchesTraeId(item, idSet)
      if (hit !== null) { stats.removed++; stats.ids.add(String(hit)); continue }
      kept.push(stripTraeSessions(item, idSet, stats, depth + 1))
    }
    return kept
  }
  if (typeof node === 'object') {
    const out = {}
    for (const [key, value] of Object.entries(node)) {
      if (idSet.has(key) && value && typeof value === 'object') {
        stats.removed++; stats.ids.add(String(key)); continue
      }
      out[key] = stripTraeSessions(value, idSet, stats, depth + 1)
    }
    return out
  }
  return node
}

function collectTraeSessions(node, out, depth = 0) {
  if (depth > 12 || !node) return
  if (Array.isArray(node)) {
    for (const item of node) collectTraeSessions(item, out, depth + 1)
    return
  }
  if (typeof node !== 'object') return
  if (TRAE_ID_KEYS.some((k) => typeof node[k] === 'string' && node[k].trim())) {
    out.push(node)
  }
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') collectTraeSessions(value, out, depth + 1)
  }
}

/** Trae sessions stored inside state.vscdb ItemTable JSON values. */
export async function listTraeStateSessions(file) {
  const db = openDatabase(file)
  try {
    const byId = new Map()
    for (const row of traeKeyRows(db)) {
      let value
      try { value = JSON.parse(decodeValue(row.value)) } catch { continue }
      const items = []
      collectTraeSessions(value, items)
      for (const item of items) {
        const id = TRAE_ID_KEYS.map((k) => item[k]).find((v) => typeof v === 'string' && v.trim())
        if (!id) continue
        if (byId.has(id)) continue
        byId.set(id, {
          id,
          title: TRAE_TITLE_KEYS.map((k) => item[k]).find((v) => typeof v === 'string' && v.trim()) || '',
          directory: TRAE_DIR_KEYS.map((k) => item[k]).find((v) => typeof v === 'string' && v.trim()) || null,
          updatedAtMs: toMs(TRAE_TIME_KEYS.map((k) => item[k]).find((v) => v !== undefined && v !== null)),
          bytes: Buffer.byteLength(JSON.stringify(item), 'utf8'),
          storageKey: row.key,
        })
      }
    }
    return [...byId.values()]
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

/** Remove sessions (by id) from Trae state.vscdb JSON values. */
export async function deleteTraeStateSessions(file, sessionIds, { backupPath = null } = {}) {
  const ids = new Set(sessionIds.map(String))
  let usedBackupPath = null
  if (backupPath) {
    await createSqliteBackup(file, backupPath)
    usedBackupPath = backupPath
  }
  const db = openDatabase(file, { readOnly: false })
  const stats = { removed: 0, ids: new Set() }
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of traeKeyRows(db)) {
        let value
        try { value = JSON.parse(decodeValue(row.value)) } catch { continue }
        // 只重写本行真的有移除的 key：stats 是跨行累计值，直接比较会把无关行也重序列化
        const before = stats.removed
        const next = stripTraeSessions(value, ids, stats)
        if (stats.removed > before) {
          const isText = typeof row.value === 'string'
          const out = JSON.stringify(next)
          db.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run(
            isText ? out : Buffer.from(out, 'utf8'), row.key,
          )
        }
      }
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignored */ }
      throw new Error('Trae 库内删除失败（已回滚，未做任何修改）: ' + (err.message || err))
    }
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* busy */ }
    // deleted 按不同会话 id 数计（不是移除的 JSON 条目数）：同一会话会出现在
    // 会话列表、ChatSessionStore.index 等多处，GUI/活动日志的「库内会话 N 个」
    // 口径是会话数
    return { deleted: stats.ids.size, backupPath: usedBackupPath, family: 'trae' }
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

// --- ZCode v2 任务台账（tasks-index.sqlite） --------------------------------
//
// 这套台账的会话是 tasks 表的一行（主键 task_id），没有 message/part 表；
// 附属信息散在 task_group_members / task_group_admissions /
// session_creation_commands / automation_runs 里，按 task_id / session_id 引用。
//
// 不动 task_purge（删除标记，应用据此做后续清账）和 projects（项目本体），
// 否则会把项目结构或应用自己的清理状态一并改坏。

// 引用某个会话的行，列名只有这两种
const ZCODE_TASK_KEY_COLUMNS = ['task_id', 'session_id']
// 这些表不按会话删：tasks 单独处理，task_purge / projects 属于应用自身的账
const ZCODE_TASK_PROTECTED_TABLES = new Set(['tasks', 'task_purge', 'projects'])

/**
 * 按会话（tasks.task_id）从 ZCode v2 任务台账里删除。
 * 备份先行；tasks 本体与引用它的附属行一起删，避免应用里留下孤儿数据。
 */
export async function deleteZcodeTaskSessions(file, sessionIds, { backupPath = null } = {}) {
  const ids = [...new Set(sessionIds.map(String))].filter(Boolean)
  if (ids.length === 0) return { deleted: 0, backupPath: null, family: 'zcode-tasks' }

  let usedBackupPath = null
  if (backupPath) {
    await createSqliteBackup(file, backupPath)
    usedBackupPath = backupPath
  }

  let db
  try {
    db = openDatabase(file, { readOnly: false })
  } catch (err) {
    throw new Error('ZCode 任务台账被占用或无法写入（请先退出 ZCode 再重试）: ' + (err.message || err))
  }
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    const placeholders = ids.map(() => '?').join(',')
    const workspaces = new Set()
    let removed = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      const all = tableNames(db)
      if (!all.has('tasks')) throw new Error('目标库里没有 tasks 表，不是 ZCode 任务台账: ' + file)
      if (columnsOf(db, 'tasks').has('workspace_path')) {
        for (const row of db.prepare(
          `SELECT DISTINCT workspace_path AS p FROM tasks WHERE task_id IN (${placeholders})`,
        ).all(...ids)) {
          if (typeof row.p === 'string' && row.p.trim()) workspaces.add(row.p.trim())
        }
      }
      for (const table of all) {
        if (ZCODE_TASK_PROTECTED_TABLES.has(table)) continue
        const cols = columnsOf(db, table)
        const keyCol = ZCODE_TASK_KEY_COLUMNS.find((c) => cols.has(c))
        if (!keyCol) continue
        db.prepare(`DELETE FROM ${table} WHERE "${keyCol}" IN (${placeholders})`).run(...ids)
      }
      removed = Number(db.prepare(
        `DELETE FROM tasks WHERE task_id IN (${placeholders})`,
      ).run(...ids).changes)
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignored */ }
      throw new Error('库内删除失败（已回滚，未做任何修改）: ' + (err.message || err))
    }
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* busy */ }
    const removedWorkspaces = await removeEmptyDraftWorkspaces(file, db, workspaces)
    return { deleted: removed, backupPath: usedBackupPath, family: 'zcode-tasks', removedWorkspaces }
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

const DRAFT_WORKSPACE_RE = /^draft-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// ZCode 自己写在草稿目录里的标记，不算用户数据
const DRAFT_WORKSPACE_MANAGED = new Set(['.zcode-share-imports.json'])

/**
 * 删掉已经没有任何会话引用的空草稿目录（<dataBaseDir>\.zcode\workspace\draft-<uuid>）。
 * 目录里只要有别的东西就保留——草稿工作区可能存着 agent 生成的项目文件，不能连带删。
 * 返回真正删除的目录列表（供日志显示）。
 */
async function removeEmptyDraftWorkspaces(dbFile, db, workspaces) {
  if (workspaces.size === 0) return []
  const workspaceRoot = path.resolve(dbFile, '..', '..', 'workspace')
  const removed = []
  for (const dir of workspaces) {
    const target = path.resolve(dir)
    // 只认 .zcode\workspace\draft-<uuid>：绝不碰用户真实项目目录
    if (path.dirname(target).toLowerCase() !== workspaceRoot.toLowerCase()) continue
    if (!DRAFT_WORKSPACE_RE.test(path.basename(target))) continue
    const st = await lstatOrNull(target)
    if (!st || !st.isDirectory() || st.isSymbolicLink()) continue
    let stillUsed = true
    try {
      stillUsed = Number(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE workspace_path = ?').get(dir).n) > 0
    } catch { continue }
    if (stillUsed) continue
    let entries
    try { entries = await fsp.readdir(target, { withFileTypes: true }) } catch { continue }
    if (entries.some((entry) => !DRAFT_WORKSPACE_MANAGED.has(entry.name))) continue
    try {
      await fsp.rm(target, { recursive: true, force: true })
      removed.push(target)
    } catch { /* 目录被占用：留给下一次清理 */ }
  }
  return removed
}

/** 从整库备份找回 ZCode v2 台账里被删的会话（tasks 本体 + 引用它的附属行）。 */
export async function restoreZcodeTasksFromBackup(backupFile, liveFile, sessionIds = null) {
  if (!(await lstatOrNull(liveFile))) throw new Error('主库不存在: ' + liveFile)
  const backup = openDatabase(backupFile)
  const live = openDatabase(liveFile, { readOnly: false })
  const backupTables = tableNames(backup)
  if (!backupTables.has('tasks')) throw new Error('备份文件不是 ZCode 任务台账: ' + backupFile)
  try {
    let ids
    if (Array.isArray(sessionIds) && sessionIds.length > 0) {
      ids = [...new Set(sessionIds.map(String))]
      const ph = ids.map(() => '?').join(',')
      const found = backup.prepare(`SELECT task_id FROM tasks WHERE task_id IN (${ph})`).all(...ids)
      if (found.length !== ids.length) throw new Error('部分会话不在该备份中，无法恢复')
    } else {
      const backupIds = new Set(backup.prepare('SELECT task_id FROM tasks').all().map((r) => String(r.task_id)))
      const liveIds = new Set(live.prepare('SELECT task_id FROM tasks').all().map((r) => String(r.task_id)))
      ids = [...backupIds].filter((id) => !liveIds.has(id))
      if (ids.length === 0) return { restored: 0, ids: [] }
    }
    const ph = ids.map(() => '?').join(',')
    live.exec('PRAGMA busy_timeout = 10000')
    live.exec(`ATTACH DATABASE ${quoteSqlString(backupFile)} AS ascrestore`)
    live.exec('BEGIN IMMEDIATE')
    try {
      live.prepare(
        `INSERT OR REPLACE INTO main.tasks SELECT * FROM ascrestore.tasks WHERE task_id IN (${ph})`,
      ).run(...ids)
      for (const table of tableNames(live)) {
        if (ZCODE_TASK_PROTECTED_TABLES.has(table)) continue
        if (!backupTables.has(table)) continue
        const cols = columnsOf(live, table)
        const keyCol = ZCODE_TASK_KEY_COLUMNS.find((c) => cols.has(c))
        if (!keyCol) continue
        live.prepare(
          `INSERT OR REPLACE INTO main.${table} SELECT * FROM ascrestore.${table} WHERE "${keyCol}" IN (${ph})`,
        ).run(...ids)
      }
      live.exec('COMMIT')
    } catch (err) {
      try { live.exec('ROLLBACK') } catch { /* ignored */ }
      try { live.exec('DETACH DATABASE ascrestore') } catch { /* ignored */ }
      throw new Error('库内恢复失败（已回滚，主库未变）: ' + (err.message || err))
    }
    try { live.exec('DETACH DATABASE ascrestore') } catch { /* ignored */ }
    return { restored: ids.length, ids }
  } finally {
    try { backup.close() } catch { /* ignored */ }
    try { live.close() } catch { /* ignored */ }
  }
}

/** Consistent snapshot backup. Falls back to raw file copy when VACUUM INTO unavailable. */
export async function createSqliteBackup(file, backupPath) {
  await fsp.mkdir(path.dirname(backupPath), { recursive: true })
  let db
  try {
    db = openDatabase(file)
    db.exec(`VACUUM INTO ${quoteSqlString(backupPath)}`)
    await writeRestoreSidecar(backupPath, file)
    return { ok: true, mode: 'vacuum-into' }
  } catch (err) {
    try {
      let copied = false
      for (const suffix of ['', '-wal', '-shm']) {
        const src = file + suffix
        if (await lstatOrNull(src)) {
          await fsp.copyFile(src, backupPath + suffix)
          copied = true
        }
      }
      if (copied) {
        await writeRestoreSidecar(backupPath, file)
        return { ok: true, mode: 'file-copy' }
      }
      throw new Error('数据库备份失败: ' + (err.message || err))
    } catch (copyErr) {
      throw new Error('数据库备份失败: ' + (copyErr.message || copyErr))
    } finally {
      try { db?.close() } catch { /* ignored */ }
    }
  }
}

/** 备份旁写 .restore.json sidecar，记录主库绝对路径（restore-db 定位主库用）。 */
async function writeRestoreSidecar(backupPath, liveDb) {
  try {
    await fsp.writeFile(backupPath + '.restore.json', JSON.stringify({
      liveDb: path.resolve(liveDb),
      createdAt: new Date().toISOString(),
    }, null, 2))
  } catch { /* sidecar 失败不影响备份本体 */ }
}

/**
 * Delete sessions (and their messages/parts/children) inside the database.
 * A backup is MANDATORY and is taken before any write when backupPath is given.
 */
export async function deleteSqliteSessions(file, sessionIds, { backupPath = null } = {}) {
  const ids = [...new Set(sessionIds.map(String))].filter(Boolean)
  if (ids.length === 0) return { deleted: 0, backupPath: null }
  const fam = await detectSqliteFamily(file)
  if (!fam) throw new Error('该数据库不是可识别的会话库，拒绝删除: ' + file)
  if (fam.family === 'trae') {
    return deleteTraeStateSessions(file, ids, { backupPath })
  }
  if (fam.family === 'zcode-tasks') {
    return deleteZcodeTaskSessions(file, ids, { backupPath })
  }

  let usedBackupPath = null
  if (backupPath) {
    await createSqliteBackup(file, backupPath)
    usedBackupPath = backupPath
  }

  let db
  try {
    db = openDatabase(file, { readOnly: false })
  } catch (err) {
    throw new Error('数据库被占用或无法写入（请关闭对应的 Agent 窗口后重试）: ' + (err.message || err))
  }
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('BEGIN IMMEDIATE')
    try {
      const sTable = fam.tables.sessions
      const sCols = columnsOf(db, sTable)
      const parentCol = (fam.parentCols || []).find((c) => sCols.has(c)) || null
      const allIds = new Set(ids)
      if (parentCol) {
        const childStmt = db.prepare(`SELECT id FROM ${sTable} WHERE "${parentCol}" = ?`)
        for (const id of ids) {
          for (const row of childStmt.all(id)) allIds.add(String(row.id))
        }
      }
      const idList = [...allIds]
      const placeholders = idList.map(() => '?').join(',')

      // 1) opencode-style parts hang off messages via message_id — delete first.
      if (fam.tables.parts && tableNames(db).has(fam.tables.parts)) {
        const mTable = fam.tables.messages
        if (mTable && tableNames(db).has(mTable)) {
          db.prepare(
            `DELETE FROM ${fam.tables.parts} WHERE message_id IN (SELECT id FROM ${mTable} WHERE session_id IN (${placeholders}))`,
          ).run(...idList)
        }
      }
      // 2) every other table carrying a session_id column.
      for (const table of tableNames(db)) {
        if (table === sTable) continue
        const cols = columnsOf(db, table)
        if (cols.has('session_id')) {
          db.prepare(`DELETE FROM ${table} WHERE session_id IN (${placeholders})`).run(...idList)
        }
      }
      // 3) the session rows themselves.
      db.prepare(`DELETE FROM ${sTable} WHERE id IN (${placeholders})`).run(...idList)
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignored */ }
      throw new Error('库内删除失败（已回滚，未做任何修改）: ' + (err.message || err))
    }
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* busy */ }
    try { db.exec('VACUUM') } catch { /* busy: deleted pages are reused lazily */ }
    return { deleted: ids.length, backupPath: usedBackupPath, family: fam.family }
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

/** Purge Cline index rows (sessions.db) for cleaned file sessions. */
export async function purgeClineIndexRows(dbFile, sessionIds, { backupPath = null } = {}) {
  const ids = [...new Set(sessionIds.map(String))].filter(Boolean)
  if (ids.length === 0) return 0
  if (backupPath) await createSqliteBackup(dbFile, backupPath)
  let db
  try {
    db = openDatabase(dbFile, { readOnly: false })
  } catch (err) {
    throw new Error('Cline 索引库被占用或无法写入: ' + (err.message || err))
  }
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('BEGIN IMMEDIATE')
    try {
      const stmt = db.prepare('DELETE FROM sessions WHERE session_id = ?')
      let n = 0
      for (const id of ids) n += Number(stmt.run(id).changes)
      db.exec('COMMIT')
      return n
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignored */ }
      throw err
    }
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

/**
 * Purge WorkBuddy index rows (~/.workbuddy/workbuddy.db) for cleaned file
 * sessions. sessions.id 是主键（与 Cline 的 session_id 列不同），另外
 * session_usage 以 session_id 记录用量，一并清掉，避免应用里留下空标题条目。
 */
export async function purgeWorkBuddyIndexRows(dbFile, sessionIds, { backupPath = null } = {}) {
  const ids = [...new Set(sessionIds.map(String))].filter(Boolean)
  if (ids.length === 0) return 0
  if (backupPath) await createSqliteBackup(dbFile, backupPath)
  let db
  try {
    db = openDatabase(dbFile, { readOnly: false })
  } catch (err) {
    throw new Error('WorkBuddy 索引库被占用或无法写入: ' + (err.message || err))
  }
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('BEGIN IMMEDIATE')
    try {
      const tables = tableNames(db)
      if (!tables.has('sessions')) {
        throw new Error('目标库里没有 sessions 表，不是 WorkBuddy 索引库: ' + dbFile)
      }
      let n = 0
      const sessionsStmt = db.prepare('DELETE FROM sessions WHERE id = ?')
      const usageStmt = tables.has('session_usage')
        ? db.prepare('DELETE FROM session_usage WHERE session_id = ?')
        : null
      for (const id of ids) {
        n += Number(sessionsStmt.run(id).changes)
        if (usageStmt) usageStmt.run(id)
      }
      db.exec('COMMIT')
      return n
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignored */ }
      throw err
    }
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

/** List *.db / *.sqlite backup files under a directory (recursive). */
export async function listSqliteBackupFiles(rootDir) {
  const out = []
  async function visit(dir, depth) {
    if (depth > 6) return
    let entries
    try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { await visit(full, depth + 1); continue }
      if (entry.isFile() && /\.(db|sqlite)$/i.test(entry.name)) out.push(full)
    }
  }
  await visit(rootDir, 0)
  return out.sort()
}

/**
 * Restore sessions from a backup database into the live database.
 * Rows are copied verbatim (INSERT OR REPLACE) for the session table, every
 * table carrying a session_id column, and opencode-style parts via message_id.
 * sessionIds null = restore every session that exists in the backup but is
 * missing from the live database.
 */
export async function restoreSqliteSessionsFromBackup(backupFile, liveFile, sessionIds = null) {
  const fam = await detectSqliteFamily(backupFile)
  if (!fam) throw new Error('备份文件不是可识别的会话库: ' + backupFile)
  if (fam.family === 'trae') {
    throw new Error('Trae 的备份是整库快照：请关闭 Trae 后把备份 .db 文件复制回原路径即可还原，无法按会话合并。')
  }
  if (fam.family === 'zcode-tasks') {
    return restoreZcodeTasksFromBackup(backupFile, liveFile, sessionIds)
  }
  if (!(await lstatOrNull(liveFile))) throw new Error('主库不存在: ' + liveFile)
  const liveFam = await detectSqliteFamily(liveFile)
  if (!liveFam || liveFam.family !== fam.family) {
    throw new Error(`备份与主库家族不一致: ${fam.family} vs ${liveFam ? liveFam.family : 'unknown'}`)
  }

  const backup = openDatabase(backupFile)
  const live = openDatabase(liveFile, { readOnly: false })
  try {
    let ids
    if (Array.isArray(sessionIds) && sessionIds.length > 0) {
      ids = [...new Set(sessionIds.map(String))]
      const ph = ids.map(() => '?').join(',')
      const inBackup = backup.prepare(`SELECT id FROM ${fam.tables.sessions} WHERE id IN (${ph})`).all(...ids)
      if (inBackup.length !== ids.length) {
        throw new Error('部分会话不在该备份中，无法恢复')
      }
    } else {
      const backupIds = new Set(backup.prepare(`SELECT id FROM ${fam.tables.sessions}`).all().map((r) => String(r.id)))
      const liveIds = new Set(live.prepare(`SELECT id FROM ${fam.tables.sessions}`).all().map((r) => String(r.id)))
      ids = [...backupIds].filter((id) => !liveIds.has(id))
      if (ids.length === 0) return { restored: 0, ids: [] }
    }
    const ph = ids.map(() => '?').join(',')

    live.exec('PRAGMA busy_timeout = 10000')
    live.exec(`ATTACH DATABASE ${quoteSqlString(backupFile)} AS ascrestore`)
    live.exec('BEGIN IMMEDIATE')
    try {
      live.prepare(
        `INSERT OR REPLACE INTO main.${fam.tables.sessions} SELECT * FROM ascrestore.${fam.tables.sessions} WHERE id IN (${ph})`,
      ).run(...ids)
      for (const table of tableNames(live)) {
        if (table === fam.tables.sessions) continue
        const cols = columnsOf(live, table)
        if (cols.has('session_id')) {
          live.prepare(
            `INSERT OR REPLACE INTO main.${table} SELECT * FROM ascrestore.${table} WHERE session_id IN (${ph})`,
          ).run(...ids)
        }
      }
      if (fam.tables.parts) {
        live.prepare(
          `INSERT OR REPLACE INTO main.${fam.tables.parts}`
          + ` SELECT * FROM ascrestore.${fam.tables.parts}`
          + ` WHERE message_id IN (SELECT id FROM ascrestore.${fam.tables.messages} WHERE session_id IN (${ph}))`,
        ).run(...ids)
      }
      live.exec('COMMIT')
    } catch (err) {
      try { live.exec('ROLLBACK') } catch { /* ignored */ }
      try { live.exec('DETACH DATABASE ascrestore') } catch { /* ignored */ }
      throw new Error('库内恢复失败（已回滚，主库未变）: ' + (err.message || err))
    }
    try { live.exec('DETACH DATABASE ascrestore') } catch { /* ignored */ }
    return { restored: ids.length, ids }
  } finally {
    try { backup.close() } catch { /* ignored */ }
    try { live.close() } catch { /* ignored */ }
  }
}
