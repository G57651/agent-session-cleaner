// Shared-database support tests: per-session listing, surgical deletion with
// mandatory backup, and inventory expansion into selectable db-session rows.

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { detectSqliteFamily, listSqliteSessions, deleteSqliteSessions, restoreSqliteSessionsFromBackup, purgeWorkBuddyIndexRows } from '../src/dbmeta.mjs'
import { scan } from '../src/scan.mjs'
import { buildInventory } from '../src/inventory.mjs'

async function makeZcodeDb(file) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT,
      time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);
  `)
  const now = Date.now()
  const insS = db.prepare('INSERT INTO session (id,title,directory,parent_id,time_created,time_updated) VALUES (?,?,?,?,?,?)')
  const insM = db.prepare('INSERT INTO message (id,session_id,data) VALUES (?,?,?)')
  const insP = db.prepare('INSERT INTO part (id,message_id,data) VALUES (?,?,?)')
  insS.run('s1', '第一个会话', 'D:/demo/proj-a', null, now - 86_400_000, now - 3_600_000)
  insM.run('m1', 's1', JSON.stringify({ text: 'hello world, this is the first message body' }))
  insP.run('p1', 'm1', JSON.stringify({ text: 'part payload one for size' }))
  insM.run('m2', 's1', JSON.stringify({ text: 'second message body, also for size' }))
  insS.run('s2', '第二个会话', 'D:/demo/proj-b', null, now - 7_200_000, now - 7_200_000)
  insM.run('m3', 's2', JSON.stringify({ text: 'other session body' }))
  db.close()
}

test('dbmeta: detect + list sessions with per-session bytes', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-db-'))
  const file = path.join(dir, 'db.sqlite')
  await makeZcodeDb(file)
  assert.equal((await detectSqliteFamily(file))?.family, 'opencode-v1')
  const sessions = await listSqliteSessions(file)
  assert.equal(sessions.length, 2)
  const s1 = sessions.find((s) => s.id === 's1')
  assert.equal(s1.title, '第一个会话')
  assert.equal(s1.directory, 'D:/demo/proj-a')
  assert.ok(s1.bytes > 60, 'message + part bytes counted')
  assert.ok(s1.messageCount >= 2)
})

test('dbmeta: delete removes rows, keeps others, writes restorable backup', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-db-'))
  const file = path.join(dir, 'db.sqlite')
  await makeZcodeDb(file)
  const backup = path.join(dir, 'backup', 'db.sqlite')
  const res = await deleteSqliteSessions(file, ['s1'], { backupPath: backup })
  assert.equal(res.deleted, 1)
  const after = await listSqliteSessions(file)
  assert.deepEqual(after.map((s) => s.id), ['s2'])
  assert.ok(await fsp.stat(backup), 'backup file exists')
  const backupSessions = await listSqliteSessions(backup)
  assert.ok(backupSessions.some((s) => s.id === 's1'), 'backup still contains the deleted session')
})

test('dbmeta: refuses non-session databases', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-db-'))
  const txt = path.join(dir, 'not-a-db.txt')
  await fsp.writeFile(txt, 'hello')
  await assert.rejects(deleteSqliteSessions(txt, ['x']), /不是可识别的会话库/)
})

function makeSqlite(file, ddl, rows) {
  const db = new DatabaseSync(file)
  db.exec(ddl)
  for (const [sql, params] of rows) db.prepare(sql).run(...params)
  db.close()
}

test('goose: per-session delete removes messages + sub_agent children', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-goose-'))
  const file = path.join(dir, 'sessions.db')
  makeSqlite(file,
    `CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, description TEXT, working_dir TEXT,
      session_type TEXT, parent_session_id TEXT, created_at TEXT, updated_at TEXT);
     CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT,
      content_json TEXT, created_timestamp TEXT);`,
    [
      ["INSERT INTO sessions (id,name,description,working_dir,session_type,parent_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
       ['g1', 'Goose 会话一', 'd', 'D:/demo/a', 'user', null, '2026-01-01 00:00:00', '2026-01-01 00:00:00']],
      ["INSERT INTO messages (session_id,role,content_json,created_timestamp) VALUES (?,?,?,?)",
       ['g1', 'user', JSON.stringify({ text: 'goose body' }), '2026-01-01 00:00:00']],
      ["INSERT INTO sessions (id,name,description,working_dir,session_type,parent_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
       ['g1-sub', 'sub', 'd', 'D:/demo/a', 'sub_agent', 'g1', '2026-01-01 00:00:00', '2026-01-01 00:00:00']],
      ["INSERT INTO sessions (id,name,description,working_dir,session_type,parent_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
       ['g2', 'Goose 会话二', 'd', 'D:/demo/a', 'user', null, '2026-01-02 00:00:00', '2026-01-02 00:00:00']],
    ])
  const sessions = await listSqliteSessions(file)
  assert.deepEqual(sessions.map((s) => s.id), ['g1', 'g2'])
  const backup = path.join(dir, 'backup.db')
  const res = await deleteSqliteSessions(file, ['g1'], { backupPath: backup })
  assert.equal(res.deleted, 1)
  const after = await listSqliteSessions(file)
  assert.deepEqual(after.map((s) => s.id), ['g2'])
  const db = new DatabaseSync(file)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0, 'goose messages removed')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_type = 'sub_agent'").get().n, 0, 'sub_agent child removed')
  db.close()
  assert.ok(await fsp.stat(backup))
})

test('zed: thread row deletion removes main + children', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-zed-'))
  const file = path.join(dir, 'threads.db')
  makeSqlite(file,
    `CREATE TABLE threads (id TEXT PRIMARY KEY, summary TEXT, folder_paths TEXT, created_at TEXT,
      updated_at TEXT, parent_id TEXT, data_type TEXT, data BLOB);`,
    [
      ["INSERT INTO threads (id,summary,folder_paths,created_at,updated_at,parent_id,data_type,data) VALUES (?,?,?,?,?,?,?,?)",
       ['z1', 'Zed 会话一', 'D:/demo', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', null, 'zstd', Buffer.from('zstd-blob-bytes-for-size')]],
      ["INSERT INTO threads (id,summary,folder_paths,created_at,updated_at,parent_id,data_type,data) VALUES (?,?,?,?,?,?,?,?)",
       ['z1-child', 'child', 'D:/demo', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'z1', 'zstd', Buffer.from('child')]],
      ["INSERT INTO threads (id,summary,folder_paths,created_at,updated_at,parent_id,data_type,data) VALUES (?,?,?,?,?,?,?,?)",
       ['z2', 'Zed 会话二', 'D:/demo', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z', null, 'zstd', Buffer.from('keep')]],
    ])
  const sessions = await listSqliteSessions(file)
  assert.deepEqual(sessions.map((s) => s.id), ['z1', 'z2'])
  assert.ok(sessions[0].bytes > 20, 'inline blob bytes counted')
  await deleteSqliteSessions(file, ['z1'])
  const after = await listSqliteSessions(file)
  assert.deepEqual(after.map((s) => s.id), ['z2'])
  const db = new DatabaseSync(file)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM threads WHERE parent_id = 'z1'").get().n, 0, 'child thread removed')
  db.close()
})

test('crush: per-session delete removes messages + read_files + children', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-crush-'))
  const file = path.join(dir, 'crush.db')
  makeSqlite(file,
    `CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, parent_session_id TEXT, summary_message_id TEXT,
      prompt_tokens INTEGER, created_at INTEGER, updated_at INTEGER);
     CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, parts TEXT,
      created_at INTEGER, is_summary_message INTEGER);
     CREATE TABLE read_files (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, path TEXT);`,
    [
      ["INSERT INTO sessions (id,title,parent_session_id,summary_message_id,created_at,updated_at) VALUES (?,?,?,?,?,?)",
       ['c1', 'Crush 会话一', null, null, 100, 200]],
      ["INSERT INTO messages (session_id,role,parts,created_at,is_summary_message) VALUES (?,?,?,?,?)",
       ['c1', 'user', JSON.stringify({ text: 'crush body' }), 100, 0]],
      ["INSERT INTO read_files (session_id,path) VALUES (?,?)", ['c1', 'D:/demo/a.ts']],
      ["INSERT INTO sessions (id,title,parent_session_id,summary_message_id,created_at,updated_at) VALUES (?,?,?,?,?,?)",
       ['c1-child', 'child', 'c1', null, 100, 200]],
      ["INSERT INTO sessions (id,title,parent_session_id,summary_message_id,created_at,updated_at) VALUES (?,?,?,?,?,?)",
       ['c2', 'Crush 会话二', null, null, 100, 200]],
    ])
  const sessions = await listSqliteSessions(file)
  assert.deepEqual(sessions.map((s) => s.id), ['c1', 'c2'])
  await deleteSqliteSessions(file, ['c1'])
  const after = await listSqliteSessions(file)
  assert.deepEqual(after.map((s) => s.id), ['c2'])
  const db = new DatabaseSync(file)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM read_files').get().n, 0, 'read_files rows removed')
  db.close()
})

test('hermes: per-session delete removes messages, keeps others', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-hermes-'))
  const file = path.join(dir, 'state.db')
  makeSqlite(file,
    `CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, started_at TEXT, ended_at TEXT);
     CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, created_at TEXT);`,
    [
      ["INSERT INTO sessions (id,title,cwd,started_at,ended_at) VALUES (?,?,?,?,?)",
       ['h1', 'Hermes 会话一', 'D:/demo', '2026-01-01T00:00:00Z', '2026-01-01T01:00:00Z']],
      ["INSERT INTO messages (session_id,role,content,created_at) VALUES (?,?,?,?)",
       ['h1', 'user', 'hermes body', '2026-01-01T00:00:00Z']],
      ["INSERT INTO sessions (id,title,cwd,started_at,ended_at) VALUES (?,?,?,?,?)",
       ['h2', 'Hermes 会话二', 'D:/demo', '2026-01-02T00:00:00Z', '2026-01-02T01:00:00Z']],
    ])
  const sessions = await listSqliteSessions(file)
  assert.deepEqual(sessions.map((s) => s.id), ['h1', 'h2'])
  await deleteSqliteSessions(file, ['h1'])
  const after = await listSqliteSessions(file)
  assert.deepEqual(after.map((s) => s.id), ['h2'])
  const db = new DatabaseSync(file)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0, 'hermes messages removed')
  db.close()
})

test('workbuddy: index purge removes sessions row by id + session_usage, backup keeps originals', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-workbuddy-'))
  const file = path.join(dir, 'workbuddy.db')
  makeSqlite(file,
    `CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT,
      status TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);
     CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER, updated_at INTEGER);`,
    [
      ["INSERT INTO sessions (id,cwd,title,custom_title,status,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?)",
       ['w1', 'D:/demo', '审计批处理脚本代码缺陷', null, 'active', 1000, 2000, -1]],
      ["INSERT INTO session_usage (session_id,used,size,updated_at) VALUES (?,?,?,?)", ['w1', 3, 4096, 2000]],
      ["INSERT INTO sessions (id,cwd,title,custom_title,status,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?)",
       ['w2', 'D:/demo', '制作一个网站', null, 'active', 1000, 2000, -1]],
    ])
  const backup = path.join(dir, 'workbuddy-backup.db')
  const n = await purgeWorkBuddyIndexRows(file, ['w1'], { backupPath: backup })
  assert.equal(n, 1, 'one sessions row removed')
  const db = new DatabaseSync(file)
  assert.deepEqual(db.prepare('SELECT id FROM sessions ORDER BY id').all().map((r) => r.id), ['w2'])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_usage').get().n, 0, 'session_usage row removed')
  db.close()
  // 备份里应有原始两行，可用于还原
  const bk = new DatabaseSync(backup)
  assert.equal(bk.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 2)
  assert.equal(bk.prepare('SELECT COUNT(*) AS n FROM session_usage').get().n, 1)
  bk.close()
})

test('trae: JSON rewrite removes only the targeted session, backup restorable', async () => {  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-trae-'))
  const file = path.join(dir, 'state.vscdb')
  makeSqlite(file,
    'CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB);',
    [
      ["INSERT INTO ItemTable (key,value) VALUES (?,?)",
       ['memento/icube-ai-agent-storage', JSON.stringify({
         sessions: [
           { sessionId: 't1', title: 'Trae 会话一', cwd: 'D:/demo', messages: [{ role: 'user', text: 'body' }] },
           { sessionId: 't2', title: 'Trae 会话二', cwd: 'D:/demo', messages: [{ role: 'user', text: 'keep' }] },
         ],
       })]],
      ["INSERT INTO ItemTable (key,value) VALUES (?,?)",
       ['chat.ChatSessionStore.index', JSON.stringify({ t1: { title: 'Trae 会话一' }, t2: { title: 'Trae 会话二' } })]],
    ])
  const sessions = await listSqliteSessions(file)
  assert.equal(sessions.length, 2)
  const backup = path.join(dir, 'backup.db')
  const res = await deleteSqliteSessions(file, ['t1'], { backupPath: backup })
  // deleted 按会话数计（不是移除的 JSON 条目数）：t1 同时存在于会话列表和
  // ChatSessionStore.index 共 2 处，但删除的是 1 个会话
  assert.equal(res.deleted, 1)
  const after = await listSqliteSessions(file)
  assert.deepEqual(after.map((s) => s.id), ['t2'])
  const backupSessions = await listSqliteSessions(backup)
  assert.equal(backupSessions.length, 2)
})

test('inventory: trae db expands into selectable db-session children', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-inv2-'))
  const env = {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  }
  const user = path.join(env.APPDATA, 'Trae CN', 'User')
  const dbFile = path.join(user, 'globalStorage', 'state.vscdb')
  await fsp.mkdir(path.dirname(dbFile), { recursive: true })
  const db = new DatabaseSync(dbFile)
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)')
  db.prepare('INSERT INTO ItemTable (key,value) VALUES (?,?)').run(
    'memento/icube-ai-agent-storage',
    JSON.stringify({ sessions: [{ sessionId: 't1', title: 'Trae 会话一', cwd: 'D:/demo', messages: [{ role: 'user', text: 'body' }] }] }),
  )
  db.close()
  const result = await scan({ home, platform: 'win32', env, all: true })
  const inventory = await buildInventory(result)
  const source = inventory.sources.find((s) => s.id === 'trae')
  assert.ok(source, 'trae source missing')
  const items = source.projects.flatMap((p) => p.artifacts)
  assert.equal(items.filter((a) => a.kind === 'db-session').length, 1)
  assert.ok(items.every((a) => a.selectable))
  assert.ok(items.some((a) => a.title === 'Trae 会话一'))
})

// ZCode v2 任务台账：会话是 tasks 表一行（主键 task_id），附属信息在
// task_group_admissions / session_creation_commands / task_purge 里。
function makeZcodeTasksDb(file, rows) {
  makeSqlite(file,
    `CREATE TABLE tasks (task_id TEXT PRIMARY KEY, workspace_key TEXT, workspace_path TEXT, title TEXT,
      task_status TEXT, created_at INTEGER, updated_at INTEGER, deleted INTEGER, meta_json TEXT);
     CREATE TABLE task_group_members (group_id TEXT, workspace_key TEXT, task_id TEXT, sort_order INTEGER);
     CREATE TABLE task_group_admissions (workspace_key TEXT, task_id TEXT, system_kind TEXT, user_organized INTEGER);
     CREATE TABLE session_creation_commands (workspace_key TEXT, client_id TEXT, command_id TEXT, session_id TEXT);
     CREATE TABLE automation_runs (run_id TEXT, automation_id TEXT, workspace_key TEXT, session_id TEXT);
     CREATE TABLE task_purge (workspace_key TEXT, task_id TEXT, state TEXT);
     CREATE TABLE projects (project_id TEXT PRIMARY KEY, name TEXT, deleted INTEGER);`,
    rows)
}

test('zcode v2 台账: detect + list by task_id', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-zcode-tasks-'))
  const file = path.join(dir, 'tasks-index.sqlite')
  const now = Date.now()
  makeZcodeTasksDb(file, [
    ['INSERT INTO tasks (task_id,workspace_key,workspace_path,title,task_status,created_at,updated_at,deleted,meta_json) VALUES (?,?,?,?,?,?,?,?,?)',
      ['sess_a', 'wk-a', 'D:/demo/proj-a', '每日自动领取额度', 'completed', now - 2 * 86_400_000, now - 86_400_000, 0, '{}']],
    ['INSERT INTO tasks (task_id,workspace_key,workspace_path,title,task_status,created_at,updated_at,deleted,meta_json) VALUES (?,?,?,?,?,?,?,?,?)',
      ['sess_b', 'wk-b', 'D:/demo/proj-b', '', 'completed', now - 5 * 86_400_000, now - 4 * 86_400_000, 0, '{}']],
  ])
  assert.equal((await detectSqliteFamily(file))?.family, 'zcode-tasks')
  const sessions = await listSqliteSessions(file)
  assert.deepEqual(sessions.map((s) => s.id), ['sess_a', 'sess_b'])
  assert.equal(sessions[0].title, '每日自动领取额度')
  assert.equal(sessions[0].directory, 'D:/demo/proj-a')
  assert.ok(sessions[0].updatedAtMs > 0, 'updated_at 被换算成毫秒')
})

test('zcode v2 台账: 删除任务行 + 附属行，保留 task_purge/projects，空草稿目录一并清', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-zcode-tasks-'))
  // 与真实布局一致：<base>\.zcode\v2\tasks-index.sqlite + <base>\.zcode\workspace\draft-*
  const zcodeHome = path.join(dir, '.zcode')
  const file = path.join(zcodeHome, 'v2', 'tasks-index.sqlite')
  const now = Date.now()
  await fsp.mkdir(path.dirname(file), { recursive: true })
  // 会话 a 独占 draft-a（只有 ZCode 自己的标记文件）→ 可删
  const draftA = path.join(zcodeHome, 'workspace', 'draft-11111111-2222-3333-4444-555555555555')
  // 会话 b 的 draft-b 里有 agent 生成的项目文件 → 必须保留
  const draftB = path.join(zcodeHome, 'workspace', 'draft-99999999-8888-7777-6666-555555555555')
  await fsp.mkdir(draftA, { recursive: true })
  await fsp.mkdir(draftB, { recursive: true })
  await fsp.writeFile(path.join(draftA, '.zcode-share-imports.json'), '{}')
  await fsp.writeFile(path.join(draftB, 'main.py'), 'print(1)\n')
  makeZcodeTasksDb(file, [
    ['INSERT INTO tasks (task_id,workspace_key,workspace_path,title,task_status,created_at,updated_at,deleted,meta_json) VALUES (?,?,?,?,?,?,?,?,?)',
      ['sess_a', 'wk-a', draftA, '待删会话', 'completed', now, now, 0, '{}']],
    ['INSERT INTO tasks (task_id,workspace_key,workspace_path,title,task_status,created_at,updated_at,deleted,meta_json) VALUES (?,?,?,?,?,?,?,?,?)',
      ['sess_b', 'wk-b', draftB, '保留会话', 'completed', now, now, 0, '{}']],
    ['INSERT INTO task_group_admissions (workspace_key,task_id,system_kind,user_organized) VALUES (?,?,?,?)', ['wk-a', 'sess_a', null, 1]],
    ['INSERT INTO session_creation_commands (workspace_key,client_id,command_id,session_id) VALUES (?,?,?,?)', ['wk-a', 'c1', 'cmd-1', 'sess_a']],
    ['INSERT INTO automation_runs (run_id,automation_id,workspace_key,session_id) VALUES (?,?,?,?)', ['r1', 'auto-1', 'wk-a', 'sess_a']],
    ['INSERT INTO task_purge (workspace_key,task_id,state) VALUES (?,?,?)', ['wk-a', 'sess_a', 'deleted']],
    ['INSERT INTO projects (project_id,name,deleted) VALUES (?,?,?)', ['p1', '训练计划', 0]],
  ])
  const backup = path.join(dir, 'backup', 'tasks-index.sqlite')
  const res = await deleteSqliteSessions(file, ['sess_a'], { backupPath: backup })
  assert.equal(res.deleted, 1)
  assert.equal(res.family, 'zcode-tasks')
  assert.deepEqual(res.removedWorkspaces, [draftA], '空草稿目录被清理')

  const db = new DatabaseSync(file)
  assert.deepEqual(db.prepare('SELECT task_id FROM tasks ORDER BY task_id').all().map((r) => r.task_id), ['sess_b'])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_group_members').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_creation_commands').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM automation_runs').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_purge').get().n, 1, 'task_purge 属于应用自己的账，不动')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM projects').get().n, 1, '项目本体不动')
  db.close()

  assert.equal(await fsp.access(draftA).then(() => true, () => false), false, '空草稿目录已删除')
  assert.equal(await fsp.access(path.join(draftB, 'main.py')).then(() => true, () => false), true, '有用户文件的草稿目录保留')

  // 备份里应仍留着被删的会话，可还原
  const backupSessions = await listSqliteSessions(backup)
  assert.ok(backupSessions.some((s) => s.id === 'sess_a'))
  const restored = await restoreSqliteSessionsFromBackup(backup, file, ['sess_a'])
  assert.equal(restored.restored, 1)
  const after = await listSqliteSessions(file)
  assert.deepEqual(after.map((s) => s.id).sort(), ['sess_a', 'sess_b'])
})

test('zcode v2 台账: 拒绝删除不存在于备份的会话', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-zcode-tasks-'))
  const file = path.join(dir, 'tasks-index.sqlite')
  const now = Date.now()
  makeZcodeTasksDb(file, [
    ['INSERT INTO tasks (task_id,workspace_key,workspace_path,title,task_status,created_at,updated_at,deleted,meta_json) VALUES (?,?,?,?,?,?,?,?,?)',
      ['sess_x', 'wk-x', 'D:/demo/x', '会话x', 'completed', now, now, 0, '{}']],
  ])
  const backup = path.join(dir, 'tasks-index.sqlite.bak')
  await deleteSqliteSessions(file, ['sess_x'], { backupPath: backup })
  await assert.rejects(restoreSqliteSessionsFromBackup(backup, file, ['sess_missing']), /部分会话不在该备份中/)
})
