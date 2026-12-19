// Shared test fixtures for e2e-check.mjs and contract-check.mjs.
// Kept separate so importing fixtures never executes the e2e main flow.

import { promises as fsp } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

export async function buildFixtures(home) {
  const now = Date.now()

  // Claude: main session (head sessionId must equal the filename stem) + subagent.
  const claudeDir = path.join(home, '.claude', 'projects', 'myproj')
  await fsp.mkdir(claudeDir, { recursive: true })
  const claudeLines = [
    JSON.stringify({ type: 'user', sessionId: 'abc123', cwd: '/tmp/work/myproj', message: { role: 'user', content: '帮我重构 claude 会话' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] } }),
  ]
  await fsp.writeFile(path.join(claudeDir, 'abc123.jsonl'), claudeLines.join('\n') + '\n')
  await fsp.writeFile(path.join(claudeDir, 'agent-sub1.jsonl'),
    JSON.stringify({ type: 'user', sessionId: 'abc123', message: { role: 'user', content: 'subagent task' } }) + '\n')

  // Codex: head must carry session_meta.
  const codexDir = path.join(home, '.codex', 'sessions', '2026', '11', '16')
  await fsp.mkdir(codexDir, { recursive: true })
  await fsp.writeFile(path.join(codexDir, 'rollout-xyz.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { id: 'codex-sess-1', cwd: '/tmp/work/codexproj' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'text', text: 'codex 任务' }] } }),
  ].join('\n') + '\n')
  // Codex 会话索引（session_index.jsonl）：一条对应上面的 rollout，一条无关条目
  // 用于验证清理时无关条目保留。真实 Codex 把它放在 CODEX_HOME 根目录
  // （sessions / archived_sessions 的父目录），sessions/ 里面没有索引。
  await fsp.writeFile(path.join(home, '.codex', 'session_index.jsonl'), [
    JSON.stringify({ id: 'codex-sess-1', thread_name: 'Codex 索引标题' }),
    JSON.stringify({ id: 'codex-other', thread_name: '无关条目' }),
  ].join('\n') + '\n')

  // Gemini: JSON object with a messages array.
  const geminiDir = path.join(home, '.gemini', 'history')
  await fsp.mkdir(geminiDir, { recursive: true })
  await fsp.writeFile(path.join(geminiDir, 'session-g1.json'),
    JSON.stringify({ messages: [{ role: 'user', parts: [{ text: 'gemini 提问' }] }] }))

  // Kimi: directory session with wire.jsonl.
  const kimiDir = path.join(home, '.kimi', 'sessions', 'k-session-1')
  await fsp.mkdir(kimiDir, { recursive: true })
  await fsp.writeFile(path.join(kimiDir, 'wire.jsonl'),
    JSON.stringify({ message: { type: 'TurnBegin', payload: { user_input: 'kimi 你好' } } }) + '\n')

  // ZCode: shared SQLite DB (opencode-v1 family) with one old + one hot session.
  const zcodeDb = path.join(home, '.zcode', 'cli', 'db', 'db.sqlite')
  await fsp.mkdir(path.dirname(zcodeDb), { recursive: true })
  const db = new DatabaseSync(zcodeDb)
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY, title TEXT, directory TEXT,
      time_created INTEGER, time_updated INTEGER, parent_id TEXT
    );
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);
  `)
  const oldMs = now - 45 * 86_400_000
  db.prepare('INSERT INTO session (id, title, directory, time_created, time_updated, parent_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run('sess-old', '旧库内会话', '/tmp/work/zproj', oldMs, oldMs, null)
  db.prepare('INSERT INTO session (id, title, directory, time_created, time_updated, parent_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run('sess-hot', '正在使用的会话', '/tmp/work/zproj', now - 60_000, now - 60_000, null)
  db.prepare('INSERT INTO message (id, session_id, data) VALUES (?, ?, ?)')
    .run('m1', 'sess-old', JSON.stringify({ role: 'user', content: '库内历史' }))
  db.prepare('INSERT INTO part (id, message_id, data) VALUES (?, ?, ?)')
    .run('p1', 'm1', JSON.stringify({ text: 'part 数据' }))
  db.close()

  // Aux: ZCode CLI log dir (joins the zcode agent via agentId).
  const auxDir = path.join(home, '.zcode', 'cli', 'log')
  await fsp.mkdir(auxDir, { recursive: true })
  await fsp.writeFile(path.join(auxDir, 'run.log'), 'x'.repeat(4096))

  // Trae CN: 共享状态库（state.vscdb = 应用整体键值存储，会话是其中的 JSON 块）。
  // 塞入真实形态的聊天数据（带消息的会话）：只有库里确实有 AI 会话才被认领为
  // 整库清理目标；从没开过 AI 对话的库（纯编辑器状态）不列。
  const traeDb = path.join(home, 'Library', 'Application Support', 'Trae CN', 'User', 'globalStorage', 'state.vscdb')
  await fsp.mkdir(path.dirname(traeDb), { recursive: true })
  const tdb = new DatabaseSync(traeDb)
  tdb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)')
  tdb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
    'memento/icube-ai-agent-storage',
    JSON.stringify({
      sessions: [{
        id: 'trae-sess-1', title: 'Trae 会话', cwd: '/tmp/work/traeproj', createdAt: now - 86_400_000,
        messages: [{ role: 'user', content: '你好' }],
      }],
    }),
  )
  tdb.close()

  return {
    claudeFile: path.join(claudeDir, 'abc123.jsonl'),
    claudeSub: path.join(claudeDir, 'agent-sub1.jsonl'),
    codexFile: path.join(codexDir, 'rollout-xyz.jsonl'),
    codexIndex: path.join(home, '.codex', 'session_index.jsonl'),
    geminiFile: path.join(geminiDir, 'session-g1.json'),
    kimiDir,
    zcodeDb,
    auxDir,
    traeDb,
  }
}

/** Backdate fixture mtimes so they are not treated as "active" sessions. */
export async function ageFixtures(fx, hours = 2) {
  const past = new Date(Date.now() - hours * 3_600_000)
  const walk = async (target) => {
    const st = await fsp.stat(target).catch(() => null)
    if (!st) return
    await fsp.utimes(target, past, past).catch(() => {})
    if (!st.isDirectory()) return
    for (const entry of await fsp.readdir(target).catch(() => [])) {
      await walk(path.join(target, entry))
    }
  }
  // traeDb 也要回拨：整库清理来源的库文件刚被写入会被判为"使用中"
  // （对应应用正在运行），只有应用关闭后才是可清理状态。
  for (const target of [fx.claudeFile, fx.claudeSub, fx.codexFile, fx.geminiFile, fx.kimiDir, fx.auxDir, fx.traeDb]) {
    await walk(target)
  }
}

/** 构造合法的 zstd 帧（Raw 未压缩块，带内容长度）：fzstd 可解，不依赖 Node
 *  版本是否带 zlib zstd 支持。DSH / Codex 的压缩归档夹具共用。 */
export function makeZstd(text) {
  const content = Buffer.from(text, 'utf8')
  const header = Buffer.alloc(5)
  header.writeUInt32LE(0xFD2FB528, 0)
  header.writeUInt8(0xA0, 4)
  const fcs = Buffer.alloc(4)
  fcs.writeUInt32LE(content.length, 0)
  const parts = [header, fcs]
  const CHUNK = 128 * 1024
  let off = 0
  while (off < content.length || parts.length === 2) {
    const slice = content.subarray(off, Math.min(off + CHUNK, content.length))
    off += slice.length
    const last = off >= content.length ? 1 : 0
    const bh = Buffer.alloc(3)
    bh.writeUIntLE(slice.length * 8 + last, 0, 3)
    parts.push(bh, slice)
    if (last) break
  }
  return Buffer.concat(parts)
}
