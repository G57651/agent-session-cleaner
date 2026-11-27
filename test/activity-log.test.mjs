// Activity log feature: settings toggle + JSONL logging of every delete/restore.

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadSettings, saveSettings, settingsFile } from '../src/settings.mjs'
import { appendActivityLog, listActivityEntries, formatActivityEntry } from '../src/activitylog.mjs'
import { stableId } from '../src/util.mjs'
import { main } from '../src/engine.mjs'

async function makeTmpDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

// 把备份/日志/隔离区都指到临时目录，避免测试污染仓库（terminalDir 回退到 test/）
async function isolate(home) {
  const dir = path.join(home, '__paths')
  process.env.ASC_BACKUP_DIR = path.join(dir, 'bk')
  process.env.ASC_LOG_DIR = path.join(dir, 'lg')
  return dir
}
function unisolate() {
  delete process.env.ASC_BACKUP_DIR
  delete process.env.ASC_LOG_DIR
}

test('settings: activity log defaults to on, toggle persists', async () => {
  const home = await makeTmpDir('asc-set-')
  assert.equal((await loadSettings(home)).activityLog, true, 'default on')
  assert.equal((await loadSettings(home)).logDir, null)
  await saveSettings(home, { activityLog: false })
  assert.equal((await loadSettings(home)).activityLog, false)
  await saveSettings(home, { activityLog: true, logDir: 'D:/asc-logs' })
  const s = await loadSettings(home)
  assert.equal(s.activityLog, true)
  assert.equal(s.logDir, 'D:\\asc-logs')
  assert.ok((await fsp.stat(settingsFile(home))).isFile(), 'settings file written')
})

test('activity log: appends JSONL to ASC_LOG_DIR, honors the off switch', async () => {
  const home = await makeTmpDir('asc-log-')
  const dir = path.join(home, 'mylogs')
  process.env.ASC_LOG_DIR = dir
  try {
    const r1 = await appendActivityLog(home, { action: 'clean', mode: 'quarantine', quarantined: 1 })
    assert.equal(r1.written, true)
    assert.ok(r1.file.startsWith(dir), 'log goes to the configured dir')
    await saveSettings(home, { activityLog: false })
    const r2 = await appendActivityLog(home, { action: 'clean', mode: 'quarantine' })
    assert.equal(r2.written, false, 'off switch suppresses logging')
    await saveSettings(home, { activityLog: true })
    await appendActivityLog(home, { action: 'restore', restored: 2 })

    const { entries } = await listActivityEntries(home, { limit: 10 })
    assert.equal(entries.length, 2, 'suppressed entry not recorded')
    assert.equal(entries[0].action, 'restore', 'newest first')
    assert.equal(entries[1].action, 'clean')
    const text = await fsp.readFile(path.join(dir, `activity-${new Date().toISOString().slice(0, 7)}.jsonl`), 'utf8')
    assert.equal(text.trim().split('\n').length, 2, 'one JSON object per line')
    const pretty = formatActivityEntry(entries[0])
    assert.ok(pretty.includes('restore') && pretty.includes('恢复'), 'readable rendering')
  } finally {
    delete process.env.ASC_LOG_DIR
  }
})

test('engine settings command: --json reports state and --activity-log toggles', async () => {
  const home = await makeTmpDir('asc-set2-')
  await isolate(home)
  const capture = async (args) => {
    const orig = console.log
    let out = ''
    console.log = (text) => { out += text + '\n' }
    try {
      await main(args)
    } finally {
      console.log = orig
    }
    return JSON.parse(out)
  }
  const first = await capture(['settings', '--json', '--home', home])
  assert.equal(first.activityLog, true, 'default on')
  assert.ok(first.logRoot.length > 0, 'log root reported')
  const second = await capture(['settings', '--json', '--activity-log', 'off', '--home', home])
  assert.equal(second.activityLog, false, 'toggled off in same call')
  assert.equal((await loadSettings(home)).activityLog, false, 'persisted')
  const third = await capture(['settings', '--json', '--activity-log', 'on', '--home', home])
  assert.equal(third.activityLog, true, 'toggled back on')
  const fourth = await capture(['settings', '--json', '--agent-view', 'rail', '--home', home])
  assert.equal(fourth.agentView, 'rail', 'agent view switched to rail')
  assert.equal((await loadSettings(home)).agentView, 'rail', 'agent view persisted')
  const fifth = await capture(['settings', '--json', '--agent-view', 'tabs', '--home', home])
  assert.equal(fifth.agentView, 'tabs', 'agent view switched back to tabs')
  // 删除前备份：默认开启，可关闭并持久化
  assert.equal(first.backupBeforeDelete, true, 'backup before delete defaults on')
  assert.ok(first.backupRoot.length > 0, 'backup root exposed')
  assert.ok(first.quarantineDir.toLowerCase().endsWith('quarantine'), 'quarantine dir exposed')
  const sixth = await capture(['settings', '--json', '--backup-before-delete', 'off', '--home', home])
  assert.equal(sixth.backupBeforeDelete, false, 'backup toggled off')
  assert.equal((await loadSettings(home)).backupBeforeDelete, false, 'backup setting persisted')
  const seventh = await capture(['settings', '--json', '--backup-before-delete', 'on', '--home', home])
  assert.equal(seventh.backupBeforeDelete, true, 'backup toggled back on')
  unisolate()
})

test('activity log: clean + restore-db end-to-end write entries (via main)', async () => {
  const home = await makeTmpDir('asc-e2e-')
  const backupDir = path.join(home, 'backups')
  const logDir = path.join(home, 'logs')
  const dbFile = path.join(home, '.zcode', 'cli', 'db', 'db.sqlite')
  await fsp.mkdir(path.dirname(dbFile), { recursive: true })
  const db = new DatabaseSync(dbFile)
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT,
      time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);
  `)
  const now = Date.now()
  const insS = db.prepare('INSERT INTO session (id,title,directory,parent_id,time_created,time_updated) VALUES (?,?,?,?,?,?)')
  const insM = db.prepare('INSERT INTO message (id,session_id,data) VALUES (?,?,?)')
  insS.run('s-del', '要删除的旧会话', 'D:/demo/proj-a', null, now - 86_400_000 * 3, now - 86_400_000 * 2)
  insM.run('m1', 's-del', JSON.stringify({ text: 'doomed session body for the activity log test' }))
  insS.run('s-keep', '要保留的旧会话', 'D:/demo/proj-a', null, now - 86_400_000 * 3, now - 86_400_000 * 2)
  insM.run('m2', 's-keep', JSON.stringify({ text: 'keeper body' }))
  db.close()

  const id = stableId('zcode', dbFile + '#s-del')
  const selFile = path.join(home, 'selection.json')
  await fsp.writeFile(selFile, JSON.stringify({ version: 1, options: { all: true }, ids: [id] }), 'utf8')

  process.env.ASC_BACKUP_DIR = backupDir
  process.env.ASC_LOG_DIR = logDir
  const prevExit = process.exitCode
  try {
    await main(['clean', '--selection', selFile, '--apply', '--yes', '--home', home])
    await main(['restore-db', '--last', '--home', home])

    // 断言要在 ASC_LOG_DIR 仍生效时读（finally 会清掉覆盖）
    const { entries } = await listActivityEntries(home, { limit: 10 })
    const clean = entries.find((e) => e.action === 'clean')
    const restore = entries.find((e) => e.action === 'restore-db')
    assert.ok(clean, 'clean entry recorded')
    assert.equal(clean.dbDeleted, 1)
    assert.equal(clean.items.length, 1)
    assert.equal(clean.items[0].title, '要删除的旧会话')
    assert.match(clean.items[0].path, /#s-del$/)
    assert.ok(Array.isArray(clean.backups) && clean.backups.length === 1, 'backup path recorded')
    assert.ok(restore, 'restore-db entry recorded')
    assert.equal(restore.restored, 1)
    assert.ok(restore.backup.startsWith(backupDir))
    assert.ok(restore.liveDb.toLowerCase().endsWith('db.sqlite'))
  } finally {
    delete process.env.ASC_BACKUP_DIR
    delete process.env.ASC_LOG_DIR
  }
  process.exitCode = prevExit

  // 清理确实生效又被恢复：两个会话都在
  const after = new DatabaseSync(dbFile)
  const ids = after.prepare('SELECT id FROM session ORDER BY id').all().map((r) => r.id)
  after.close()
  assert.deepEqual(ids, ['s-del', 's-keep'])
})

test('backup before delete off: no DB backup written, deletion still works', async () => {
  const home = await makeTmpDir('asc-nobk-')
  const backupDir = path.join(home, 'backups')
  const logDir = path.join(home, 'logs')
  const dbFile = path.join(home, '.zcode', 'cli', 'db', 'db.sqlite')
  await fsp.mkdir(path.dirname(dbFile), { recursive: true })
  const db = new DatabaseSync(dbFile)
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT,
      time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);
  `)
  const now = Date.now()
  const insS = db.prepare('INSERT INTO session (id,title,directory,parent_id,time_created,time_updated) VALUES (?,?,?,?,?,?)')
  const insM = db.prepare('INSERT INTO message (id,session_id,data) VALUES (?,?,?)')
  insS.run('n-del', '待删除会话', 'D:/demo/x', null, now - 86_400_000 * 3, now - 86_400_000 * 2)
  insM.run('nm1', 'n-del', JSON.stringify({ text: 'body for the no-backup case' }))
  insS.run('n-keep', '保留会话', 'D:/demo/x', null, now - 86_400_000 * 3, now - 86_400_000 * 2)
  db.close()

  await saveSettings(home, { backupBeforeDelete: false })
  const id = stableId('zcode', dbFile + '#n-del')
  const selFile = path.join(home, 'selection.json')
  await fsp.writeFile(selFile, JSON.stringify({ version: 1, options: { all: true }, ids: [id] }), 'utf8')

  process.env.ASC_BACKUP_DIR = backupDir
  process.env.ASC_LOG_DIR = logDir
  const prevExit = process.exitCode
  try {
    await main(['clean', '--selection', selFile, '--apply', '--yes', '--home', home])
    const { entries } = await listActivityEntries(home, { limit: 5 })
    const clean = entries.find((e) => e.action === 'clean')
    assert.ok(clean, 'clean entry recorded')
    assert.equal(clean.dbDeleted, 1)
    assert.equal(clean.backupSkipped, true, 'backupSkipped flag recorded')
    assert.deepEqual(clean.backups, [], 'no backup path recorded')
  } finally {
    delete process.env.ASC_BACKUP_DIR
    delete process.env.ASC_LOG_DIR
  }
  process.exitCode = prevExit

  // 备份目录不应产生任何 .db 文件
  let backupFiles = []
  try { backupFiles = await fsp.readdir(backupDir, { recursive: true }) } catch { backupFiles = [] }
  assert.equal(backupFiles.filter((f) => String(f).endsWith('.db')).length, 0, 'no DB backup file written')

  const after = new DatabaseSync(dbFile)
  const ids = after.prepare('SELECT id FROM session ORDER BY id').all().map((r) => r.id)
  after.close()
  assert.deepEqual(ids, ['n-keep'], 'session deleted without backup')
})

test('custom paths: backup / log / quarantine / settings file all take effect', async () => {
  const home = await makeTmpDir('asc-custom-')
  const custom = path.join(home, 'my-store')
  const backupDir = path.join(custom, 'bk')
  const logDir = path.join(custom, 'lg')
  const quarantineDir = path.join(custom, 'qz')
  const settingsPath = path.join(custom, 'my-settings.json')
  const dbFile = path.join(home, '.zcode', 'cli', 'db', 'db.sqlite')
  await fsp.mkdir(path.dirname(dbFile), { recursive: true })
  const db = new DatabaseSync(dbFile)
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT,
      time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);
  `)
  const now = Date.now()
  db.prepare('INSERT INTO session (id,title,directory,parent_id,time_created,time_updated) VALUES (?,?,?,?,?,?)')
    .run('c-del', '自定义路径会话', 'D:/demo/y', null, now - 86_400_000 * 3, now - 86_400_000 * 2)
  db.prepare('INSERT INTO message (id,session_id,data) VALUES (?,?,?)')
    .run('cm1', 'c-del', JSON.stringify({ text: 'body for the custom paths case' }))
  db.close()

  const capture = async (args) => {
    const orig = console.log
    let out = ''
    console.log = (text) => { out += text + '\n' }
    try { await main(args) } finally { console.log = orig }
    return JSON.parse(out)
  }

  delete process.env.ASC_BACKUP_DIR
  delete process.env.ASC_LOG_DIR
  // 自定义四项位置
  const s1 = await capture(['settings', '--json',
    '--backup-dir', backupDir, '--log-dir', logDir,
    '--quarantine-dir', quarantineDir, '--settings-file', settingsPath, '--home', home])
  assert.equal(s1.backupRoot.toLowerCase(), backupDir.toLowerCase(), 'backup dir applied')
  assert.equal(s1.logRoot.toLowerCase(), logDir.toLowerCase(), 'log dir applied')
  // quarantineDir 展示的是实际批次父目录（自定义根 + quarantine 子目录）
  assert.equal(s1.quarantineDir.toLowerCase(), path.join(quarantineDir, 'quarantine').toLowerCase(), 'quarantine dir applied')
  assert.equal(s1.settingsFile.toLowerCase(), settingsPath.toLowerCase(), 'settings file moved')
  assert.ok(await fsp.stat(settingsPath), 'settings file exists at the custom path')

  // 设置持久化在自定义文件中：重新读取仍然是改过的值
  const persisted = await loadSettings(home)
  assert.equal(persisted.backupDir.toLowerCase(), backupDir.toLowerCase())
  assert.equal(persisted.quarantineDir.toLowerCase(), quarantineDir.toLowerCase())

  // 真正清理：备份落自定义备份目录、隔离批次落自定义隔离区
  const id = stableId('zcode', dbFile + '#c-del')
  const selFile = path.join(home, 'selection.json')
  await fsp.writeFile(selFile, JSON.stringify({ version: 1, options: { all: true }, ids: [id] }), 'utf8')
  const prevExit = process.exitCode
  await main(['clean', '--selection', selFile, '--apply', '--yes', '--home', home])
  process.exitCode = prevExit

  const backupFiles = await fsp.readdir(backupDir, { recursive: true })
  assert.ok(backupFiles.some((f) => String(f).endsWith('.sqlite')), 'backup written to custom backup dir')
  const { dir } = await listActivityEntries(home, { limit: 1 })
  assert.equal(dir.toLowerCase(), logDir.toLowerCase(), 'activity log written to custom log dir')

  // 恢复时能在自定义隔离区找到批次（文件会话），库内恢复读自定义备份目录
  const restoreOut = await (async () => {
    const orig = console.log
    let out = ''
    console.log = (t) => { out += t + '\n' }
    try { await main(['restore-db', '--last', '--home', home]) } finally { console.log = orig }
    return out
  })()
  assert.match(restoreOut, /已从备份恢复 1 个会话/, 'restore-db uses the custom backup dir')
})

test('changing a location migrates existing backups / logs / quarantine / settings file', async () => {
  const home = await makeTmpDir('asc-move-')
  const dbFile = path.join(home, '.zcode', 'cli', 'db', 'db.sqlite')
  await fsp.mkdir(path.dirname(dbFile), { recursive: true })
  const db = new DatabaseSync(dbFile)
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT,
      time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);
  `)
  const now = Date.now()
  db.prepare('INSERT INTO session (id,title,directory,parent_id,time_created,time_updated) VALUES (?,?,?,?,?,?)')
    .run('m-del', '迁移前会话', 'D:/demo/z', null, now - 86_400_000 * 3, now - 86_400_000 * 2)
  db.prepare('INSERT INTO message (id,session_id,data) VALUES (?,?,?)')
    .run('mm1', 'm-del', JSON.stringify({ text: 'body before migration' }))
  db.close()

  delete process.env.ASC_BACKUP_DIR
  delete process.env.ASC_LOG_DIR
  // 「默认位置」的根指向临时目录，避免测试污染仓库（terminalDir 回退到 test/）
  const launchDir = path.join(home, 'launcher')
  await fsp.mkdir(launchDir, { recursive: true })
  process.env.ASC_LAUNCH_DIR = launchDir
  // 默认位置先产生备份与日志
  const id = stableId('zcode', dbFile + '#m-del')
  const selFile = path.join(home, 'selection.json')
  await fsp.writeFile(selFile, JSON.stringify({ version: 1, options: { all: true }, ids: [id] }))
  const capture = async (args) => {
    const orig = console.log
    let out = ''
    console.log = (text) => { out += text + '\n' }
    try { await main(args) } finally { console.log = orig }
    return JSON.parse(out)
  }

  const prevExit = process.exitCode
  await main(['clean', '--selection', selFile, '--apply', '--yes', '--home', home])
  process.exitCode = prevExit

  const baseline = await capture(['settings', '--json', '--home', home])
  const oldBackup = baseline.backupRoot
  const oldLogs = baseline.logRoot
  const oldQuarantine = baseline.quarantineDir
  const oldSettings = baseline.settingsFile
  const oldBackupEntries = await fsp.readdir(oldBackup).catch(() => [])
  assert.ok(oldBackupEntries.length > 0, 'baseline: backup exists in default dir')
  assert.ok((await fsp.readdir(oldLogs).catch(() => [])).some((f) => f.endsWith('.jsonl')), 'baseline: log exists')
  // 造一个隔离批次，用于验证隔离区迁移
  const fakeBatch = path.join(oldQuarantine, '2026-01-01T00-00-00-000Z')
  await fsp.mkdir(fakeBatch, { recursive: true })
  await fsp.writeFile(path.join(fakeBatch, 'manifest.json'), '{"version":1}', 'utf8')

  const target = path.join(home, 'moved')
  const res = await capture(['settings', '--json',
    '--backup-dir', path.join(target, 'bk'),
    '--log-dir', path.join(target, 'lg'),
    '--quarantine-dir', path.join(target, 'qz'),
    '--settings-file', path.join(target, 'settings.json'),
    '--home', home])

  // 新目录已有旧内容
  assert.ok((await fsp.readdir(path.join(target, 'bk'))).length > 0, 'backups moved to new dir')
  assert.ok((await fsp.readdir(path.join(target, 'lg'))).some((f) => f.endsWith('.jsonl')), 'logs moved to new dir')
  assert.ok((await fsp.readdir(path.join(target, 'qz'))).length > 0, 'quarantine moved to new dir')
  assert.ok(await fsp.stat(path.join(target, 'settings.json')), 'settings file moved to new dir')
  // 旧位置不再保留数据
  assert.equal((await fsp.readdir(oldBackup).catch(() => [])).length, 0, 'old backup dir emptied')
  assert.equal((await fsp.readdir(oldLogs).catch(() => [])).length, 0, 'old log dir emptied')
  assert.equal((await fsp.readdir(oldQuarantine).catch(() => [])).length, 0, 'old quarantine emptied')
  assert.equal(await fsp.stat(oldSettings).then(() => true).catch(() => false), false, 'old settings file removed')

  // 摘要包含三类迁移 + 设置文件搬迁
  const kinds = (res.migrated || []).map((m) => m.kind)
  assert.ok(kinds.includes('backup') && kinds.includes('log') && kinds.includes('quarantine'), 'migration summary reported')
  assert.ok(res.migrated.find((m) => m.kind === 'backup').moved > 0, 'backup migration counted')
  assert.ok(res.settingsMoved && res.settingsMoved.to.toLowerCase() === path.join(target, 'settings.json').toLowerCase())

  // 迁移后恢复仍能从新位置读到备份
  const restoreOut = await (async () => {
    const orig = console.log
    let out = ''
    console.log = (t) => { out += t + '\n' }
    try { await main(['restore-db', '--last', '--home', home]) } finally { console.log = orig }
    return out
  })()
  assert.match(restoreOut, /已从备份恢复 1 个会话/, 'restore works from migrated backup dir')
  delete process.env.ASC_LAUNCH_DIR
})

test('clean --selection for aux items: selection.options must carry includeAux', async () => {
  const home = await makeTmpDir('asc-aux-')
  await isolate(home)
  const logDir = path.join(home, '.zcode', 'cli', 'log')
  await fsp.mkdir(logDir, { recursive: true })
  await fsp.writeFile(path.join(logDir, 'session-abc.log'), 'x'.repeat(2048))

  // 找到 aux 条目的 id（只有 includeAux 时才会出现）
  const invOut = await (async () => {
    const orig = console.log
    let out = ''
    console.log = (t) => { out += t + '\n' }
    try { await main(['inventory', '--json', '--all', '--include-aux', '--home', home]) } finally { console.log = orig }
    return out
  })()
  const inv = JSON.parse(invOut)
  // aux 整合进所属 Agent 的组，放在 source.aux（不在 projects 里）
  const auxItem = inv.sources
    .flatMap((s) => [...(s.aux || []), ...s.projects.flatMap((p) => p.artifacts)])
    .find((a) => a.kind === 'aux')
  assert.ok(auxItem, 'aux artifact discovered')

  const selFile = path.join(home, 'aux-selection.json')
  await fsp.writeFile(selFile, JSON.stringify({ version: 1, options: { all: true, includeAux: true }, ids: [auxItem.id] }))

  const prevExit = process.exitCode
  await main(['clean', '--selection', selFile, '--apply', '--yes', '--home', home])
  process.exitCode = prevExit

  // 日志目录被移入隔离区
  const left = await fsp.readdir(logDir).catch(() => [])
  assert.equal(left.length, 0, 'aux log file quarantined, not rejected as missing')
  unisolate()
})

test('active sessions can be listed but never cleaned (force only reveals them)', async () => {
  const home = await makeTmpDir('asc-active-')
  await isolate(home)
  const dshDir = path.join(home, '.dsh', 'sessions', 'ws', 'hot')
  await fsp.mkdir(dshDir, { recursive: true })
  await fsp.writeFile(path.join(dshDir, 'session.v4.jsonl'), '{}')
  await fsp.writeFile(path.join(dshDir, 'session.lock'), 'lock')

  const invOut = await (async () => {
    const orig = console.log
    let out = ''
    console.log = (t) => { out += t + '\n' }
    try { await main(['inventory', '--json', '--all', '--force', '--home', home]) } finally { console.log = orig }
    return out
  })()
  const item = JSON.parse(invOut).sources
    .flatMap((s) => s.projects.flatMap((p) => p.artifacts))
    .find((a) => a.source === 'dsh')
  assert.ok(item, 'active session is listed when 显示活跃会话 is on')
  assert.equal(item.selectable, false, 'but it is not selectable')
  assert.equal(item.recentLock, true)

  // 即使伪造选择文件把它塞进去，引擎也必须拒绝
  const selFile = path.join(home, 'sel.json')
  await fsp.writeFile(selFile, JSON.stringify({ version: 1, options: { all: true, force: true }, ids: [item.id] }))
  const prevExit = process.exitCode
  process.exitCode = 0
  const origErr = console.error
  let err = ''
  console.error = (t) => { err += String(t) + '\n' }
  try {
    await main(['clean', '--selection', selFile, '--apply', '--yes', '--force', '--home', home])
  } finally {
    console.error = origErr
    process.exitCode = prevExit
  }
  assert.match(err, /活跃|不安全|不可选/, 'engine refuses active session')
  assert.ok(await fsp.stat(path.join(dshDir, 'session.v4.jsonl')), 'file untouched')
  unisolate()
})

test('trae: ModularData 加密库/快照/inbox 被扫描且不可选，整库删除需确认词', async () => {
  const home = await makeTmpDir('asc-trae-')
  await isolate(home)
  const appData = path.join(home, 'AppData', 'Roaming')
  const userRoot = path.join(appData, 'Trae CN', 'User')
  await fsp.mkdir(path.join(userRoot, 'globalStorage'), { recursive: true })
  await fsp.mkdir(path.join(userRoot, 'workspaceStorage', 'ws1'), { recursive: true })
  const agentDir = path.join(appData, 'Trae CN', 'ModularData', 'ai-agent')
  await fsp.mkdir(path.join(agentDir, 'snapshot', 'sess-1', 'v2', '.git'), { recursive: true })
  await fsp.mkdir(path.join(agentDir, 'inbox', 'sess-1', 'next'), { recursive: true })
  await fsp.writeFile(path.join(agentDir, 'inbox', 'sess-1', 'next', 'messages.jsonl'), '{"a":1}\n')
  // 加密库：非 SQLite 头 + 高熵内容
  const fakeEncrypted = Buffer.alloc(4096)
  for (let i = 0; i < fakeEncrypted.length; i += 1) fakeEncrypted[i] = (i * 37 + 11) % 256
  await fsp.writeFile(path.join(agentDir, 'database.db'), fakeEncrypted)
  await fsp.writeFile(path.join(agentDir, 'database.db-wal'), fakeEncrypted.subarray(0, 512))
  // .git 里放点内容，验证快照体积不被 SKIP_DIRS 吞掉
  await fsp.writeFile(path.join(agentDir, 'snapshot', 'sess-1', 'v2', '.git', 'HEAD'), 'ref: refs/heads/main\n')

  const prevEnv = { APPDATA: process.env.APPDATA }
  process.env.APPDATA = appData
  try {
    const invOut = await (async () => {
      const orig = console.log
      let out = ''
      console.log = (t) => { out += t + '\n' }
      try { await main(['inventory', '--json', '--all', '--home', home]) } finally { console.log = orig }
      return out
    })()
    const items = JSON.parse(invOut).sources
      .filter((s) => s.id.startsWith('trae'))
      .flatMap((s) => s.projects.flatMap((p) => p.artifacts))

    const enc = items.find((a) => a.encrypted)
    assert.ok(enc, 'encrypted db discovered')
    assert.equal(enc.selectable, false, 'encrypted db never selectable')
    assert.ok((enc.flags || []).includes('加密库·整库'), 'flagged as encrypted whole-db')

    const snap = items.find((a) => a.role === 'snapshot')
    assert.ok(snap, 'snapshot discovered')
    assert.ok(snap.sizeBytes > 0, 'snapshot size counts .git content')

    const inbox = items.find((a) => a.role === 'inbox')
    assert.ok(inbox, 'inbox discovered')

    // 无确认词 → 拒绝
    const origErr = console.error
    let err = ''
    console.error = (t) => { err += String(t) + '\n' }
    let exit = process.exitCode
    process.exitCode = 0
    try {
      await main(['purge-encrypted-db', '--apply', '--home', home])
    } finally {
      console.error = origErr
      process.exitCode = exit
    }
    assert.match(err, /必须加 --confirm/)
    assert.ok(await fsp.stat(path.join(agentDir, 'database.db')), 'db untouched without confirm')

    // 带确认词 → 删除且生成备份
    await main(['purge-encrypted-db', '--apply', '--confirm', 'DELETE-ENCRYPTED-DB', '--home', home])
    assert.equal(await fsp.stat(path.join(agentDir, 'database.db')).then(() => true).catch(() => false), false, 'db removed')
    const bk = await fsp.readdir(path.join(home, '__paths', 'bk'), { recursive: true }).catch(() => [])
    assert.ok(bk.some((f) => String(f).includes('database.db')), 'encrypted db backed up before delete')
  } finally {
    if (prevEnv.APPDATA === undefined) delete process.env.APPDATA
    else process.env.APPDATA = prevEnv.APPDATA
    unisolate()
  }
})

test('TRAE 宝：会话元数据可读（标题）、toolcall 输出可清理、正文标为加密库内', async () => {
  const home = await makeTmpDir('asc-bao-')
  await isolate(home)
  const appData = path.join(home, 'AppData', 'Roaming')
  const userRoot = path.join(appData, 'Trae CN', 'User')
  const globalStorage = path.join(userRoot, 'globalStorage')
  await fsp.mkdir(globalStorage, { recursive: true })

  // state.vscdb 里写 solo-lite-mode-state-map
  const vscdb = path.join(globalStorage, 'state.vscdb')
  const db = new DatabaseSync(vscdb)
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)')
  db.prepare('INSERT INTO ItemTable (key,value) VALUES (?,?)').run(
    'solo-lite-mode-state-map-63128265299296',
    JSON.stringify({
      work: { session: null },
      code: { session: { chat_session_id: 'baoSess01', title: '我的助理', updated_at: 1793751285000, session_type: 'assistant_chat', origin: 'lite' } },
      design: { session: null },
    }),
  )
  db.close()

  // toolcall 输出缓存
  const tcDir = path.join(home, '.trae-cn', 'work', '.trae', 'toolcall-output')
  await fsp.mkdir(tcDir, { recursive: true })
  await fsp.writeFile(path.join(tcDir, 'call_a.txt'), 'x'.repeat(1024))
  await fsp.writeFile(path.join(tcDir, 'call_b.txt'), 'y'.repeat(1024))

  const prevAppData = process.env.APPDATA
  process.env.APPDATA = appData
  try {
    const invOut = await (async () => {
      const orig = console.log
      let out = ''
      console.log = (t) => { out += t + '\n' }
      try { await main(['inventory', '--json', '--all', '--home', home]) } finally { console.log = orig }
      return out
    })()
    const inv = JSON.parse(invOut)
    const bao = inv.sources.find((s) => s.id === 'trae')
    assert.ok(bao, 'TRAE CN source present (trae-bao merged into trae)')
    const items = bao.projects.flatMap((p) => p.artifacts)

    // ③ 会话标题可读、只报告（solo-lite 在 source.bao 父项里，不在 projects）
    const sess = (bao.bao || []).find((a) => a.role === 'solo-lite-session')
    assert.ok(sess, 'solo-lite session listed')
    assert.equal(sess.title, '我的助理', 'title read from solo-lite-mode-state-map')
    assert.equal(sess.selectable, false, 'body lives in encrypted db → not selectable')
    assert.ok((sess.flags || []).includes('TRAE 宝'))

    // ① toolcall 输出可清理
    const tc = items.find((a) => a.role === 'toolcall-output')
    assert.ok(tc, 'toolcall output listed')
    assert.equal(tc.selectable, true, 'toolcall output is cleanable')
    assert.ok(tc.sizeBytes >= 2048, 'counts all cached files')

    // 真正清理 toolcall 输出
    const selFile = path.join(home, 'bao-sel.json')
    await fsp.writeFile(selFile, JSON.stringify({ version: 1, options: { all: true }, ids: [tc.id] }))
    const prevExit = process.exitCode
    process.exitCode = 0
    await main(['clean', '--selection', selFile, '--apply', '--yes', '--home', home])
    process.exitCode = prevExit
    assert.equal((await fsp.readdir(tcDir).catch(() => [])).length, 0, 'toolcall cache cleaned')
    // 会话元数据（加密库侧）不受影响
    assert.ok(await fsp.stat(vscdb), 'state.vscdb untouched')
  } finally {
    if (prevAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = prevAppData
    unisolate()
  }
})

test('TRAE 宝：兼容新旧两套会话字段名（chat_session_id/title 与 sessionId/name）', async () => {
  const home = await makeTmpDir('asc-bao2-')
  await isolate(home)
  const appData = path.join(home, 'AppData', 'Roaming')
  const globalStorage = path.join(appData, 'Trae CN', 'User', 'globalStorage')
  await fsp.mkdir(globalStorage, { recursive: true })
  const vscdb = path.join(globalStorage, 'state.vscdb')
  const db = new DatabaseSync(vscdb)
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)')
  // 新版 Trae 用 sessionId/name/updateAt
  db.prepare('INSERT INTO ItemTable (key,value) VALUES (?,?)').run(
    'solo-lite-mode-state-map-63128265299296',
    JSON.stringify({
      work: { session: { sessionId: 'newStyle01', name: '我的助理', updateAt: 1794237818697, sessionType: 'assistant_chat' } },
      code: { session: { chat_session_id: 'oldStyle01', title: '旧版会话', updated_at: 1793751285000 } },
      design: { session: null },
    }),
  )
  db.close()

  const prevAppData = process.env.APPDATA
  process.env.APPDATA = appData
  try {
    const invOut = await (async () => {
      const orig = console.log
      let out = ''
      console.log = (t) => { out += t + '\n' }
      try { await main(['inventory', '--json', '--all', '--home', home]) } finally { console.log = orig }
      return out
    })()
    const bao = JSON.parse(invOut).sources.find((s) => s.id === 'trae')
    assert.ok(bao, 'TRAE CN source present (trae-bao merged into trae)')
    // solo-lite 会话在 source.bao 父项里
    const titles = (bao.bao || []).map((a) => a.title).sort()
    assert.deepEqual(titles, ['我的助理', '旧版会话'], 'both schema generations parsed')
  } finally {
    if (prevAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = prevAppData
    unisolate()
  }
})
