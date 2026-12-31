// Mac-native SQLite shared-database store: per-session listing, mandatory
// full-file backup, transactional per-session deletion, and restore.
//
// Families (same table layouts the upstream tools use):
//   opencode-v1 : session/message/part           (zcode, opencode, mimocode, kilocode, teleagent)
//   opencode-v2 : session_v2/session_message     (opencode 2.x)
//   goose       : sessions/messages              (sub_agent rows = children)
//   zed         : threads (single table, zstd blob per row)
//   crush       : sessions/messages/read_files
//   hermes      : sessions/messages
//   opencowork  : sessions/messages（openCoWork legacy content/sort_order 与
//                 NextCoWork parts/ordinal 两种签名共用一个家族；上游 0.26.5）
//
// Trae / VS Code-fork state.vscdb is NOT handled here on purpose: ItemTable is
// the application's ENTIRE key/value state store (not a session database),
// sessions live as JSON blobs inside arbitrary keys, per-session restore is
// impossible, and rewriting it while the app runs can corrupt the whole editor
// state. Such sources declare `dbFileCleanable` instead: the whole FILE is
// quarantined verbatim (and restorable) through the regular quarantine path —
// this module never writes to them; the only access is the read-only
// `traeDbHasSessions` probe (does this state.vscdb hold AI sessions at all?).
// Doubao (Chromium LevelDB) is likewise
// whole-file-only: rewriting LevelDB records is not safely feasible.
//
// Freshly written for the Mac engine; POSIX paths only.

import path from 'node:path'
import { existsSync, promises as fsp } from 'node:fs'
import { isInside, lstatOrNull, readdirOrNull } from './util.mjs'

function openDatabase(file, { readOnly = true } = {}) {
  const mod = process.getBuiltinModule('node:sqlite')
  if (!mod?.DatabaseSync) {
    throw new Error('当前 Node.js 缺少 node:sqlite（需要 Node.js 22.13+），无法读取共享库')
  }
  return new mod.DatabaseSync(file, readOnly ? { readOnly: true } : {})
}

function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name)))
}

function columnsOf(db, table, schema = 'main') {
  return new Set(db.prepare(`PRAGMA ${schema}.table_info(${quoteIdent(table)})`).all().map((r) => String(r.name)))
}

function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`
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
  // openCoWork / NextCoWork：legacy content+sort_order 与 next parts+ordinal
  // 两种签名共用一个家族（上游按表与关键列签名区分，不按应用版本）。
  // dataCols 同时列出两种消息体列，listSessions 按实际列过滤。
  opencowork: {
    sessions: 'sessions',
    parentCols: ['parent_session_id'],
    messages: { table: 'messages', sessionCol: 'session_id', dataCols: ['parts', 'content'] },
    parts: null,
  },
  // ZCode v2 任务台账：tasks 表即会话清单（每行一个任务），删除联动 CLI
  // 会话（db.sqlite）与空草稿工作区，走专用删除路径。
  'zcode-tasks': {
    sessions: 'tasks',
    parentCols: [],
    messages: null,
    parts: null,
  },
  // Trae CN / TRAE SOLO CN 新版客户端：ModularData/ai-agent/database.db
  // （上游 0.26.10）。会话正文专用库，库内按会话行删除并从备份补回。
  'trae-cn': {
    sessions: 'chat_session',
    parentCols: [],
    messages: { table: 'chat_message', sessionCol: 'session_id', dataCols: null },
    parts: null,
  },
}

export async function detectFamily(file) {
  const st = await lstatOrNull(file)
  if (!st || !st.isFile()) return null
  let db
  try { db = openDatabase(file) } catch { return null }
  try {
    const tables = tableNames(db)
    let family = null
    if (tables.has('session') && columnsOf(db, 'session').has('id')) {
      family = 'opencode-v1'
    } else if (tables.has('session_v2') && columnsOf(db, 'session_v2').has('id')) {
      family = 'opencode-v2'
    } else if (tables.has('sessions') && tables.has('messages')) {
      const sCols = columnsOf(db, 'sessions')
      if (sCols.has('id') && sCols.has('working_dir') && sCols.has('session_type')) {
        family = 'goose'
      } else if (sCols.has('id') && sCols.has('parent_session_id') && sCols.has('summary_message_id')) {
        family = 'crush'
      } else if (sCols.has('id') && sCols.has('workspace_id') && sCols.has('root_path_at_creation')) {
        // NextCoWork：workspace_id + root_path_at_creation 签名。
        family = 'opencowork'
      } else if (sCols.has('id') && sCols.has('working_folder') && sCols.has('created_at')) {
        // openCoWork legacy：working_folder 签名（须在 hermes 兜底之前）。
        family = 'opencowork'
      } else if (sCols.has('id')) {
        family = 'hermes'
      }
    } else if (tables.has('tasks') && tables.has('task_purge')) {
      const tCols = columnsOf(db, 'tasks')
      if (tCols.has('task_id') && tCols.has('workspace_key')) {
        family = 'zcode-tasks'
      }
    } else if (tables.has('chat_session') && tables.has('chat_message')
        && columnsOf(db, 'chat_session').has('session_id')
        && columnsOf(db, 'chat_message').has('session_id')) {
      family = 'trae-cn'
    } else if (tables.has('threads') && columnsOf(db, 'threads').has('summary')) {
      family = 'zed'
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
    return null
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

function pickExpr(cols, candidates) {
  const found = candidates.find((c) => cols.has(c))
  return found ? `"${found}"` : 'NULL'
}

/** 备份中 roots 的全部后代会话（子代理可嵌套，逐层下钻）。删除按级联进行，
 *  恢复也必须把后代一起带回，否则父会话回来了、子代理记录仍然缺失。 */
function descendantIdsIn(db, fam, roots) {
  const sCols = columnsOf(db, fam.tables.sessions)
  const parentCol = (fam.parentCols || []).find((c) => sCols.has(c))
  if (!parentCol) return []
  const childStmt = db.prepare(`SELECT id FROM ${quoteIdent(fam.tables.sessions)} WHERE ${quoteIdent(parentCol)} = ?`)
  const out = []
  const seen = new Set(roots)
  const queue = [...roots]
  while (queue.length > 0) {
    for (const row of childStmt.all(queue.shift())) {
      const childId = String(row.id)
      if (seen.has(childId)) continue
      seen.add(childId)
      out.push(childId)
      queue.push(childId)
    }
  }
  return out
}

/** Per-session rows for the selection UI. Returns null when unsupported. */
export async function listSessions(file) {
  const fam = await detectFamily(file)
  if (!fam) return null
  if (fam.family === 'zcode-tasks') {
    let db
    try { db = openDatabase(file) } catch { return null }
    try {
      const rows = db.prepare(
        'SELECT task_id, title, workspace_path, created_at, updated_at FROM tasks WHERE deleted = 0',
      ).all()
      return rows.map((r) => ({
        id: String(r.task_id),
        title: normalizeCell(r.title),
        directory: normalizeCell(r.workspace_path),
        createdAtMs: toMs(r.created_at),
        updatedAtMs: toMs(r.updated_at),
        bytes: 0,
        messageCount: 0,
      }))
    } finally {
      try { db.close() } catch { /* ignored */ }
    }
  }

  const db = openDatabase(file)
  try {
    const sTable = fam.tables.sessions
    const sCols = columnsOf(db, sTable)
    if (fam.family === 'trae-cn') {
      // 上游 0.26.10：chat_session 主键是 session_id（不是 id）；目录来自
      // project.absolute_path；软删除会话仍保存在源库中，这里只列未删除会话。
      let directories = new Map()
      if (tableNames(db).has('project') && columnsOf(db, 'project').has('project_id')
          && columnsOf(db, 'project').has('absolute_path')) {
        try {
          directories = new Map(
            db.prepare('SELECT project_id, absolute_path FROM project WHERE absolute_path IS NOT NULL')
              .all().map((r) => [String(r.project_id), r.absolute_path]),
          )
        } catch { /* project 缺失/损坏：目录留空 */ }
      }
      const rows = db.prepare(
        'SELECT * FROM chat_session'
        + (sCols.has('deleted_at') ? ' WHERE deleted_at IS NULL' : ''),
      ).all()
      // 正文体积按二级表聚合（general/task 的 content 可为 NULL）。
      const bodies = ['chat_message_general', 'chat_message_task'].filter((t) => tableNames(db).has(t))
      const statSql = bodies.length > 0
        ? `SELECT m.session_id AS session_id, COALESCE(SUM(${bodies.map((t) => `COALESCE(LENGTH(b_${t}.content), 0)`).join(' + ')}), 0) AS bytes, COUNT(*) AS n`
          + ' FROM chat_message m'
          + bodies.map((t) => ` LEFT JOIN ${t} b_${t} ON b_${t}.id = m.id`).join('')
          + ' GROUP BY m.session_id'
        : 'SELECT session_id, 0 AS bytes, COUNT(*) AS n FROM chat_message GROUP BY session_id'
      const stats = new Map(db.prepare(statSql).all().map((r) => [String(r.session_id), r]))
      return rows.map((row) => {
        const id = String(row.session_id ?? '')
        const createdAt = toMs(row.created_at)
        const updatedAt = toMs(row.updated_at) ?? createdAt
        const stat = stats.get(id)
        return {
          id,
          title: normalizeCell(row.session_title),
          directory: normalizeCell(directories.get(String(row.project_id ?? ''))),
          createdAtMs: createdAt,
          updatedAtMs: updatedAt,
          bytes: Number(stat?.bytes || 0),
          messageCount: Number(stat?.n || 0),
        }
      }).filter((row) => row.id)
    }
    const titleExpr = pickExpr(sCols, ['title', 'name', 'summary'])
    const dirExpr = pickExpr(sCols, ['directory', 'cwd', 'working_dir', 'root_path_at_creation', 'working_folder'])
    const createdExpr = pickExpr(sCols, ['time_created', 'created_at', 'started_at'])
    const updatedExpr = pickExpr(sCols, ['time_updated', 'updated_at', 'ended_at']) || createdExpr
    const parentCol = (fam.parentCols || []).find((c) => sCols.has(c)) || null
    const where = parentCol ? ` WHERE "${parentCol}" IS NULL OR "${parentCol}" = ''` : ''
    const rows = db.prepare(`SELECT * FROM ${sTable}${where}`).all()

    // openCoWork legacy：sessions.working_folder 为空时按 project_id 回退
    // projects.working_folder（上游 0.26.5 同款回退）。
    let projectsMap = null
    if (fam.family === 'opencowork' && !sCols.has('workspace_id')
        && sCols.has('project_id') && tableNames(db).has('projects')) {
      try {
        projectsMap = new Map(
          db.prepare('SELECT * FROM projects').all().map((r) => [String(r.id), r]),
        )
      } catch { /* projects 缺失：跳过回退 */ }
    }

    const messages = fam.tables.messages && tableNames(db).has(fam.tables.messages)
      ? fam.tables.messages : null
    const mCols = messages ? columnsOf(db, messages) : new Set()
    const dataCols = fam.messages?.dataCols?.filter((c) => mCols.has(c)) || []
    const parts = fam.tables.parts && tableNames(db).has(fam.tables.parts)
      ? fam.tables.parts : null

    const out = []
    // 一次性聚合每会话的消息/部分体积：逐行查询在大库（上万会话）会退化为
    // O(N×M) 全表扫描；GROUP BY 让 listing 保持 O(表大小)。
    const msgMap = new Map()
    if (messages) {
      // Trae CN 的正文在 chat_message_general/chat_message_task.content（库侧
      // 二级表），chat_message 本身只是索引行——只统计索引行会低估。
      let sql = null
      if (fam.family === 'trae-cn') {
        const bodies = ['chat_message_general', 'chat_message_task'].filter((t) => tableNames(db).has(t))
        sql = bodies.length > 0
          ? `SELECT m.session_id AS session_id, COALESCE(SUM(${bodies.map((t) => `COALESCE(LENGTH(b_${t}.content), 0)`).join(' + ')}), 0) AS bytes, COUNT(*) AS n`
            + ` FROM ${messages} m`
            + bodies.map((t) => ` LEFT JOIN ${t} b_${t} ON b_${t}.id = m.id`).join('')
            + ' GROUP BY m.session_id'
          : `SELECT session_id, 0 AS bytes, COUNT(*) AS n FROM ${messages} GROUP BY session_id`
      } else {
        const lengthExprs = dataCols.map((c) => `COALESCE(LENGTH("${c}"), 0)`).join(' + ')
        sql = lengthExprs
          ? `SELECT session_id, COALESCE(SUM(${lengthExprs}), 0) AS bytes, COUNT(*) AS n FROM ${messages} GROUP BY session_id`
          : `SELECT session_id, 0 AS bytes, COUNT(*) AS n FROM ${messages} GROUP BY session_id`
      }
      const rowsAgg = db.prepare(sql).all()
      for (const r of rowsAgg) msgMap.set(String(r.session_id), r)
    }
    const partMap = new Map()
    if (parts && messages) {
      const rowsAgg = db.prepare(
        `SELECT m.session_id AS session_id, COALESCE(SUM(LENGTH(p.data)), 0) AS bytes FROM ${parts} p`
        + ` JOIN ${messages} m ON p.message_id = m.id GROUP BY m.session_id`,
      ).all()
      for (const r of rowsAgg) partMap.set(String(r.session_id), r)
    }
    for (const row of rows) {
      if (typeof row.id !== 'string' || !row.id) continue
      let bytes = 0
      let messageCount = 0
      if (messages) {
        const stat = msgMap.get(row.id)
        bytes += Number(stat?.bytes || 0)
        messageCount += Number(stat?.n || 0)
      }
      if (parts && messages) {
        bytes += Number(partMap.get(row.id)?.bytes || 0)
      }
      if (fam.family === 'zed') {
        bytes = Number(row.data?.length || 0)
      }
      let directory = normalizeCell(row[dirExpr.replace(/"/g, '')])
      if (fam.family === 'opencowork' && !directory && projectsMap && row.project_id != null) {
        // legacy 回退：working_folder 为空时取所属 project 的 working_folder。
        directory = normalizeCell(projectsMap.get(String(row.project_id))?.working_folder)
      }
      out.push({
        id: row.id,
        title: normalizeCell(row[titleExpr.replace(/"/g, '')]),
        directory,
        createdAtMs: toMs(row[createdExpr.replace(/"/g, '')]),
        updatedAtMs: toMs(row[updatedExpr.replace(/"/g, '')]) ?? toMs(row[createdExpr.replace(/"/g, '')]),
        bytes,
        messageCount,
      })
    }
    return out
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

function normalizeCell(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function tempSibling(file) {
  return `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

async function removeDatabaseSidecars(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    await fsp.rm(file + suffix, { force: true }).catch(() => {})
  }
}

/** True when the file can be opened as a SQLite database and has a schema table. */
async function isSqliteDatabase(file) {
  const st = await lstatOrNull(file)
  if (!st || !st.isFile()) return false
  let db
  try {
    db = openDatabase(file)
    db.prepare('SELECT count(*) FROM sqlite_master').get()
    return true
  } catch {
    return false
  } finally {
    try { db?.close() } catch { /* ignored */ }
  }
}

// ── Trae（VS Code 系）state.vscdb：只读探测 ───────────────────────────────────
// Trae Work 的会话存在 ItemTable 的少数几个键里（上游 sources/trae.mjs 同口径）。
// workspaceStorage 下大多数 state.vscdb 属于从没开过 AI 对话的工作区——它们只是
// 编辑器自己的状态存储，整库搬走只会白白重置编辑器状态。
const TRAE_STORAGE_KEY = 'memento/icube-ai-agent-storage'
const TRAE_FALLBACK_KEYS = [
  'chat.ChatSessionStore.index',
  'ChatStore',
  'memento/icube-ai-chat-storage-7467774676505887760',
  'memento/icube-ai-ng-chat-storage-7467774676505887760',
]
// 两个聊天存储家族的数字后缀随安装变化，按键名前缀并入；其余 icube-ai-*（遥测 /
// UI 状态）不是会话存储。
const TRAE_KEY_LIKE = ['%icube-ai-chat-storage-%', '%icube-ai-ng-chat-storage-%']
const TRAE_SESSION_ID_KEYS = ['sessionId', 'id', 'uuid', 'session_id']
const TRAE_SESSION_MESSAGE_KEYS = ['messages', 'chatMessages', 'history', 'messageList', 'entries']

function valuesOf(value) {
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object') return Object.values(value)
  return []
}

/** 会话键的 JSON 值 → 条目数组：外层包装数组，或 list / sessions / … 之类的列表
 *  字段；回退存储直接以会话 id 为键。 */
function traeSessionEntries(value) {
  if (Array.isArray(value)) return value
  if (!value || typeof value !== 'object') return []
  for (const key of ['list', 'sessions', 'conversations', 'entries', 'items', 'data']) {
    const entries = valuesOf(value[key])
    if (entries.length > 0) return entries
  }
  return Object.values(value).filter((item) => item && typeof item === 'object')
}

function traeEntryIsSession(entry) {
  if (!entry || typeof entry !== 'object') return false
  const hasId = TRAE_SESSION_ID_KEYS.some((key) => typeof entry[key] === 'string' && entry[key].trim())
  const hasMessages = TRAE_SESSION_MESSAGE_KEYS.some((key) => valuesOf(entry[key]).length > 0)
  return hasId && hasMessages
}

/** state.vscdb 里是否有 Trae 的 AI 会话数据（已知会话键里至少解析出一个带消息的
 *  会话）。只读打开；打不开（加密 / 损坏 / 被独占 / 没有 node:sqlite）、表结构不对、
 *  键在但列表为空，一律 false——清理工具宁可少列一个库，也不能把编辑器自身的
 *  状态存储当成"AI 会话"搬走。 */
export async function traeDbHasSessions(file) {
  const st = await lstatOrNull(file)
  if (!st || !st.isFile()) return false
  let db
  try {
    db = openDatabase(file)
    const columns = columnsOf(db, 'ItemTable')
    if (!columns.has('key') || !columns.has('value')) return false
    const keys = new Set([TRAE_STORAGE_KEY, ...TRAE_FALLBACK_KEYS])
    const family = db.prepare('SELECT key FROM ItemTable WHERE ' + TRAE_KEY_LIKE.map(() => 'key LIKE ?').join(' OR '))
    for (const row of family.all(...TRAE_KEY_LIKE)) {
      if (typeof row?.key === 'string' && row.key) keys.add(row.key)
    }
    const lookup = db.prepare('SELECT value FROM ItemTable WHERE key = ?')
    for (const key of keys) {
      const row = lookup.get(key)
      if (!row) continue
      const raw = row.value
      const text = typeof raw === 'string' ? raw
        : (raw instanceof Uint8Array ? new TextDecoder().decode(raw) : '')
      if (!text.trim()) continue
      let value
      try { value = JSON.parse(text) } catch { continue }
      if (traeSessionEntries(value).some(traeEntryIsSession)) return true
    }
    return false
  } catch {
    return false
  } finally {
    try { db?.close() } catch { /* ignored */ }
  }
}

async function hasHealthySchema(file) {
  let db
  try {
    db = openDatabase(file)
    const rows = db.prepare('PRAGMA quick_check').all()
    if (rows.length !== 1) return false
    return String(Object.values(rows[0])[0] ?? '').toLowerCase() === 'ok'
  } catch {
    return false
  } finally {
    try { db?.close() } catch { /* ignored */ }
  }
}

/** Atomically replace a backup, including stale WAL/SHM/journal sidecars that
 * would otherwise be paired with the new database file. */
async function replaceBackupFile(temp, backupPath) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (await lstatOrNull(temp + suffix)) {
      await fsp.rm(backupPath + suffix, { force: true }).catch(() => {})
      await fsp.rename(temp + suffix, backupPath + suffix)
    }
  }
  await fsp.rm(backupPath, { force: true }).catch(() => {})
  await fsp.rename(temp, backupPath)
}

async function cleanupTempBackup(temp) {
  await fsp.rm(temp, { force: true }).catch(() => {})
  await removeDatabaseSidecars(temp)
}

/**
 * Snapshot a database that is already inside a write transaction.
 *
 * VACUUM INTO cannot run inside a transaction, and copying db/-wal/-shm one file
 * at a time can lose a checkpoint between the copies. DatabaseSync.serialize()
 * gives us the connection's complete current image while the BEGIN IMMEDIATE
 * lock blocks every other writer until the delete commits.
 */
async function backupOpenDatabase(db, backupPath) {
  if (typeof db.serialize !== 'function') {
    throw new Error('当前 Node.js 不支持安全的事务内备份（需要 node:sqlite 的 serialize）')
  }
  await fsp.mkdir(path.dirname(backupPath), { recursive: true })
  const temp = tempSibling(backupPath)
  try {
    await fsp.writeFile(temp, Buffer.from(db.serialize()))
    if (!(await hasHealthySchema(temp))) throw new Error('备份文件完整性校验失败')
    await replaceBackupFile(temp, backupPath)
    return { ok: true, mode: 'serialize' }
  } catch (err) {
    await cleanupTempBackup(temp)
    throw err
  }
}

/** Consistent snapshot backup. Falls back to serialize/raw copy when VACUUM INTO
 * is unavailable. The target is written through a temp file and integrity-checked
 * before replacing the previous backup. */
export async function backupDatabase(file, backupPath) {
  await fsp.mkdir(path.dirname(backupPath), { recursive: true })
  const temp = tempSibling(backupPath)
  await cleanupTempBackup(temp)
  try {
    const sqliteFile = await isSqliteDatabase(file)
    let mode = 'file-copy'
    if (sqliteFile) {
      let done = false
      try {
        const db = openDatabase(file)
        try { db.exec(`VACUUM INTO ${quoteSqlString(temp)}`) } finally { try { db.close() } catch { /* ignored */ } }
        mode = 'vacuum-into'
        done = true
      } catch { /* try the online backup API next */ }
      if (!done) {
        const mod = process.getBuiltinModule('node:sqlite')
        if (typeof mod?.backup === 'function') {
          try {
            const db = openDatabase(file)
            try { await mod.backup(db, temp) } finally { try { db.close() } catch { /* ignored */ } }
            mode = 'sqlite-backup'
            done = true
          } catch { /* last resort: serialize the connection */ }
        }
      }
      if (!done) {
        const db = openDatabase(file)
        try {
          if (typeof db.serialize !== 'function') throw new Error('当前 Node.js 不支持安全备份')
          await fsp.writeFile(temp, Buffer.from(db.serialize()))
        } finally {
          try { db.close() } catch { /* ignored */ }
        }
        mode = 'serialize'
      }
      if (!(await hasHealthySchema(temp))) throw new Error('备份文件完整性校验失败')
    } else {
      // Non-database files are only used by the index-backup path; there is no
      // SQLite transaction to snapshot, so a raw copy is still appropriate.
      let copied = false
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const src = file + suffix
        if (await lstatOrNull(src)) {
          await fsp.copyFile(src, temp + suffix)
          copied = true
        }
      }
      if (!copied) throw new Error('源文件不存在')
    }
    await replaceBackupFile(temp, backupPath)
    return { ok: true, mode }
  } catch (err) {
    await cleanupTempBackup(temp)
    throw new Error('数据库备份失败: ' + (err.message || err))
  }
}

/** List *.db / *.sqlite backup files under a directory (recursive). */
export async function listBackups(rootDir) {
  const out = []
  // 用户可能把备份目录选进 .agent-session-cleaner 内（甚至直接选 index-backups）。
  // 索引同步快照绝不能混进"可恢复的主库备份"列表，否则 restore-db --last 会
  // 选中索引快照并失败/误恢复——从列举根源排除该目录分支。
  const excluded = new Set(['index-backups', 'quarantine'])
  if (excluded.has(path.basename(path.resolve(rootDir)).toLowerCase())) return out
  async function visit(dir, depth) {
    if (depth > 6) return
    let entries
    try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        // quarantine：隔离区里的 .db/.sqlite 是被隔离的会话数据，不是备份——
        // 混进备份列表会被 restore-db 当成快照恢复进主库。
        if (excluded.has(entry.name.toLowerCase())) continue
        await visit(full, depth + 1)
        continue
      }
      if (entry.isFile() && /\.(db|sqlite)$/i.test(entry.name)) out.push(full)
    }
  }
  await visit(rootDir, 0)
  return out.sort()
}

/**
 * 删除前预检（不修改任何内容）：库可识别、可取得写锁、（ZCode 任务台账）没有
 * 正在运行的会话。clean 在动第一份文件之前对所有库逐一预检，把"库被占用 /
 * 不是会话库"这类失败挡在任何修改发生之前——否则多库批次里第二个库失败时，
 * 第一个库的删除早已提交。
 */
export async function preflightDeleteSessions(file, sessionIds, options = {}) {
  const ids = [...new Set((sessionIds || []).map(String))].filter(Boolean)
  if (ids.length === 0) return
  const fam = await detectFamily(file)
  if (!fam) throw new Error('该数据库不是可识别的会话库，拒绝删除: ' + file)
  const busy = (err) => new Error('数据库被占用或无法写入（请关闭对应的 Agent 窗口后重试）: ' + (err.message || err))
  // 只读文件/只读挂载：SQLite 打开时会静默降级为只读连接，连 BEGIN IMMEDIATE
  // 都能成功，要到第一条写语句才报错——权限必须在打开之前直接探测。
  try {
    await fsp.access(file, fsp.constants.W_OK)
  } catch {
    throw new Error('数据库文件只读、无法写入（请检查文件权限后重试）: ' + file)
  }
  // 事务日志（-journal / -wal）要建在库所在目录。
  try {
    await fsp.access(path.dirname(file), fsp.constants.W_OK)
  } catch {
    throw new Error('数据库所在目录不可写、无法创建事务日志（请检查目录权限后重试）: ' + file)
  }
  if (fam.family === 'zcode-tasks') {
    assertZcodeTasksIdle(ids, options)
    return
  }
  let db
  try { db = openDatabase(file, { readOnly: false }) } catch (err) { throw busy(err) }
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('BEGIN IMMEDIATE')
    db.exec('ROLLBACK')
  } catch (err) {
    throw busy(err)
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

/** Cline 索引库预检（clean 在动任何文件之前调用）：可读、有 session_id 列、
 *  可写、可取得写锁。返回 false = 库里没有会话索引表，无需同步。
 *  与库内删除的预检同理：索引库损坏 / 只读必须在搬走第一个会话文件之前发现。 */
export async function preflightClineIndex(dbFile) {
  let db
  try { db = openDatabase(dbFile) } catch (err) {
    throw new Error('Cline 索引库无法读取（文件可能已损坏）: ' + (err.message || err))
  }
  let indexed
  try {
    indexed = columnsOf(db, 'sessions').has('session_id')
  } catch (err) {
    throw new Error('Cline 索引库无法读取（文件可能已损坏）: ' + (err.message || err))
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
  if (!indexed) return false
  const busy = (err) => new Error('Cline 索引库被占用或无法写入: ' + (err.message || err))
  try {
    await fsp.access(dbFile, fsp.constants.W_OK)
  } catch {
    throw new Error('Cline 索引库文件只读、无法写入: ' + dbFile)
  }
  try {
    await fsp.access(path.dirname(dbFile), fsp.constants.W_OK)
  } catch {
    throw new Error('Cline 索引库所在目录不可写、无法创建事务日志: ' + dbFile)
  }
  try { db = openDatabase(dbFile, { readOnly: false }) } catch (err) { throw busy(err) }
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('BEGIN IMMEDIATE')
    db.exec('ROLLBACK')
  } catch (err) {
    throw busy(err)
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
  return true
}

/**
 * Delete sessions (and their messages/parts/children) inside the database.
 * A backup is MANDATORY and is taken before any write when backupPath is given.
 */
export async function deleteSessions(file, sessionIds, options = {}) {
  const ids = [...new Set(sessionIds.map(String))].filter(Boolean).map(String)
  if (ids.length === 0) return { deleted: 0, backupPath: null, cliBackupPath: null }
  const { backupPath = null, cliDbPath = null } = options
  const fam = await detectFamily(file)
  if (!fam) throw new Error('该数据库不是可识别的会话库，拒绝删除: ' + file)
  if (fam.family === 'zcode-tasks') {
    return deleteZcodeTasks(file, ids, options)
  }

  let usedBackupPath = null
  let db
  try {
    db = openDatabase(file, { readOnly: false })
  } catch (err) {
    throw new Error('数据库被占用或无法写入（请关闭对应的 Agent 窗口后重试）: ' + (err.message || err))
  }
  // ZCode CLI 库标记与关联路径（双向全同步用）
  let isZcodeCli = false
  let zcodeTasksIndexPath = null
  const zcodeDraftDirs = []
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('BEGIN IMMEDIATE')
    // 备份必须和删除在同一把写锁下完成：先 backupDatabase() 再 BEGIN 的旧顺序
    // 会让备份之后、事务之前写入的消息/子会话被删除却不在备份里。
    if (backupPath) {
      try {
        await backupOpenDatabase(db, backupPath)
        usedBackupPath = backupPath
      } catch (err) {
        try { db.exec('ROLLBACK') } catch { /* ignored */ }
        throw new Error('数据库备份失败（未删除任何数据）: ' + (err.message || err))
      }
    }
    try {
      const sTable = fam.tables.sessions
      const idList = [...new Set([...ids, ...descendantIdsIn(db, fam, ids)])]
      const placeholders = idList.map(() => '?').join(',')

      // ZCode CLI 库：session_task_link（parent/child 复合列，通用级联覆盖不到）
      // 与 tasks-index 任务行的双向同步在此事务内/后处理。
      if (tableNames(db).has('zcode_database_identity')) {
        isZcodeCli = true
        if (tableNames(db).has('session_task_link')) {
          db.prepare(
            `DELETE FROM session_task_link WHERE parent_session_id IN (${placeholders}) OR child_session_id IN (${placeholders})`,
          ).run(...idList, ...idList)
        }
        const zcodeDir = zcodeDirFromDbFile(file)
        zcodeTasksIndexPath = zcodeDir ? path.join(zcodeDir, 'v2', 'tasks-index.sqlite') : null
        if (zcodeTasksIndexPath && existsSync(zcodeTasksIndexPath)) {
          try {
            const tdb = openDatabase(zcodeTasksIndexPath)
            try {
              for (const id of idList) {
                const row = tdb.prepare('SELECT workspace_path FROM tasks WHERE task_id = ?').get(id)
                if (row?.workspace_path) zcodeDraftDirs.push(String(row.workspace_path))
              }
            } finally {
              try { tdb.close() } catch { /* ignored */ }
            }
          } catch { /* 读取失败忽略 */ }
        }
      }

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
      // 3) the session rows themselves. Trae CN 的主键列是 session_id。
      const sessionKeyCol = fam.family === 'trae-cn' ? 'session_id' : 'id'
      db.prepare(`DELETE FROM ${sTable} WHERE ${quoteIdent(sessionKeyCol)} IN (${placeholders})`).run(...idList)
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignored */ }
      throw new Error('库内删除失败（已回滚，未做任何修改）: ' + (err.message || err))
    }
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* busy */ }
    try { db.exec('VACUUM') } catch { /* busy: deleted pages are reused lazily */ }
    // tasks-index 双向同步：删除同 id 任务行 + 引用（best-effort，失败降级为警告）
    if (isZcodeCli && zcodeTasksIndexPath) {
      let tdb = null
      try {
        tdb = openDatabase(zcodeTasksIndexPath, { readOnly: false })
        tdb.exec('PRAGMA busy_timeout = 10000')
        tdb.exec('BEGIN IMMEDIATE')
        const purgedRefs = purgeZcodeTaskReferences(tdb, ids)
        tdb.prepare('DELETE FROM tasks WHERE task_id IN (' + ids.map(() => '?').join(',') + ')').run(...ids)
        tdb.exec('COMMIT')
        if (purgedRefs > 0) console.error(`✓ ZCode tasks-index 已同步清理 ${purgedRefs} 条引用`)
      } catch (err) {
        try { tdb?.exec('ROLLBACK') } catch { /* ignored */ }
        console.error('⚠ ZCode tasks-index 同步失败（任务行保留）: ' + (err.message || err))
      } finally {
        try { tdb?.close() } catch { /* ignored */ }
      }
    }
    // draft 空壳工作区回收（仅 draft-* 且已空的目录；有用户文件保留）
    const removedDrafts = await cleanupZcodeDraftDirs(file, zcodeDraftDirs)
    if (removedDrafts > 0) console.error(`✓ 已回收 ${removedDrafts} 个空草稿工作区`)
    return {
      deleted: ids.length,
      backupPath: usedBackupPath,
      family: fam.family,
      dbFile: file,
      // tasks-index 的同 id 任务行已在本事务后同步删除：库内行可以从备份
      // 补回，但任务行由应用自身管理、不做回补——补偿时需要如实说明。
      linkedTasksIndex: isZcodeCli && zcodeTasksIndexPath ? zcodeTasksIndexPath : null,
    }
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

/** Purge Cline index rows (sessions.db) for cleaned file sessions. */
export async function purgeClineIndexRows(dbFile, sessionIds, { backupPath = null } = {}) {
  const ids = [...new Set(sessionIds.map(String))].filter(Boolean)
  if (ids.length === 0) return { purged: 0, backupPath: null }
  if (backupPath) await backupDatabase(dbFile, backupPath)
  let db
  try {
    db = openDatabase(dbFile, { readOnly: false })
    db.exec('PRAGMA busy_timeout = 10000')
  } catch (err) {
    throw new Error('Cline 索引库被占用或无法写入: ' + (err.message || err))
  }
  try {
    let cols
    try {
      cols = columnsOf(db, 'sessions')
    } catch (err) {
      // 文件存在但不是合法的 SQLite 库（"file is not a database"）：给出可读
      // 的原因，而不是把 SQLite 原始报错直接抛给界面。
      throw new Error('Cline 索引库无法读取（文件可能已损坏）: ' + (err.message || err))
    }
    if (!cols.has('session_id')) return { purged: 0, backupPath }
    const placeholders = ids.map(() => '?').join(',')
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = db.prepare(`DELETE FROM sessions WHERE session_id IN (${placeholders})`).run(...ids)
      db.exec('COMMIT')
      return { purged: Number(result.changes || 0), backupPath }
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignored */ }
      throw err
    }
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

/** clean 的后续步骤失败时的补偿：把刚从 Cline 索引库删掉的行从索引备份原样补回。 */
export async function restoreClineIndexRows(dbFile, backupFile, sessionIds) {
  const ids = [...new Set((sessionIds || []).map(String))].filter(Boolean)
  if (ids.length === 0 || !backupFile) return { restored: 0 }
  const db = openDatabase(dbFile, { readOnly: false })
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    const liveCols = columnsOf(db, 'sessions')
    if (!liveCols.has('session_id')) return { restored: 0 }
    db.exec(`ATTACH DATABASE ${quoteSqlString(backupFile)} AS ascindex`)
    db.exec('BEGIN IMMEDIATE')
    try {
      const backupCols = columnsOf(db, 'sessions', 'ascindex')
      if (!backupCols.has('session_id')) {
        db.exec('ROLLBACK')
        return { restored: 0 }
      }
      const cols = [...liveCols].filter((c) => backupCols.has(c))
      if (cols.length === 0) {
        db.exec('ROLLBACK')
        return { restored: 0 }
      }
      const placeholders = ids.map(() => '?').join(',')
      const list = cols.map(quoteIdent).join(', ')
      const result = db.prepare(
        `INSERT OR IGNORE INTO main.sessions (${list}) `
        + `SELECT ${list} FROM ascindex.sessions WHERE session_id IN (${placeholders}) `
        + 'AND session_id NOT IN (SELECT session_id FROM main.sessions)',
      ).run(...ids)
      db.exec('COMMIT')
      return { restored: Number(result.changes || 0) }
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignored */ }
      throw err
    }
  } finally {
    try { db.exec('DETACH DATABASE ascindex') } catch { /* ignored */ }
    try { db.close() } catch { /* ignored */ }
  }
}

/** 读-改-写类索引（JSON / JSONL，非事务存储）的原子改写。agent 随时可能往索引里
 *  追加新会话的条目：写出前核对文件自读取后没有变化，有变化就基于最新内容重算——
 *  否则读与写之间别人追加的条目会被整份覆盖丢失（新会话从此不在列表里）。
 *  transform(text) 返回 { purged, text }；没有可删条目时返回 null。 */
async function rewriteIndex(indexFile, { backupPath = null } = {}, transform) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const text = await fsp.readFile(indexFile, 'utf8').catch(() => null)
    if (text === null) return { purged: 0, indexFile }
    const next = transform(text)
    if (!next || next.purged === 0) return { purged: 0, indexFile }
    if ((await fsp.readFile(indexFile, 'utf8').catch(() => null)) !== text) continue
    if (backupPath) {
      await fsp.mkdir(path.dirname(backupPath), { recursive: true })
      await fsp.copyFile(indexFile, backupPath)
    }
    const temp = `${indexFile}.tmp-${process.pid}-${Date.now()}`
    try {
      await fsp.writeFile(temp, next.text, 'utf8')
      await fsp.rename(temp, indexFile)
    } catch (err) {
      await fsp.rm(temp, { force: true }).catch(() => {})
      throw err
    }
    return { purged: next.purged, indexFile }
  }
  throw new Error(`索引文件正被其他程序持续改写，已放弃同步: ${indexFile}`)
}

/**
 * Sync-purge Codex session_index.jsonl lines whose `id` matches one of the
 * cleaned session keys（rollout 文件清理后，同步移除 Codex 会话选择器里的
 * 标题条目）。JSONL 非 SQLite：备份为原文件拷贝，重写为原子替换。
 */
export async function purgeCodexIndexEntries(indexFile, sessionKeys, options = {}) {
  const keys = new Set(sessionKeys.map(String).filter(Boolean))
  if (keys.size === 0) return { purged: 0, indexFile }
  return rewriteIndex(indexFile, options, (text) => {
    const kept = []
    let purged = 0
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let rec
      try { rec = JSON.parse(trimmed) } catch { kept.push(trimmed); continue }
      if (rec && typeof rec.id === 'string' && keys.has(rec.id)) { purged++; continue }
      kept.push(trimmed)
    }
    if (purged === 0) return null
    // 条目全部清掉后写空文件，而不是只剩一个换行——追加方按行读索引，
    // 空文件才是"零条目"的无歧义表示。
    return { purged, text: kept.length > 0 ? kept.join('\n') + '\n' : '' }
  })
}

// ── ZCode v2 任务台账（tasks-index.sqlite）──────────────────────────────────

/** 从任意 ZCode 库文件路径向上定位 .zcode 目录（最多 5 层）。 */
function zcodeDirFromDbFile(dbFile) {
  let dir = path.dirname(dbFile)
  for (let i = 0; i < 5; i++) {
    if (path.basename(dir) === '.zcode') return dir
    dir = path.dirname(dir)
  }
  return null
}

/** ZCode 任务台账的保护表：绝不由清理器删除。 */
const ZCODE_TASKS_PROTECTED = new Set([
  'tasks', 'task_purge', 'projects', 'hosts', 'task_groups',
  'automations', 'off_peak_tasks', 'task_group_view_node_orders',
  'schema_migration', 'tasks_schema_migration',
])

/** 删除 tasks-index 中所有引用给定任务 id 的附属表行（保护表跳过）。 */
function purgeZcodeTaskReferences(db, ids) {
  let purged = 0
  for (const t of tableNames(db)) {
    if (ZCODE_TASKS_PROTECTED.has(t)) continue
    const cols = columnsOf(db, t)
    if (!cols.has('task_id')) continue
    const ph = ids.map(() => '?').join(',')
    const r = db.prepare(`DELETE FROM ${t} WHERE task_id IN (${ph})`).run(...ids)
    purged += Number(r.changes || 0)
  }
  return purged
}

/** ZCode 任务台账：把 ids 的行从备份补回——tasks 行本体 + 所有带 task_id 列的
 *  附属表（只补回主库里缺失的行，已存在的保持不动）。任务行被运行中的应用
 *  复活时用来撤销那次删除，否则任务还在、它的分组/引用记录已经没了；
 *  clean 中途失败的补偿同样用它。 */
export async function restoreZcodeTaskRows(dbFile, backupFile, ids) {
  if (!backupFile || ids.length === 0) return 0
  const db = openDatabase(dbFile, { readOnly: false })
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec(`ATTACH DATABASE ${quoteSqlString(backupFile)} AS asctasks`)
    db.exec('BEGIN IMMEDIATE')
    try {
      const tables = db.prepare("SELECT name FROM asctasks.sqlite_master WHERE type='table'").all().map((r) => String(r.name))
      let restored = 0
      for (const table of tables) {
        const quoted = quoteIdent(table)
        const backupCols = columnsOf(db, table, 'asctasks')
        const liveCols = columnsOf(db, table)
        if (!backupCols.has('task_id') || !liveCols.has('task_id')) continue
        // 逐表只取两边共有的列：应用在备份之后升级过表结构时 SELECT * 会失败。
        const cols = [...liveCols].filter((c) => backupCols.has(c))
        if (cols.length === 0) continue
        const list = cols.map(quoteIdent).join(', ')
        // 按"表 × 任务"判断：这个任务在这张表里已经有记录（应用自己重建的）
        // 就整张表保持不动——引用表多半没有唯一约束，逐行 OR IGNORE 挡不住
        // 重复行，补回旧记录还可能和应用新建的记录互相矛盾。
        const hasLive = db.prepare(`SELECT 1 FROM main.${quoted} WHERE task_id = ? LIMIT 1`)
        const backupRows = db.prepare(`SELECT ${list} FROM asctasks.${quoted} WHERE task_id = ?`)
        const insert = db.prepare(`INSERT OR IGNORE INTO main.${quoted} (${list}) VALUES (${cols.map(() => '?').join(', ')})`)
        for (const id of ids) {
          if (hasLive.get(id)) continue
          for (const row of backupRows.all(id)) {
            const info = insert.run(...cols.map((c) => row[c]))
            if (Number(info.changes || 0) > 0) restored++
          }
        }
      }
      db.exec('COMMIT')
      return restored
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignored */ }
      throw err
    }
  } finally {
    try { db.exec('DETACH DATABASE asctasks') } catch { /* ignored */ }
    try { db.close() } catch { /* ignored */ }
  }
}

/** draft 空壳工作区回收：仅 draft-* 且已空的目录；有用户文件保留。 */
async function cleanupZcodeDraftDirs(dbFile, draftDirs) {
  const zcodeDir = zcodeDirFromDbFile(dbFile)
  if (!zcodeDir) return 0
  const workspaceBase = path.join(zcodeDir, 'workspace')
  const workspaceReal = await fsp.realpath(workspaceBase).catch(() => null)
  if (!workspaceReal) return 0
  let removed = 0
  for (const d of draftDirs) {
    if (!isInside(workspaceBase, d, process.platform)) continue
    // 只回收 workspace 的直接子目录，避免把嵌套在用户目录里的同名目录删掉。
    if (path.dirname(d) !== workspaceBase) continue
    if (!path.basename(d).startsWith('draft-')) continue
    const st = await lstatOrNull(d)
    if (!st || !st.isDirectory() || st.isSymbolicLink()) continue
    const real = await fsp.realpath(d).catch(() => null)
    if (!real || !isInside(workspaceReal, real, process.platform)) continue
    const entries = await readdirOrNull(d)
    // readdir 失败（EACCES/ENOTDIR）时绝不能继续删；只有确认是空目录才 rmdir。
    if (!entries || entries.length > 0) continue
    try {
      await fsp.rmdir(d)
      removed++
    } catch { /* 非空/权限不足：保留 */ }
  }
  return removed
}

/** 被清理的任务里若还有存活进程（运行中的应用会把任务行复活），拒绝删除。 */
function assertZcodeTasksIdle(ids, { cliDbPath = null } = {}) {
  const liveSessions = []
  const wanted = new Set(ids)
  if (cliDbPath && existsSync(cliDbPath)) {
    try {
      const rdb = openDatabase(cliDbPath)
      try {
        if (tableNames(rdb).has('session_runtime_presence')) {
          for (const p of rdb.prepare('SELECT session_id, process_id FROM session_runtime_presence').all()) {
            if (!wanted.has(String(p.session_id))) continue
            try { process.kill(Number(p.process_id), 0); liveSessions.push(String(p.session_id)) }
            catch (err) {
              // ESRCH = 进程已退出；EPERM = 进程存在但无信号权限（同样算存活，
              // 否则运行中的应用会复活任务行）。
              if (err && err.code === 'EPERM') liveSessions.push(String(p.session_id))
            }
          }
        }
      } finally {
        try { rdb.close() } catch { /* ignored */ }
      }
    } catch { /* 读取失败：不阻断（保守起见继续） */ }
  }
  if (liveSessions.length > 0) {
    throw new Error(`被清理的 ZCode 任务有 ${liveSessions.length} 个正在运行的会话（${liveSessions.map((s) => s.slice(0, 24)).join('、')}…），运行中的应用会复活任务行——请先退出对应会话再清理`)
  }
}

/**
 * ZCode v2 任务台账专用删除：tasks 行 + 引用表 + 空草稿工作区回收 +
 * CLI 会话镜像（db.sqlite 同 id 会话）。
 * 前置：db.sqlite 的 session_runtime_presence 有存活进程（ZCode 会话正在
 * 运行）时拒绝——运行中的应用会把 tasks-index 任务行复活。
 */
export async function deleteZcodeTasks(file, ids, { backupPath = null, backupDir = null, cliDbPath = null } = {}) {
  // 运行检测（精确化）：仅当【被清理的任务本身】对应存活进程时拒绝——
  // 运行中的应用会复活该任务行；早已退出的会话不受影响。
  assertZcodeTasksIdle(ids, { cliDbPath })
  // 任务台账本体必须备份（此前只备份了 CLI 镜像库，任务行删除不可恢复）。
  // backupPath 直接指定优先；否则落进 backupDir 快照目录。
  const tasksBackupPath = backupPath ?? (backupDir ? path.join(backupDir, path.basename(file)) : null)
  let db
  try { db = openDatabase(file, { readOnly: false }) } catch (err) {
    throw new Error('ZCode 任务索引被占用: ' + (err.message || err))
  }
  const draftDirs = []
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('BEGIN IMMEDIATE')
    // 同 deleteSessions：备份与删除必须处在同一把写锁下。
    if (tasksBackupPath) {
      try {
        await backupOpenDatabase(db, tasksBackupPath)
      } catch (err) {
        try { db.exec('ROLLBACK') } catch { /* ignored */ }
        throw new Error('ZCode 任务备份失败（未删除任何数据）: ' + (err.message || err))
      }
    }
    for (const id of ids) {
      try {
        const row = db.prepare('SELECT workspace_path FROM tasks WHERE task_id = ?').get(id)
        if (row?.workspace_path) draftDirs.push(String(row.workspace_path))
      } catch { /* ignored */ }
    }
    try {
      purgeZcodeTaskReferences(db, ids)
      const ph = ids.map(() => '?').join(',')
      db.prepare(`DELETE FROM tasks WHERE task_id IN (${ph})`).run(...ids)
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignored */ }
      throw new Error('ZCode 任务删除失败（已回滚）: ' + (err.message || err))
    }
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* busy */ }
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
  // 删除后校验：行被运行中的应用复活 → 明确报错（备份可恢复）
  let verifyDb
  try { verifyDb = openDatabase(file) } catch { verifyDb = null }
  if (verifyDb) {
    const remaining = ids.filter((id) => {
      try { return Boolean(verifyDb.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(id)) } catch { return false }
    })
    try { verifyDb.close() } catch { /* ignored */ }
    if (remaining.length > 0) {
      // 任务行回来了，可它的附属行（分组/引用）已经提交删除：不补回就是
      // "任务还在、引用记录没了"，而外层还会按失败语义宣称"已完全撤销"。
      // 从刚生成的备份把这次删除整体撤销；已存在的行不覆盖（应用持有更新版本）。
      const failure = new Error(`ZCode 任务行删除未生效（被运行中的应用复活）——请完全退出 ZCode 后重试: ${remaining.join(', ')}`)
      if (tasksBackupPath) {
        try {
          await restoreZcodeTaskRows(file, tasksBackupPath, ids)
        } catch (err) {
          failure.undoNotes = [`${path.basename(file)} 中 ${ids.length} 个任务的附属记录（分组/引用）已删除，且未能从备份补回: ${err.message || err}`]
        }
      } else {
        failure.undoNotes = [`${path.basename(file)} 中 ${ids.length} 个任务的附属记录（分组/引用）已删除；任务行被应用复活，但未开启备份、附属记录无法自动补回`]
      }
      throw failure
    }
  }
  // draft 空壳回收
  const draftsRemoved = await cleanupZcodeDraftDirs(file, draftDirs)
  // CLI 会话镜像（db.sqlite 同 id 会话）：删除 + 备份
  let cliDeleted = 0
  let cliWarning = null
  let cliBackupPath = null
  if (cliDbPath && existsSync(cliDbPath)) {
    const cliBackup = backupDir
      ? path.join(backupDir, path.basename(cliDbPath))
      : (backupPath ? path.join(path.dirname(backupPath), path.basename(cliDbPath)) : null)
    try {
      const r = await deleteSessions(cliDbPath, ids, { backupPath: cliBackup })
      cliDeleted = r.deleted
      cliBackupPath = r.backupPath || cliBackup
    } catch (err) {
      // CLI 镜像失败（库损坏/被占用）：主删除已完成，降级为警告
      cliWarning = 'CLI 会话镜像删除失败: ' + (err.message || err)
    }
  }
  return {
    deleted: ids.length,
    family: 'zcode-tasks',
    backupPath: tasksBackupPath,
    cliBackupPath,
    cliDbPath: cliBackupPath ? cliDbPath : null,
    draftsRemoved,
    cliDeleted,
    cliWarning,
    dbFile: file,
  }
}

/** Continue sessions.json（数组）：按 sessionId 过滤，原子写回。 */
export async function purgeContinueIndexEntries(indexFile, sessionIds, options = {}) {
  const ids = new Set(sessionIds.map(String).filter(Boolean))
  if (ids.size === 0) return { purged: 0, indexFile }
  return rewriteIndex(indexFile, options, (text) => {
    let doc
    try { doc = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { return null }
    if (!Array.isArray(doc)) return null
    const before = doc.length
    const kept = doc.filter((entry) => !(entry && typeof entry === 'object' && typeof entry.sessionId === 'string' && ids.has(entry.sessionId)))
    if (kept.length === before) return null
    return { purged: before - kept.length, text: JSON.stringify(kept, null, 2) + '\n' }
  })
}

/** OpenClaw sessions.json（对象）：按键删除匹配的会话条目，原子写回。 */
export async function purgeOpenClawIndexEntries(indexFile, sessionIds, options = {}) {
  const ids = new Set(sessionIds.map(String).filter(Boolean))
  if (ids.size === 0) return { purged: 0, indexFile }
  return rewriteIndex(indexFile, options, (text) => {
    let doc
    try { doc = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { return null }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null
    let purged = 0
    for (const key of Object.keys(doc)) {
      if (ids.has(key)) { delete doc[key]; purged++ }
    }
    if (purged === 0) return null
    return { purged, text: JSON.stringify(doc, null, 2) + '\n' }
  })
}

/** WorkBuddy workbuddy.db 索引同步：sessions 行 + 带 session_id 列的附属表
 *  （session_usage、session_turn_interruptions 等）。
 *  sessions 表以主键 id 关联会话（真实库结构：id, cwd, title, …，没有 session_id
 *  列）；此前两张表都按 session_id 删——会话行从来没被删掉过，应用里留下一条
 *  打不开的会话，用量行却没了。 */
export async function purgeWorkbuddyIndexRows(dbFile, sessionIds, { backupPath = null } = {}) {
  const ids = [...new Set(sessionIds.map(String).filter(Boolean))]
  if (ids.length === 0) return { purged: 0, backupPath: null }
  if (backupPath) await backupDatabase(dbFile, backupPath)
  let db
  try { db = openDatabase(dbFile, { readOnly: false }) } catch (err) {
    throw new Error('WorkBuddy 索引库被占用或无法写入: ' + (err.message || err))
  }
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('BEGIN IMMEDIATE')
    let purged = 0
    const ph = ids.map(() => '?').join(',')
    for (const table of tableNames(db)) {
      const cols = columnsOf(db, table)
      const key = table === 'sessions' && cols.has('id') ? 'id'
        : (cols.has('session_id') ? 'session_id' : null)
      if (!key) continue
      const r = db.prepare(`DELETE FROM ${quoteIdent(table)} WHERE ${quoteIdent(key)} IN (${ph})`).run(...ids)
      purged += Number(r.changes || 0)
    }
    db.exec('COMMIT')
    return { purged, backupPath }
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* ignored */ }
    throw err
  } finally {
    try { db.close() } catch { /* ignored */ }
  }
}

/**
 * Restore sessions from a backup database into the live database.
 * Rows are copied (INSERT OR REPLACE) for the session table, every table
 * carrying a session_id column, and opencode-style parts via message_id.
 * sessionIds null = restore every session that exists in the backup but is
 * missing from the live database. 显式给出 sessionIds 时连同备份里的后代
 * （子代理）会话一起恢复，且只补回主库中缺失的——已存在的会话（恢复过之后
 * 又有新消息）不会被旧快照覆盖。
 */
export async function restoreSessions(backupFile, liveFile, sessionIds = null, { allowMissing = false } = {}) {
  const fam = await detectFamily(backupFile)
  if (!fam) throw new Error('备份文件不是可识别的会话库: ' + backupFile)
  // ZCode 任务台账（tasks 表主键是 task_id，无 id 列）没有库内恢复语义：
  // 任务行由 ZCode 应用自身管理，恢复会复活已删除的任务。
  if (fam.family === 'zcode-tasks') {
    throw new Error('ZCode 任务台账的备份不支持库内恢复（任务行由 ZCode 应用自身管理）')
  }
  if (!(await lstatOrNull(liveFile))) throw new Error('主库不存在: ' + liveFile)
  const liveFam = await detectFamily(liveFile)
  if (!liveFam || liveFam.family !== fam.family) {
    throw new Error(`备份与主库家族不一致: ${fam.family} vs ${liveFam ? liveFam.family : 'unknown'}`)
  }

  const backup = openDatabase(backupFile)
  const live = openDatabase(liveFile, { readOnly: false })
  try {
    // Trae CN 的会话主键列是 session_id；其他家族仍是 id。
    const sessionKey = fam.family === 'trae-cn' ? 'session_id' : 'id'
    const sessionKeySql = quoteIdent(sessionKey)
    const sTable = quoteIdent(fam.tables.sessions)
    const explicit = Array.isArray(sessionIds)
    let ids = []
    let roots = []
    let existing = 0
    if (explicit) {
      const wanted = [...new Set(sessionIds.map(String).filter(Boolean))]
      // 空数组表示“恢复零项”，绝不能退化成 null 的“恢复全部缺失会话”。
      if (wanted.length === 0) return { restored: 0, ids: [], existing: 0 }
      const wantedPh = wanted.map(() => '?').join(',')
      const inBackup = backup.prepare(`SELECT ${sessionKeySql} FROM ${sTable} WHERE ${sessionKeySql} IN (${wantedPh})`).all(...wanted)
      if (inBackup.length !== wanted.length && !allowMissing) {
        throw new Error('部分会话不在该备份中，无法恢复')
      }
      // allowMissing：清单里可能有备份里本来就没有的会话（ZCode 任务台账的清理
      // 会连带删 CLI 会话镜像，没有镜像的任务不在镜像备份里）——跳过它们，而不是
      // 让整批恢复失败（此前一个没镜像的任务就让所有镜像都补不回来）。
      const inBackupSet = new Set(inBackup.map((r) => String(r[sessionKey])))
      roots = wanted.filter((id) => inBackupSet.has(id))
      ids = [...roots, ...descendantIdsIn(backup, fam, roots)]
    } else {
      const backupIds = new Set(backup.prepare(`SELECT ${sessionKeySql} FROM ${sTable}`).all().map((r) => String(r[sessionKey])))
      ids = [...backupIds]
    }

    live.exec('PRAGMA busy_timeout = 10000')
    live.exec(`ATTACH DATABASE ${quoteSqlString(backupFile)} AS ascrestore`)
    live.exec('BEGIN IMMEDIATE')
    try {
      // 存在性判断必须和写入处在同一个事务里：窗口期内应用新建同 ID 会话时，
      // 旧的 INSERT OR REPLACE 会把它覆盖掉（并可能级联删除新消息）。
      if (explicit) {
        if (ids.length > 0) {
          const allPh = ids.map(() => '?').join(',')
          const present = new Set(
            live.prepare(`SELECT ${sessionKeySql} FROM ${sTable} WHERE ${sessionKeySql} IN (${allPh})`).all(...ids).map((r) => String(r[sessionKey])),
          )
          existing = roots.filter((id) => present.has(id)).length
          ids = ids.filter((id) => !present.has(id))
        }
      } else {
        const liveIds = new Set(live.prepare(`SELECT ${sessionKeySql} FROM ${sTable}`).all().map((r) => String(r[sessionKey])))
        ids = ids.filter((id) => !liveIds.has(id))
      }
      if (ids.length === 0) {
        live.exec('ROLLBACK')
        try { live.exec('DETACH DATABASE ascrestore') } catch { /* ignored */ }
        return { restored: 0, ids: [], existing }
      }
      const ph = ids.map(() => '?').join(',')
      const backupTables = tableNames(backup)
      // 逐表只取主库与备份的公共列：应用在备份之后升级了库结构（新增列）时，
      // `SELECT *` 会因列数不符而整体失败，旧备份从此再也恢复不回来。
      const restoreRows = (table, where) => {
        if (!backupTables.has(table)) return
        const liveCols = columnsOf(live, table)
        const cols = [...liveCols].filter((c) => columnsOf(backup, table).has(c))
        if (cols.length === 0) return
        const list = cols.map(quoteIdent).join(', ')
        live.prepare(
          `INSERT OR REPLACE INTO main.${quoteIdent(table)} (${list}) `
          + `SELECT ${list} FROM ascrestore.${quoteIdent(table)} WHERE ${where}`,
        ).run(...ids)
      }
      restoreRows(fam.tables.sessions, `${sessionKeySql} IN (${ph})`)
      for (const table of tableNames(live)) {
        if (table === fam.tables.sessions) continue
        if (columnsOf(live, table).has('session_id')) restoreRows(table, `session_id IN (${ph})`)
      }
      if (fam.tables.parts && tableNames(live).has(fam.tables.parts)) {
        restoreRows(
          fam.tables.parts,
          `message_id IN (SELECT id FROM ascrestore.${quoteIdent(fam.tables.messages)} WHERE session_id IN (${ph}))`,
        )
      }
      live.exec('COMMIT')
    } catch (err) {
      try { live.exec('ROLLBACK') } catch { /* ignored */ }
      try { live.exec('DETACH DATABASE ascrestore') } catch { /* ignored */ }
      throw new Error('库内恢复失败（已回滚，主库未变）: ' + (err.message || err))
    }
    try { live.exec('DETACH DATABASE ascrestore') } catch { /* ignored */ }
    return { restored: ids.length, ids, existing }
  } finally {
    try { backup.close() } catch { /* ignored */ }
    try { live.close() } catch { /* ignored */ }
  }
}
