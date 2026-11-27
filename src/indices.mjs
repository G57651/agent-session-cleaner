// 共享索引同步：文件型会话被隔离/删除后，客户端自己的"会话列表"索引里
// 仍留着对应条目（点开是空会话或直接报错）。这里把索引里的这些行/键删掉。
//
// 与 SQLite 索引（Cline / WorkBuddy，见 dbmeta.mjs）不同，这几个是纯文本：
//   Codex      <codexRoot>/session_index.jsonl   每行 {id, thread_name, updated_at}
//   Continue   <sessionsDir>/sessions.json       数组 [{sessionId, title, ...}]
//   OpenClaw   <sessionsDir>/sessions.json       对象 { [key]: {sessionId, displayName, ...} }
//
// 共同约定：
//   · 只删匹配到的条目，其余内容原样保留（未知字段不丢）
//   · 写之前先备份（受「删除前备份」开关控制）
//   · 原子写（临时文件 + rename），失败不破坏原文件
//   · 文件不存在视为"无需同步"，返回 0 而不是报错

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { lstatOrNull } from './util.mjs'

/** 原子写文本：先写临时文件再 rename，避免中途失败留下半截 JSON。 */
async function writeTextAtomic(file, text) {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    await fsp.writeFile(temp, text, 'utf8')
    await fsp.rename(temp, file)
  } catch (err) {
    try { await fsp.rm(temp, { force: true }) } catch { /* 清理失败不影响原文件 */ }
    throw err
  }
}

/** 备份索引文件（保留原扩展名，便于用户手工还原）。 */
async function backupIndex(file, backupPath) {
  if (!backupPath) return null
  await fsp.mkdir(path.dirname(backupPath), { recursive: true })
  await fsp.copyFile(file, backupPath)
  return backupPath
}

/** Codex rollout 文件名里的会话 uuid（索引里的 id 就是它，不是整个文件名）。
 * 全文搜索而非锚定结尾：sessionId 可能残留 `.jsonl` 后缀（.jsonl.zst 只剥一层）。 */
export function codexSessionIdOf(sessionId) {
  const m = String(sessionId || '').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
  return m ? m[1].toLowerCase() : ''
}

/** Codex 索引文件位置：与 sessions/、archived_sessions/ 同级。 */
export function codexIndexFileFor(primary) {
  const m = String(primary || '').match(/^(.*[\\/])(?:sessions|archived_sessions)[\\/]/i)
  return m ? m[1] + 'session_index.jsonl' : null
}

/**
 * 从 Codex 的 session_index.jsonl 删除指定会话行。
 * 索引是追加式 JSONL；重写时保持其余行原始文本不变（不重新序列化，避免字段顺序/精度变化）。
 */
export async function purgeCodexSessionIndex(indexFile, sessionIds, { backupPath = null } = {}) {
  const ids = new Set([...sessionIds].map((s) => codexSessionIdOf(s)).filter(Boolean))
  if (ids.size === 0) return { purged: 0, backupPath: null }
  const st = await lstatOrNull(indexFile)
  if (!st || !st.isFile()) return { purged: 0, backupPath: null }

  let text
  try { text = await fsp.readFile(indexFile, 'utf8') } catch { return { purged: 0, backupPath: null } }

  const kept = []
  let purged = 0
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let record = null
    try { record = JSON.parse(line) } catch { /* 坏行原样保留，不替用户丢数据 */ }
    if (record && typeof record.id === 'string' && ids.has(String(record.id).toLowerCase())) {
      purged++
      continue
    }
    kept.push(line)
  }
  if (purged === 0) return { purged: 0, backupPath: null }

  const usedBackup = await backupIndex(indexFile, backupPath)
  // 保持 JSONL 约定：每行一条 + 结尾换行；空索引写空文件（不写孤立换行）
  await writeTextAtomic(indexFile, kept.length > 0 ? kept.join('\n') + '\n' : '')
  return { purged, backupPath: usedBackup }
}

/** Continue 的 sessions.json：顶层是数组，元素带 sessionId。 */
export async function purgeContinueSessionsIndex(jsonFile, sessionIds, { backupPath = null } = {}) {
  const ids = new Set([...sessionIds].map(String).filter(Boolean))
  if (ids.size === 0) return { purged: 0, backupPath: null }
  const st = await lstatOrNull(jsonFile)
  if (!st || !st.isFile()) return { purged: 0, backupPath: null }

  let value
  try { value = JSON.parse(await fsp.readFile(jsonFile, 'utf8')) } catch { return { purged: 0, backupPath: null } }
  if (!Array.isArray(value)) return { purged: 0, backupPath: null }

  const kept = value.filter((entry) => !(entry && typeof entry.sessionId === 'string' && ids.has(entry.sessionId)))
  const purged = value.length - kept.length
  if (purged === 0) return { purged: 0, backupPath: null }

  const usedBackup = await backupIndex(jsonFile, backupPath)
  await writeTextAtomic(jsonFile, JSON.stringify(kept, null, 2) + '\n')
  return { purged, backupPath: usedBackup }
}

/** OpenClaw 的 sessions.json：顶层是对象，值里带 sessionId（键名不确定）。 */
export async function purgeOpenClawSessionsIndex(jsonFile, sessionIds, { backupPath = null } = {}) {
  const ids = new Set([...sessionIds].map(String).filter(Boolean))
  if (ids.size === 0) return { purged: 0, backupPath: null }
  const st = await lstatOrNull(jsonFile)
  if (!st || !st.isFile()) return { purged: 0, backupPath: null }

  let value
  try { value = JSON.parse(await fsp.readFile(jsonFile, 'utf8')) } catch { return { purged: 0, backupPath: null } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { purged: 0, backupPath: null }

  const kept = {}
  let purged = 0
  for (const [key, entry] of Object.entries(value)) {
    const sid = entry && typeof entry === 'object' && typeof entry.sessionId === 'string' ? entry.sessionId : null
    // 值里没 sessionId 时退回用键名匹配（上游两种布局都出现过）
    if ((sid && ids.has(sid)) || (!sid && ids.has(key))) { purged++; continue }
    kept[key] = entry
  }
  if (purged === 0) return { purged: 0, backupPath: null }

  const usedBackup = await backupIndex(jsonFile, backupPath)
  await writeTextAtomic(jsonFile, JSON.stringify(kept, null, 2) + '\n')
  return { purged, backupPath: usedBackup }
}
