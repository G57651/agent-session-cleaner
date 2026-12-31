#!/usr/bin/env node
// 模块 API 冒烟：把 src/*.mjs 的每个导出函数都在一次性 HOME 里真实调用一遍。
//
//   node scripts/api-check.mjs
//
// 端到端与边界探针只走引擎命令（CLI）；从没被任何测试执行过的代码路径是
// "自诞生起就抛错、又被降级警告吞掉"这类 bug 的藏身之处——WorkBuddy 索引同步
// 第一行的 Set.filter 就是这样漏掉的。本文件按模块逐个导出调用，并在结尾核对
// 覆盖：新加的导出若没在这里出现，测试直接失败。
// （engine.mjs 的 runEngine/main 由 e2e / probe-edge 经 CLI 覆盖，不在本文件范围。）

import { promises as fsp } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import * as util from '../src/util.mjs'
import * as safety from '../src/safety.mjs'
import * as prefs from '../src/prefs.mjs'
import * as journal from '../src/journal.mjs'
import * as scanCache from '../src/scan-cache.mjs'
import * as collect from '../src/collect.mjs'
import * as registry from '../src/registry.mjs'
import * as scan from '../src/scan.mjs'
import * as inventory from '../src/inventory.mjs'
import * as dbstore from '../src/dbstore.mjs'
import * as quarantine from '../src/quarantine.mjs'
import * as migrate from '../src/migrate.mjs'

const MODULES = { util, safety, prefs, journal, scanCache, collect, registry, scan, inventory, dbstore, quarantine, migrate }

// ── Tiny assertion harness ──────────────────────────────────────────────────
let passed = 0
const failures = []
function check(name, condition, detail = '') {
  if (condition) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failures.push(name)
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const exists = async (p) => Boolean(await fsp.stat(p).catch(() => null))
const createdDirs = []
const mk = async (tag) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `asc-api-${tag}-`))
  createdDirs.push(dir)
  return dir
}
const count = (file, sql, ...params) => {
  const d = new DatabaseSync(file)
  try { return Number(Object.values(d.prepare(sql).get(...params))[0]) } finally { d.close() }
}
const rowsOf = (file, sql) => {
  const d = new DatabaseSync(file)
  try { return d.prepare(sql).all() } finally { d.close() }
}
async function newDb(file, ddl, inserts) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const d = new DatabaseSync(file)
  d.exec(ddl)
  for (const [sql, params] of inserts) d.prepare(sql).run(...params)
  d.close()
}
// 手工拼一个 zstd 帧（单段 + 原始块，不压缩）：测试夹具不依赖压缩器。
const zstdRawFrame = (content) => {
  const header = Buffer.alloc(5)
  header.writeUInt32LE(0xFD2FB528, 0)
  header.writeUInt8(0xA0, 4)
  const size = Buffer.alloc(4)
  size.writeUInt32LE(content.length, 0)
  const block = Buffer.alloc(3)
  block.writeUIntLE(content.length * 8 + 1, 0, 3)
  return Buffer.concat([header, size, block, content])
}

// 所有调用都显式传 home；这里把进程默认 HOME 也指到一次性目录兜底——任何漏传
// 的调用只会落进这个空目录，结尾再断言它确实没被写过（绝不碰真实数据）。
const guardHome = await mk('guard')
const realHome = process.env.HOME
process.env.HOME = guardHome

try {
  // ── util ───────────────────────────────────────────────────────────────────
  console.log('\n[util]')
  check('SKIP_DIRS', util.SKIP_DIRS instanceof Set && util.SKIP_DIRS.has('node_modules'))
  check('formatBytes', util.formatBytes(0) === '0 B' && util.formatBytes(1536) === '1.5 KB'
    && util.formatBytes(10 * 1024 * 1024) === '10 MB', util.formatBytes(1536))
  check('stableId 稳定且定长', util.stableId('a', 'b') === util.stableId('a', 'b')
    && util.stableId('a', 'b').length === 12 && util.stableId('a', 'b') !== util.stableId('a', 'c'))
  // 批次 id / 备份目录名都由 timestamp() 生成：重号意味着后一次的清单或快照
  // 覆盖前一次。4 位随机后缀在同一秒内成百上千次调用时会撞（生日悖论）。
  const stamps = new Set(Array.from({ length: 2000 }, () => util.timestamp()))
  check('timestamp 2000 次无碰撞', stamps.size === 2000, String(stamps.size))
  check('timestamp 形如 <ISO 时间戳>-<后缀>', /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-z]+$/.test(util.timestamp()))
  check('isInside', util.isInside('/a/b', '/a/b/c') && !util.isInside('/a/b', '/a/b') && !util.isInside('/a/b', '/a/bc'))
  // 孤立代理项：JSON.stringify 会写成 "\ud800"，Foundation 拒绝解析整份文档。
  // wellFormed 把未配对的代理项换成 U+FFFD，成对的（emoji）必须原样保留。
  check('wellFormed 替换孤立代理项、保留成对代理项',
    util.wellFormed('a\ud800b') === 'a\uFFFDb'
      && util.wellFormed('a\udc00b') === 'a\uFFFDb'
      && util.wellFormed('a\ud83d\ude00b') === 'a\ud83d\ude00b'
      && util.wellFormed('重构 🚀') === '重构 🚀'
      && util.wellFormed(null) === '')
  {
    const deep = util.wellFormedDeep({ 'k\ud800': ['x\udc00', 1, true, null], nested: { s: 'ok\ud800' } })
    check('wellFormedDeep 递归清洗字符串与键、保留其它类型',
      deep['k\uFFFD']?.[0] === 'x\uFFFD' && deep['k\uFFFD']?.[1] === 1
        && deep['k\uFFFD']?.[2] === true && deep['k\uFFFD']?.[3] === null
        && deep.nested.s === 'ok\uFFFD')
    check('wellFormedDeep 的输出可被 JSON 解析且不含孤立代理项转义',
      !/\\ud[89ab][0-9a-f]{2}/i.test(JSON.stringify(deep)))
  }
  check('pathApi', util.pathApi('win32') === path.win32 && util.pathApi('darwin') === path.posix)
  check('normalizeForCompare / isAbsoluteLike', util.normalizeForCompare('/a/b/../c', 'darwin') === '/a/c'
    && util.isAbsoluteLike('/x', 'darwin') && !util.isAbsoluteLike('x', 'darwin'))
  {
    const home = await mk('util')
    const target = path.join(home, 'd', 'f.json')
    await util.writeFileAtomic(target, '{"a":1}')
    const first = JSON.parse(await fsp.readFile(target, 'utf8'))
    await util.writeFileAtomic(target, '{"a":2}')
    check('writeFileAtomic 覆盖为完整新内容', first.a === 1 && JSON.parse(await fsp.readFile(target, 'utf8')).a === 2)
    check('writeFileAtomic 失败不留临时文件', await (async () => {
      const blocker = path.join(home, 'blocker')
      await fsp.writeFile(blocker, 'x')
      let threw = false
      try { await util.writeFileAtomic(path.join(blocker, 'sub', 'f.json'), 'x') } catch { threw = true }
      return threw && (await fsp.readdir(home)).filter((n) => n.includes('.tmp-')).length === 0
    })())
    check('lstatOrNull / readdirOrNull 对不存在路径返回 null',
      (await util.lstatOrNull(path.join(home, 'nope'))) === null && (await util.readdirOrNull(path.join(home, 'nope'))) === null)
  }

  // ── safety / prefs / journal / scan-cache ──────────────────────────────────
  console.log('\n[safety / prefs / journal / scan-cache]')
  {
    const home = await mk('misc')
    const root = path.join(home, '.claude', 'projects')
    const file = path.join(root, 'p', 'a.jsonl')
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, 'x')
    const good = { kind: 'session', role: 'main', root, primary: file, paths: [file] }
    check('validateArtifact 合法工件', (await safety.validateArtifact(good, { platform: 'darwin' })) === true)
    const bad = async (label, artifact, keyword) => {
      let message = ''
      try { await safety.validateArtifact(artifact, { platform: 'darwin' }) } catch (e) { message = String(e.message) }
      check(`validateArtifact 拒绝：${label}`, message.includes(keyword), message)
    }
    await bad('根外路径', { ...good, paths: [path.join(home, 'outside.jsonl')] }, '安全根之外')
    await bad('不存在的路径', { ...good, paths: [path.join(root, 'p', 'nope.jsonl')] }, '路径不存在')
    await bad('安全根本身', { ...good, paths: [root] }, '安全根本身')
    await bad('没有可操作路径', { ...good, paths: [] }, '可操作路径')
    await bad('缺少安全根', { ...good, root: null }, '缺少安全根')
    const link = path.join(root, 'p', 'link.jsonl')
    await fsp.symlink(file, link)
    await bad('符号链接', { ...good, paths: [link] }, '符号链接')
    const rootLink = path.join(home, 'root-link')
    await fsp.symlink(root, rootLink)
    await bad('安全根为符号链接', {
      ...good,
      root: rootLink,
      paths: [path.join(rootLink, 'p', 'a.jsonl')],
    }, '安全根不能是符号链接')
    check('quarantineRoot', safety.quarantineRoot('/h', 'darwin') === '/h/.agent-session-cleaner')

    check('PREFS_DEFAULTS 冻结', Object.isFrozen(prefs.PREFS_DEFAULTS))
    const loaded = await prefs.loadPrefs(home)
    check('loadPrefs 默认值', loaded.backup === true && loaded.backupKeep === 20 && loaded.agentView === 'tabs'
      && loaded.activityLog === true && loaded.purgeDays === 30 && Array.isArray(loaded.dirMoves))
    await fsp.mkdir(path.dirname(prefs.prefsFile(home)), { recursive: true })
    await fsp.writeFile(prefs.prefsFile(home), '\uFEFF' + JSON.stringify({
      agentView: 'rail', backupKeep: 3, backup: false, purgeDays: 7, protectedIds: ['a', 'a', 1, 'b'],
      logDir: '  ', backupDir: '/tmp/x', dirMoves: [{ kind: 'backupDir', from: '/old', to: '/new' }, { kind: 'bogus', from: 1, to: 2 }],
    }))
    const custom = await prefs.loadPrefs(home)
    check('loadPrefs 解析（BOM / 去重 / 非法值回落）', custom.agentView === 'rail' && custom.backupKeep === 3
      && custom.backup === false && custom.purgeDays === 7 && custom.protectedIds.join() === 'a,b'
      && custom.logDir === null && custom.backupDir === '/tmp/x' && custom.dirMoves.length === 1, JSON.stringify(custom))
    check('relocatedPath 按迁移记录换算（前缀相同的其他目录不受影响）',
      prefs.relocatedPath(custom, '/old/2026/x/db.sqlite') === '/new/2026/x/db.sqlite'
      && prefs.relocatedPath(custom, '/other/x') === '/other/x' && prefs.relocatedPath(custom, '/oldcat/x') === '/oldcat/x')
    check('relocatedPath 无记录时原样', prefs.relocatedPath({}, '/any/x') === '/any/x' && prefs.relocatedPath(null, '/any/x') === '/any/x')
    await fsp.writeFile(prefs.prefsFile(home), '{ broken json')
    check('loadPrefs 损坏文件回落默认', (await prefs.loadPrefs(home)).backupKeep === 20)
    const saved = await prefs.savePrefs(home, { agentView: 'rail' })
    check('savePrefs 合并写回', saved.agentView === 'rail' && saved.backup === true
      && JSON.parse(await fsp.readFile(prefs.prefsFile(home), 'utf8')).agentView === 'rail')
    check('resolveDir', prefs.resolveDir(home, '/abs/override', 'x') === '/abs/override'
      && prefs.resolveDir(home, null, 'x') === path.join(home, '.agent-session-cleaner', 'x')
      && prefs.resolveDir(home, 'relative', 'x') === path.join(home, '.agent-session-cleaner', 'x'))
    check('三个数据目录的解析', prefs.quarantineDirPath(home, { quarantineDir: '/q' }) === '/q'
      && prefs.backupDirPath(home, {}) === path.join(home, '.agent-session-cleaner', 'db-backups')
      && prefs.journalDirPath(home, { logDir: '/l' }) === '/l')

    check('JOURNAL_ACTIONS / journalDir', journal.JOURNAL_ACTIONS.join() === 'clean,restore,restore-db,purge'
      && journal.journalDir(home, { logDir: '/l' }) === '/l')
    check('lineId 稳定', journal.lineId('abc') === journal.lineId('abc') && journal.lineId('abc') !== journal.lineId('abd'))
    const w1 = await journal.appendEntry(home, { action: 'clean', quarantined: 1 })
    check('appendEntry 写入', w1.written === true, JSON.stringify(w1))
    const w2 = await journal.appendEntry(home, { action: 'purge', removed: 2, bytes: 10 })
    check('appendEntry 第二条', w2.written)
    const listed = await journal.listEntries(home, { limit: 10 })
    check('listEntries 新→旧、带 file/id', listed.entries.length === 2 && listed.entries[0].action === 'purge'
      && listed.entries[1].id && listed.entries[1].file)
    check('listEntries 过滤动作', (await journal.listEntries(home, { action: 'clean' })).entries.length === 1)
    check('listEntries limit', (await journal.listEntries(home, { limit: 1 })).entries.length === 1)
    check('listEntries limit 0 不限', (await journal.listEntries(home, { limit: 0 })).entries.length === 2)
    check('formatEntry 四种动作', ['clean', 'restore', 'restore-db', 'purge'].every((action) => typeof journal.formatEntry({
      action, time: '2026-12-01T00:00:00Z', items: [{ source: 's', kind: 'session', title: 't', path: '/p', sizeBytes: 1 }],
      backups: ['/b'], batch: 'x', dbRestored: 1, failed: 1, restored: 1, skipped: 0, backup: '/b', liveDb: '/l', removed: 1, bytes: 5, batches: ['x'],
    }) === 'string'))
    // 日志里混进"是合法 JSON 但不是日志记录"的行（手改写坏、别的程序写进来的）：
    // GUI 按固定形状解码整个列表，这种行会让整个日志窗口解码失败。
    await fsp.appendFile(w1.file, 'null\n[1,2]\n"str"\n{}\n{"action":"clean"}\n{oops\n')
    check('listEntries 跳过不像记录的行而不崩溃', (await journal.listEntries(home, { limit: 0 })).entries.length === 2)
    const off = await prefs.savePrefs(home, { activityLog: false })
    check('appendEntry 关闭日志后不写', off.activityLog === false && (await journal.appendEntry(home, { action: 'purge' })).written === false)
    const jam = await mk('jam')
    await fsp.mkdir(path.join(jam, '.agent-session-cleaner'), { recursive: true })
    await fsp.writeFile(path.join(jam, '.agent-session-cleaner', 'settings.json'), JSON.stringify({ logDir: path.join(jam, 'is-a-file') }))
    await fsp.writeFile(path.join(jam, 'is-a-file'), 'x')
    const jammed = await journal.appendEntry(jam, { action: 'purge' })
    check('appendEntry 目录不可写时返回原因而不抛出', jammed.written === false && typeof jammed.reason === 'string', JSON.stringify(jammed))
    check('listEntries 目录不存在 → 空', (await journal.listEntries(await mk('nolog'))).entries.length === 0)

    check('loadScanCache 无文件 → 空', Object.keys((await scanCache.loadScanCache(home)).entries).length === 0)
    const cache = await scanCache.loadScanCache(home)
    cache.entries.a = { title: 't', at: '2026-01-01T00:00:00Z' }
    cache.dirty = true
    await scanCache.saveScanCache(home, cache)
    const again = await scanCache.loadScanCache(home)
    check('saveScanCache / loadScanCache 往返', again.entries.a.title === 't' && cache.dirty === false)
    const big = { entries: {}, dirty: true }
    for (let i = 0; i < 8100; i++) big.entries['k' + i] = { title: 't', at: new Date(Date.now() - i * 1000).toISOString() }
    await scanCache.saveScanCache(home, big)
    const capped = await scanCache.loadScanCache(home)
    check('saveScanCache 条目数上限', Object.keys(capped.entries).length === 8000 && capped.entries.k0 && !capped.entries.k8050,
      String(Object.keys(capped.entries).length))
    await scanCache.saveScanCache(home, { entries: {}, dirty: false })
    await fsp.writeFile(path.join(home, '.agent-session-cleaner', 'scan-cache.json'), 'not json')
    check('loadScanCache 损坏 → 空', Object.keys((await scanCache.loadScanCache(home)).entries).length === 0)
    // 提取规则变更后旧版本的条目不能被复用：命中判定只看文件 mtime/size，不升
    // 版本的话新规则对存量会话永远不生效。
    await fsp.writeFile(path.join(home, '.agent-session-cleaner', 'scan-cache.json'), JSON.stringify({
      version: 1, entries: { stale: { title: '旧规则的标题', mtimeMs: 1, sizeBytes: 1, index: '' } },
    }))
    check('loadScanCache 旧版本 → 空（不复用旧规则算出的元数据）',
      Object.keys((await scanCache.loadScanCache(home)).entries).length === 0)
  }

  // ── collect ────────────────────────────────────────────────────────────────
  console.log('\n[collect]')
  check('sessionStemOf', collect.sessionStemOf('/a/b.jsonl') === 'b' && collect.sessionStemOf('/a/b.jsonl.zst') === 'b'
    && collect.sessionStemOf('/a/b.json') === 'b' && collect.sessionStemOf('/a/b.v4.jsonl.zstd') === 'b.v4')
  {
    const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const pageId = '11111111-2222-3333-4444-555555555555'
    check('codexIdFromName', collect.codexIdFromName(`/a/rollout-2026-01-01T00-00-00-${uuid}.jsonl.zst`) === uuid
      && collect.codexIdFromName('/a/rollout-x.jsonl') === null && collect.codexIdFromName(`/a/${uuid.toUpperCase()}.jsonl`) === uuid)
    // 分页 rollout：后续页是 rollout-<时间>-<threadId>_<pageId>——thread id 是文件名里
    // 的第一个 UUID，取末尾那个拿到的是 pageId。
    check('codexIdFromName 分页文件取首个 UUID（thread id），不是末尾的 pageId',
      collect.codexIdFromName(`/a/rollout-2026-01-02T00-00-00-${uuid}_${pageId}.jsonl`) === uuid)
    const home = await mk('collect')
    const f = path.join(home, 'a.jsonl')
    await fsp.writeFile(f, '\uFEFF' + JSON.stringify({ a: 1 }) + '\n' + JSON.stringify({ a: 2 }) + '\n')
    check('readHeadText 剥 BOM', (await collect.readHeadText(f)).startsWith('{"a":1}'))
    check('readHeadJsonl / readTailJsonl', (await collect.readHeadJsonl(f)).length === 2 && (await collect.readTailJsonl(f)).length === 2)
    check('readHead* 对不存在 / 目录 / 空文件返回空', (await collect.readHeadText(path.join(home, 'nope'))) === null
      && (await collect.readHeadJsonl(path.join(home, 'nope'))).length === 0 && (await collect.readHeadText(home)) === null)
    const empty = path.join(home, 'empty.jsonl')
    await fsp.writeFile(empty, '')
    check('readTailJsonl 空文件', (await collect.readTailJsonl(empty)).length === 0)
    const big = path.join(home, 'big.jsonl')
    await fsp.writeFile(big, JSON.stringify({ head: 1 }) + '\n' + 'x'.repeat(200000) + '\n' + JSON.stringify({ tail: 1 }) + '\n')
    check('readTailJsonl 丢掉被截断的首行', (await collect.readTailJsonl(big)).some((r) => r.tail === 1))
    const jf = path.join(home, 'm.json')
    await fsp.writeFile(jf, '\uFEFF{"ok":true}')
    check('readJsonFull / readJsonHead', (await collect.readJsonFull(jf)).ok === true && (await collect.readJsonHead(jf)).ok === true)
    const huge = path.join(home, 'huge.json')
    await fsp.writeFile(huge, JSON.stringify({ ok: true, pad: 'x'.repeat(2000) }))
    check('readJsonHead 截断 → null；readJsonFull 完整；readJsonFull 超限 → null',
      (await collect.readJsonHead(huge, 100)) === null && (await collect.readJsonFull(huge)).ok === true
      && (await collect.readJsonFull(huge, 100)) === null)
    // zstd：多帧拼接、单帧多块、大归档的头尾窗
    const zst = await mk('zst')
    const rawFrame = zstdRawFrame
    const row = (i) => JSON.stringify({ type: 'row', i, pad: 'x'.repeat(200) }) + '\n'
    const text = row(1) + row(2) + JSON.stringify({ type: 'session/title', data: { title: 'ZSTD 标题' } }) + '\n'
    const zf = path.join(zst, 's.jsonl.zst')
    await fsp.writeFile(zf, Buffer.concat([rawFrame(Buffer.from(row(1000))), rawFrame(Buffer.from(text))]))
    const zRecords = await collect.readZstdJsonlHeadTail(zf)
    check('readZstdJsonlHeadTail（多帧）：两帧行都可读、尾部标题可读',
      zRecords.some((r) => r?.i === 1000) && zRecords.some((r) => r?.data?.title === 'ZSTD 标题'),
      JSON.stringify(zRecords.map((r) => r?.i ?? r?.type)))
    const content = Buffer.from(row(1) + row(2) + row(3))
    const half = Math.floor(content.length / 2)
    const header = Buffer.alloc(5)
    header.writeUInt32LE(0xFD2FB528, 0)
    header.writeUInt8(0xA0, 4)
    const sizeField = Buffer.alloc(4)
    sizeField.writeUInt32LE(content.length, 0)
    const bh1 = Buffer.alloc(3)
    bh1.writeUIntLE(half * 8, 0, 3)
    const bh2 = Buffer.alloc(3)
    bh2.writeUIntLE((content.length - half) * 8 + 1, 0, 3)
    const zf2 = path.join(zst, 'blocks.zst')
    await fsp.writeFile(zf2, Buffer.concat([header, sizeField, bh1, content.subarray(0, half), bh2, content.subarray(half)]))
    check('readZstdJsonlHeadTail（单帧多块）', (await collect.readZstdJsonlHeadTail(zf2)).length === 3)
    check('readZstdJsonlHeadTail 损坏 / 不存在 → 空', (await collect.readZstdJsonlHeadTail(jf)).length === 0
      && (await collect.readZstdJsonlHeadTail(path.join(home, 'nope.zst'))).length === 0)
    // 大体积：头窗 + 1.5 倍尾窗，跨越"尾窗环形缓冲回绕"的边界
    const lines = []
    let size = 0
    for (let i = 0; size < 256 * 1024 + 96 * 1024 - 300; i++) {
      const l = row(i)
      lines.push(l)
      size += l.length
    }
    const last = JSON.stringify({ type: 'session/title', data: { title: '大归档尾部标题' } }) + '\n'
    await fsp.writeFile(path.join(zst, 'big.jsonl.zst'), rawFrame(Buffer.from(lines.join('') + last)))
    const bigRecords = await collect.readZstdJsonlHeadTail(path.join(zst, 'big.jsonl.zst'))
    check('readZstdJsonlHeadTail 大归档：头与尾都在',
      bigRecords.some((r) => r?.i === 0) && bigRecords.some((r) => r?.data?.title === '大归档尾部标题'), `${bigRecords.length} 条`)
    // 这个归档的解压体积（~360KB）落在 head+tail（320KB）与 head+2*tail（384KB）之间：
    // 尾部窗口起点算成负数时 subarray 从末尾倒数，只取走环的后半截——整窗约 290 行的
    // 连续行里只会有最后 ~145 行。断言尾窗整段连续。
    {
      const ids = new Set(bigRecords.filter((r) => typeof r?.i === 'number').map((r) => r.i))
      const maxId = Math.max(...ids)
      const needTail = Math.floor((64 * 1024) / row(1234).length) - 3
      let contiguous = true
      for (let k = maxId - needTail + 1; k <= maxId; k++) {
        if (!ids.has(k)) { contiguous = false; break }
      }
      check('readZstdJsonlHeadTail 大归档：尾部窗口整窗连续（解压体积在 head+tail 与 head+2*tail 之间时起点不为负）',
        contiguous && maxId > 1000, `maxId=${maxId} needTail=${needTail} contiguous=${contiguous}`)
    }
    // readZstdJsonlHead：只解压头部——攒够窗口就停，尾部自然不在结果里。
    const headRecords = await collect.readZstdJsonlHead(path.join(zst, 'big.jsonl.zst'))
    check('readZstdJsonlHead 大归档：从第 0 行起连续、只有头窗、不含尾部标题',
      headRecords.length > 100 && headRecords.length < lines.length
      && headRecords.every((r, i) => r?.i === i) && !headRecords.some((r) => r?.data?.title), `${headRecords.length} 条`)
    check('readZstdJsonlHead 窗口可调：窗口外的行与被截断的半行都不出现',
      (await collect.readZstdJsonlHead(zf, 300)).length === 1 && (await collect.readZstdJsonlHead(zf, 300))[0]?.i === 1000
      && (await collect.readZstdJsonlHead(zf)).length === 4)
    const cut = path.join(zst, 'cut.jsonl.zst')
    await fsp.writeFile(cut, zstdRawFrame(Buffer.from(text)).subarray(0, 20))
    const damaged = path.join(zst, 'damaged.jsonl.zst')
    await fsp.writeFile(damaged, Buffer.concat([
      zstdRawFrame(Buffer.from(row(7))), Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
    ]))
    check('readZstdJsonlHead 损坏点之前已解出的行保留；截断 / 损坏 / 不存在 / 空文件不抛出',
      (await collect.readZstdJsonlHead(damaged)).map((r) => r?.i).join() === '7'
      && (await collect.readZstdJsonlHead(cut)).length === 0 && (await collect.readZstdJsonlHead(jf)).length === 0
      && (await collect.readZstdJsonlHead(path.join(home, 'nope.zst'))).length === 0
      && (await collect.readZstdJsonlHead(empty)).length === 0)

    const root = path.join(home, 'src')
    await fsp.mkdir(path.join(root, 'node_modules'), { recursive: true })
    await fsp.writeFile(path.join(root, 'node_modules', 's.jsonl'), '{}')
    await fsp.writeFile(path.join(root, 's1.jsonl'), '{}')
    await fsp.writeFile(path.join(root, 's1.meta.json'), '{}')
    await fsp.writeFile(path.join(root, 'skipme.jsonl'), '{}')
    await fsp.writeFile(path.join(root, 'other.txt'), '')
    await fsp.symlink(path.join(root, 's1.jsonl'), path.join(root, 'link.jsonl'))
    const files = await collect.collectFiles(root, {
      match: (_full, name) => name.endsWith('.jsonl'),
      bundle: async (full) => [full.replace(/\.jsonl$/, '.meta.json'), `${full}.missing.json`],
      validate: async (full) => !full.includes('skipme'),
      roleOf: (_full, name) => (name.startsWith('s1') ? 'subagent' : 'main'),
      archived: true,
      indexed: true,
    })
    check('collectFiles：跳过 node_modules 与符号链接、带伴生、sessionId 剥后缀、validate 自拒',
      files.length === 1 && files[0].paths.length === 2 && files[0].sessionId === 's1' && files[0].role === 'subagent'
      && files[0].archived === true && files[0].indexed === true && files[0].root === root, JSON.stringify(files))
    const deep = path.join(root, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o')
    await fsp.mkdir(deep, { recursive: true })
    await fsp.writeFile(path.join(deep, 'deep.jsonl'), '{}')
    check('collectFiles 限深', (await collect.collectFiles(root, { match: (_full, name) => name === 'deep.jsonl' })).length === 0)
    const droot = path.join(home, 'dirs')
    const inner = path.join(droot, 'outer', 'inner')
    await fsp.mkdir(path.join(inner, 'nested'), { recursive: true })
    await fsp.writeFile(path.join(inner, 'mark.json'), '{}')
    await fsp.writeFile(path.join(inner, 'extra.txt'), '')
    await fsp.writeFile(path.join(droot, 'outer', 'sibling.txt'), '')
    const dirs = await collect.collectDirs(droot, {
      marker: (_dir, names) => names.has('mark.json'),
      bundle: async (dir) => [
        path.join(dir, 'nested'), path.join(inner, 'extra.txt'), path.join(droot, 'outer', 'sibling.txt'), path.join(dir, 'missing.txt'),
      ],
      kind: 'session',
      archived: true,
      indexed: true,
    })
    check('collectDirs：命中即停、只收目录外的伴生、目录内的不算',
      dirs.length === 1 && dirs[0].isDir && dirs[0].primary === inner && dirs[0].paths.length === 2 && dirs[0].sessionId === 'inner',
      JSON.stringify(dirs))
    check('collectDirs 不存在的根 → 空', (await collect.collectDirs(path.join(home, 'nodirs'), { marker: () => true })).length === 0)
    const db = path.join(home, 'x.db')
    for (const suffix of ['', '-wal', '-shm', '-journal']) await fsp.writeFile(db + suffix, 'x')
    const dbArtifacts = await collect.collectDb(db, { sessionId: 'sid' })
    check('collectDb 带 -wal/-shm', dbArtifacts.length === 1 && dbArtifacts[0].paths.length === 3
      && dbArtifacts[0].sessionId === 'sid' && dbArtifacts[0].root === home, JSON.stringify(dbArtifacts))
    check('collectDb 不存在 → 空', (await collect.collectDb(path.join(home, 'nope.db'))).length === 0)
    const level = path.join(home, 'leveldb')
    await fsp.mkdir(level)
    check('collectDirDb / collectAuxPath', (await collect.collectDirDb(level, {}))[0].isDir === true
      && (await collect.collectDirDb(path.join(home, 'nodir'), {})).length === 0
      && (await collect.collectAuxPath(level, { label: 'L' }))[0].sessionId === 'L'
      && (await collect.collectAuxPath(path.join(home, 'nodir'), {})).length === 0)
  }

  // ── registry / scan / inventory ────────────────────────────────────────────
  console.log('\n[registry / scan / inventory]')
  {
    const home = await mk('scan')
    const claude = path.join(home, '.claude', 'projects', '-tmp-p', 'abc.jsonl')
    await fsp.mkdir(path.dirname(claude), { recursive: true })
    await fsp.writeFile(claude, JSON.stringify({ type: 'user', sessionId: 'abc', cwd: '/tmp/p', message: { role: 'user', content: '你好' } }) + '\n')
    const past = new Date(Date.now() - 3 * 3_600_000)
    await fsp.utimes(claude, past, past)
    await fsp.writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { '/tmp/p': {} } }))
    await fsp.mkdir(path.join(home, '.dsh', 'profiles', 'main', 'storages'), { recursive: true })
    await fsp.writeFile(path.join(home, '.dsh', 'profiles', 'main', 'storages', 'workspace.json'),
      JSON.stringify({ recent: ['/tmp/ws-a', 'file:///tmp/ignored', 42] }))
    await fsp.writeFile(path.join(home, '.dsh', 'profiles', 'not-a-dir'), 'x')
    await fsp.mkdir(path.join(home, '.dsh', 'profiles', 'broken', 'storages'), { recursive: true })
    await fsp.writeFile(path.join(home, '.dsh', 'profiles', 'broken', 'storages', 'workspace.json'), '{oops')
    check('readWorkspacePaths', (await registry.readWorkspacePaths(home, {}, 'darwin')).join() === '/tmp/ws-a')
    await fsp.mkdir(path.join(home, '.dsh', 'storages'), { recursive: true })
    await fsp.writeFile(path.join(home, '.dsh', 'storages', 'workspace.json'),
      JSON.stringify({ tables: { workspaces: { w1: { path: '/tmp/ws-v4' } } } }))
    check('readWorkspacePaths：DSH 0.4 的 $DSH_HOME/storages/workspace.json（上游 0.27.0）',
      (await registry.readWorkspacePaths(home, {}, 'darwin')).sort().join() === '/tmp/ws-a,/tmp/ws-v4')
    {
      const hV4 = await mk('dsh-v4')
      await fsp.mkdir(path.join(hV4, '.dsh', 'storages'), { recursive: true })
      await fsp.writeFile(path.join(hV4, '.dsh', 'storages', 'workspace.json'),
        JSON.stringify({ tables: { workspaces: { w1: { path: '/tmp/v4-proj' } } } }))
      await fsp.mkdir(path.join(hV4, '.claude', 'projects', '-tmp-v4-proj'), { recursive: true })
      const v4Session = path.join(hV4, '.claude', 'projects', '-tmp-v4-proj', 's1.jsonl')
      await fsp.writeFile(v4Session, JSON.stringify({ type: 'user', sessionId: 's1', message: { role: 'user', content: 'dsh v4' } }) + '\n')
      const v4Scan = await scan.scan({ home: hV4, platform: 'darwin', env: {}, all: true, force: true })
      const v4Inv = await inventory.buildInventory(v4Scan)
      check('buildInventory：DSH 0.4 workspace.json 参与 Claude slug 真实路径还原',
        v4Inv.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts)).find((a) => a.primary === v4Session)?.cwd === '/tmp/v4-proj')
    }
    check('readWorkspacePaths 无 profiles → 空', (await registry.readWorkspacePaths(await mk('nop'), {}, 'darwin')).length === 0)
    const sources = registry.createSources({ home, platform: 'darwin', env: {} })
    check('createSources：每个来源都有 id/label/roots/collect', sources.length >= 30
      && sources.every((s) => s.id && s.label && Array.isArray(s.roots) && typeof s.collect === 'function'))
    check('createSources 的来源 id 不重复', new Set(sources.map((s) => s.id)).size === sources.length)
    const win = registry.createSources({
      home: 'C:\\Users\\u', platform: 'win32', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    })
    check('createSources win32 路径', win.every((s) => s.roots.every((p) => !p.includes('/Users/')))
      && win.find((s) => s.id === 'trae').roots.some((p) => p.includes('TRAE SOLO')))
    const linux = registry.createSources({ home, platform: 'linux', env: { XDG_DATA_HOME: '/xdg', TELEAGENT_HOME: '/te', CODEX_HOME: 'relative' } })
    check('createSources linux + 环境变量覆盖（相对路径的环境变量一律回退）',
      linux.find((s) => s.id === 'codex').roots[0] === path.posix.join(home, '.codex', 'sessions')
      && linux.find((s) => s.id === 'teleagent').roots[0] === '/te/users' && linux.find((s) => s.id === 'zed').roots[0] === '/xdg/zed/threads')
    const aux = registry.createAuxArtifacts({ home, platform: 'darwin', env: {} })
    check('createAuxArtifacts', aux.length >= 5 && aux.every((a) => a.path && a.label && a.agentId))

    // ── 上游同步的采集与清单口径：先直接调各来源的 collect，再整体走 scan + inventory ──
    {
      const h2 = await mk('sync')
      const src = Object.fromEntries(registry.createSources({ home: h2, platform: 'darwin', env: {} }).map((s) => [s.id, s]))
      const past = new Date(Date.now() - 3 * 3_600_000)
      const put = async (file, content, olderBy = 0) => {
        await fsp.mkdir(path.dirname(file), { recursive: true })
        await fsp.writeFile(file, content)
        const time = new Date(past.getTime() - olderBy * 1000)
        await fsp.utimes(file, time, time)
        return file
      }
      // Codex：分页 rollout、同一页的明文 / 压缩两种形态、子代理、非 rollout、损坏归档。
      const T = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      const P2 = '11111111-2222-3333-4444-555555555555'
      const SUB = '99999999-8888-7777-6666-555555555555'
      const SUBZ = '88888888-7777-6666-5555-444444444444'
      const NOCWD = '66666666-6666-6666-6666-666666666666'
      const codexRoot = path.join(h2, '.codex', 'sessions')
      const day = (y, m, d) => path.join(codexRoot, y, m, d)
      const metaLine = (id, payload = {}) => JSON.stringify({ type: 'session_meta', payload: { id, ...payload } }) + '\n'
      const ask = (text) => JSON.stringify({
        type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      }) + '\n'
      const firstPage = metaLine(T, { cwd: '/tmp/codex-proj' }) + ask('首页提问')
      const p1 = await put(path.join(day('2026', '12', '01'), `rollout-2026-12-01T10-00-00-${T}.jsonl`), firstPage, 120)
      const p1z = await put(`${p1}.zst`, zstdRawFrame(Buffer.from(firstPage)), 60)
      const p2 = await put(path.join(day('2026', '12', '03'), `rollout-2026-12-03T09-00-00-${T}_${P2}.jsonl`),
        metaLine(T, { history_mode: 'paginated' }) + ask('第二页提问'), 30)
      const sub = await put(path.join(day('2026', '12', '01'), `rollout-2026-12-01T10-05-00-${SUB}.jsonl`),
        metaLine(SUB, { thread_source: 'subagent' }) + ask('子代理'))
      const subZ = await put(path.join(day('2026', '12', '01'), `rollout-2026-12-01T10-06-00-${SUBZ}.jsonl.zst`),
        zstdRawFrame(Buffer.from(metaLine(SUBZ, { source: { subagent: {} } }) + ask('子代理'))))
      const foreign = await put(path.join(day('2026', '12', '01'), 'notes.jsonl.zst'), zstdRawFrame(Buffer.from(ask('不是 rollout'))))
      const broken = await put(path.join(day('2026', '12', '01'), 'rollout-2026-12-01T11-00-00-77777777-7777-7777-7777-777777777777.jsonl.zst'),
        'not zstd at all')
      // 不可解且文件名不是标准 rollout 形状（rollout-<时间>-<uuid>）：不是 Codex 归档，不认领。
      const junkPlain = await put(path.join(day('2026', '12', '01'), 'rollout-notes.jsonl'), '')
      const junkZ = await put(path.join(day('2026', '12', '01'), 'rollout-notes.jsonl.zst'), 'junk')
      const plain = await put(path.join(day('2026', '12', '02'), 'not-a-rollout.jsonl'), ask('没有 session_meta'))
      const solo = await put(path.join(day('2026', '12', '02'), 'rollout-xyz.jsonl'), metaLine('sess-xyz', { cwd: '/tmp/codex-proj' }) + ask('无 UUID'), 90)
      // 文件名不含 UUID 的 rollout 也有两种形态：按"同一页"归并，否则两份会得到同一个 id。
      const soloZ = await put(`${solo}.zst`, zstdRawFrame(Buffer.from(metaLine('sess-xyz', { cwd: '/tmp/codex-proj' }) + ask('无 UUID'))))
      const noCwd = await put(path.join(day('2026', '11', '05'), `rollout-2026-11-05T08-00-00-${NOCWD}.jsonl`), metaLine(NOCWD) + ask('没有 cwd'))
      // 同一个月、另一个项目：月份只是兜底名称，不能把不同项目并成一组。
      const OTHER = '55555555-5555-5555-5555-555555555555'
      const sameMonth = await put(path.join(day('2026', '11', '06'), `rollout-2026-11-06T08-00-00-${OTHER}.jsonl`),
        metaLine(OTHER, { cwd: '/tmp/other-proj' }) + ask('另一个项目'))
      const codexList = await src.codex.collect(codexRoot)
      const chain = codexList.find((a) => a.primary === p1z)
      const touching = (list, file) => list.find((a) => a.primary === file || a.paths.includes(file))
      check('Codex 分页合并：一条 thread 一个工件；paths 按页序，同一页较新的形态在前并作 primary',
        codexList.length === 7 && chain?.paths.join('|') === [p1z, p1, p2].join('|')
        && chain.sessionId === `rollout-2026-12-01T10-00-00-${T}` && chain.paths[0] === chain.primary
        && chain.role === 'main',
      JSON.stringify(codexList.map((a) => a.paths)))
      check('Codex 分页链：每页只声明一份记录来源（两份内容相同，预览不能重复）',
        chain?.transcriptFiles.join('|') === [p1z, p2].join('|'), JSON.stringify(chain?.transcriptFiles))
      check('Codex 子代理 rollout 标成 subagent 角色（明文与 .zst 同判），不再直接丢弃',
        touching(codexList, sub)?.role === 'subagent' && touching(codexList, subZ)?.role === 'subagent')
      check('Codex 无 session_meta 的文件不认领（明文与 .zst 同一判定）',
        !codexList.some((a) => [foreign, plain].some((file) => a.paths.includes(file))))
      check('Codex 解不出的标准 rollout-<时间>-<uuid> 归档仍按文件名认领；随手命名 / 空的 rollout-notes 不认领；无 UUID 的两种形态归并成一条',
        codexList.some((a) => a.primary === broken && a.paths.length === 1)
        && !codexList.some((a) => [junkPlain, junkZ].some((file) => a.paths.includes(file)))
        && touching(codexList, solo)?.paths.join('|') === [soloZ, solo].join('|'))
      // Qwen：双 slug 副本、异构转写、空文件。
      const qid = 'cccccccc-dddd-eeee-ffff-000000000000'
      const qwenRoot = path.join(h2, '.qwenworkcn', 'projects')
      const qwenTemp = path.join(h2, '.qwenworkcn', 'work', 'tmp')
      const qwenText = (text) => [
        JSON.stringify({ type: 'workspace-directories', directories: [qwenTemp, '/Users/u/qwen-proj'] }),
        JSON.stringify({
          type: 'user', sessionId: qid, cwd: qwenTemp, humanInput: { text },
          message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>注入的上下文</system-reminder>' }] },
        }),
      ].join('\n') + '\n'
      const qa = await put(path.join(qwenRoot, '-sessions-beef-mnt', `${qid}.jsonl`), qwenText('千问提问'), 120)
      const qb = await put(path.join(qwenRoot, '-Users-u-qwen-proj', `${qid}.jsonl`), qwenText('千问提问'), 30)
      const stray = await put(path.join(qwenRoot, '-Users-u-qwen-proj', 'stray.jsonl'), qwenText('异构转写'))
      const blank = await put(path.join(qwenRoot, '-Users-u-qwen-proj', 'blank.jsonl'), '')
      // 没有 humanInput 的记录：跳过 <system 开头的注入块，取真实的 text 块。
      const q2id = 'd2d2d2d2-2d2d-4d2d-8d2d-2d2d2d2d2d2d'
      const q2 = await put(path.join(qwenRoot, '-Users-u-q2-proj', `${q2id}.jsonl`), [
        JSON.stringify({ type: 'workspace-directories', directories: ['/Users/u/q2-proj'] }),
        JSON.stringify({
          type: 'user', sessionId: q2id, message: { role: 'user', content: [
            { type: 'text', text: '<system-reminder>注入的上下文</system-reminder>' },
            { type: 'text', text: '真实追问' },
          ] },
        }),
      ].join('\n') + '\n')
      const qwenList = await src.qwen.collect(qwenRoot)
      const merged = qwenList.find((a) => a.primary === qb)
      check('Qwen：同会话的双 slug 副本合并成一个工件（较新的副本作 primary）',
        merged?.paths.join('|') === [qb, qa].join('|') && merged.sessionId === qid, JSON.stringify(qwenList.map((a) => a.paths)))
      check('Qwen：记录里的 sessionId ≠ 文件名主干的转写不认领；空文件按文件名认领（上游同口径）',
        !qwenList.some((a) => a.primary === stray) && qwenList.some((a) => a.primary === blank))
      // Grok Build / Trae 的采集口径。
      const grokRoot = path.join(h2, '.grok', 'sessions')
      const grokDir = encodeURIComponent('/Users/me/my proj')
      const grokEmpty = path.join(grokRoot, grokDir, 'sess-empty')
      await put(path.join(grokEmpty, 'summary.json'), '{}')
      const grokBad = path.join(grokRoot, '%E0%A4%A', 'sess-bad')
      await put(path.join(grokBad, 'summary.json'), '{}')
      await put(path.join(grokRoot, 'enc', 'sess-chat-only', 'chat_history.jsonl'), '{}\n')
      // 扫描根本身永远不是会话目录：根下恰好有个 summary.json 也不能把整个根搬走。
      await put(path.join(grokRoot, 'summary.json'), '{}')
      const grokList = await src.grokbuild.collect(grokRoot)
      check('Grok Build：目录含 summary.json 即会话（没有 chat_history 的空会话也算）；只有 chat_history 的不算；扫描根不是会话',
        grokList.length === 2 && grokList.some((a) => a.primary === grokEmpty) && !grokList.some((a) => a.primary === grokRoot),
        JSON.stringify(grokList.map((a) => a.primary)))
      const traeUser = path.join(h2, 'Library', 'Application Support', 'Trae', 'User')
      const traeDdl = 'CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)'
      const traeRow = (key, value) => ['INSERT INTO ItemTable VALUES (?, ?)', [key, value]]
      const traeGlobal = path.join(traeUser, 'globalStorage', 'state.vscdb')
      const wsState = path.join(traeUser, 'workspaceStorage', 'state.vscdb')
      await newDb(traeGlobal, traeDdl, [traeRow('memento/icube-ai-agent-storage', JSON.stringify({
        sessions: [{ id: 't1', messages: [{ role: 'user', content: '你好' }] }],
      }))])
      // 安装后缀的聊天存储家族（键名按前缀并入）；列表字段是 list 而不是 sessions。
      await newDb(wsState, traeDdl, [traeRow('memento/icube-ai-ng-chat-storage-1234567890', JSON.stringify({
        list: [{ sessionId: 't2', messages: [{ role: 'user', content: 'hi' }] }],
      }))])
      const traePlain = path.join(traeUser, 'workspaceStorage', 'plain', 'state.vscdb')
      await newDb(traePlain, traeDdl, [traeRow('some.extension/state', '{"window":1}')])
      const traeEmpty = path.join(traeUser, 'workspaceStorage', 'empty-chat', 'state.vscdb')
      await newDb(traeEmpty, traeDdl, [traeRow('memento/icube-ai-agent-storage', JSON.stringify({ sessions: [] }))])
      const traeGarbage = path.join(traeUser, 'workspaceStorage', 'garbage', 'state.vscdb')
      await put(traeGarbage, 'not a database')
      await put(path.join(traeUser, 'state.vscdb'), 'x')
      const traeList = await src.trae.collect(traeUser)
      check('Trae：四处落点都探测，但只认领库里确有 AI 会话的 state.vscdb（纯编辑器状态 / 空会话 / 非数据库不列）',
        traeList.length === 2 && [traeGlobal, wsState].every((file) => traeList.some((a) => a.primary === file)),
        JSON.stringify(traeList.map((a) => a.primary)))
      check('traeDbHasSessions：会话键 / 家族键 → true；无关键 / 空列表 / 非数据库 / 不存在 → false',
        await dbstore.traeDbHasSessions(traeGlobal) === true && await dbstore.traeDbHasSessions(wsState) === true
        && await dbstore.traeDbHasSessions(traePlain) === false && await dbstore.traeDbHasSessions(traeEmpty) === false
        && await dbstore.traeDbHasSessions(traeGarbage) === false
        && await dbstore.traeDbHasSessions(path.join(h2, 'nope.vscdb')) === false
        && await dbstore.traeDbHasSessions(path.dirname(traeGlobal)) === false)
      // 记录里没有 cwd 的会话：项目名按各来源的目录布局回退。
      const noCwdUser = (sessionId, text) => JSON.stringify({ type: 'user', sessionId, message: { role: 'user', content: text } }) + '\n'
      const wbHash = 'a1b2-c3d4-e5f6-a7b8-c9d0e1f2a3b4'
      const wb = await put(path.join(h2, '.workbuddy', 'projects', wbHash, '0d0d0d0d-0e0e-4f4f-8a8a-0d0d0d0d0d0d.jsonl'),
        noCwdUser('0d0d0d0d-0e0e-4f4f-8a8a-0d0d0d0d0d0d', 'workbuddy 问'))
      const cbKey = '-Users-u-cb-proj'
      const cb = await put(path.join(h2, '.codebuddy', 'projects', cbKey, '1d1d1d1d-1e1e-4f4f-8a8a-1d1d1d1d1d1d.jsonl'),
        noCwdUser('1d1d1d1d-1e1e-4f4f-8a8a-1d1d1d1d1d1d', 'codebuddy 问'))
      const dsh = await put(path.join(h2, '.dsh', 'sessions', '--Users-u-DSH~0020Repo--', 'sess-dsh', 'session.jsonl'),
        JSON.stringify({ type: 'session', id: 'sess-dsh' }) + '\n'
        + JSON.stringify({ type: 'user/message', data: { content: 'dsh 问' } }) + '\n')
      const kproj = '/Users/u/kproj'
      const khash = createHash('md5').update(kproj, 'utf8').digest('hex')
      const kimiJson = path.join(h2, '.kimi', 'kimi.json')
      await put(kimiJson, JSON.stringify({ work_dirs: [{ path: kproj }, { path: 'relative/no' }, { path: '/Users/u/other', kaos: 'cloud' }] }))
      const wire = JSON.stringify({ message: { type: 'TurnBegin', payload: { user_input: 'kimi 问' } } }) + '\n'
      const kimi1 = await put(path.join(h2, '.kimi', 'sessions', khash, 'sess-k1', 'wire.jsonl'), wire)
      const orphanHash = 'deadbeef'.repeat(4)
      const kimi3 = await put(path.join(h2, '.kimi', 'sessions', orphanHash, 'sess-k3', 'wire.jsonl'), wire)
      await put(path.join(h2, '.kimi-code', 'workspaces.json'),
        JSON.stringify({ workspaces: { 'ws-77': { root: '/Users/u/kcode' }, bad: 'relative/x', 'ws-str': '/Users/u/str-root' } }))
      const kimi2 = await put(path.join(h2, '.kimi-code', 'sessions', 'ws-77', 'sess-k2', 'agents', 'main', 'wire.jsonl'), wire)
      const kimi4 = await put(path.join(h2, '.kimi-code', 'sessions', 'ws-str', 'sess-k4', 'wire.jsonl'), wire)
      // <kaos>_<md5> 形态的目录名（kimi.json 里 kaos=cloud 的那条）；相对路径的登记不认。
      const cloudHex = createHash('md5').update('/Users/u/other', 'utf8').digest('hex')
      const kimi5 = await put(path.join(h2, '.kimi', 'sessions', `cloud_${cloudHex}`, 'sess-k5', 'wire.jsonl'), wire)
      const relHex = createHash('md5').update('relative/no', 'utf8').digest('hex')
      const kimi6 = await put(path.join(h2, '.kimi', 'sessions', relHex, 'sess-k6', 'wire.jsonl'), wire)
      const oc = await put(path.join(h2, '.openclaw', 'agents', 'main-agent', 'sessions', 'sess-oc.jsonl'),
        JSON.stringify({ type: 'session', id: 'sess-oc' }) + '\n'
        + JSON.stringify({ type: 'message', message: { role: 'user', content: 'openclaw 问' } }) + '\n')
      // 同一个 agent、带 cwd 的另一个会话：agent 不是项目身份，按 cwd 另成一组。
      const oc2 = await put(path.join(h2, '.openclaw', 'agents', 'main-agent', 'sessions', 'sess-oc2.jsonl'),
        JSON.stringify({ type: 'session', id: 'sess-oc2', cwd: '/Users/u/oc2-proj' }) + '\n'
        + JSON.stringify({ type: 'message', message: { role: 'user', content: 'openclaw 二' } }) + '\n')
      const ag = path.join(h2, '.gemini', 'antigravity', 'brain', 'ag-1')
      await put(path.join(ag, '.system_generated', 'logs', 'transcript.jsonl'),
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>antigravity 问</USER_REQUEST>' }) + '\n')
      const gem = await put(path.join(h2, '.gemini', 'history', 'slot-a', 'chats', 'session-g1.json'), JSON.stringify({
        sessionId: 'g1', directories: ['/Users/u/gem-proj'], messages: [{ type: 'user', content: [{ text: 'gemini 问' }] }],
      }))
      const gemNoDir = await put(path.join(h2, '.gemini', 'history', 'slot-b', 'chats', 'session-g2.json'), JSON.stringify({
        sessionId: 'g2', messages: [{ type: 'user', content: [{ text: '无目录' }] }],
      }))
      // 超过 512KB 的会话 JSON：注册层认领到 32MB，清单层也必须读得出来。
      const gemBig = await put(path.join(h2, '.gemini', 'history', 'slot-a', 'chats', 'session-big.json'), JSON.stringify({
        sessionId: 'gbig', directories: ['/Users/u/gembig'], messages: [
          { type: 'user', content: [{ text: '大会话提问' }] },
          { type: 'gemini', content: [{ text: 'x'.repeat(600 * 1024) }] },
        ],
      }))
      // Copilot VS Code：扫描根就是 workspaceStorage，工作区 hash 是相对路径的第一段。
      const copilotFile = await put(path.join(h2, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage',
        'abc123', 'chatSessions', 'sess-cp.json'), JSON.stringify({ workspace: { folders: [] } }))
      // Claude：记录里没有 cwd，但目录 slug 能在 ~/.claude.json 的 projects 里对上真实路径。
      const claudeHinted = await put(path.join(h2, '.claude', 'projects', '-Users-u-my-project', '3e3e3e3e-3e3e-4e3e-8e3e-3e3e3e3e3e3e.jsonl'),
        noCwdUser('3e3e3e3e-3e3e-4e3e-8e3e-3e3e3e3e3e3e', '带连字符的项目'))
      const claudeUnhinted = await put(path.join(h2, '.claude', 'projects', '-Users-u-other-proj', '4e4e4e4e-4e4e-4e4e-8e4e-4e4e4e4e4e4e.jsonl'),
        noCwdUser('4e4e4e4e-4e4e-4e4e-8e4e-4e4e4e4e4e4e', '对不上的项目'))
      // 真实 ~/.claude.json 常超过 512KB（Claude Code 把大量状态存在里面）：塞一段填充，
      // 证明已知项目清单是整文件读出来的。
      await put(path.join(h2, '.claude.json'), JSON.stringify({
        projects: { '/Users/u/my-project': {}, '/Users/u/文档': {} },
        padding: 'x'.repeat(600 * 1024),
      }))
      // Codex 索引里混着"合法 JSON 但不是对象"的行：跳过它们，后面的条目照常生效。
      await put(path.join(h2, '.codex', 'session_index.jsonl'), [
        'null', '42', '"str"', '[1,2]', '{}',
        JSON.stringify({ id: T, thread_name: 'null 行之后的线程名' }),
      ].join('\n') + '\n')
      const cherry = await put(path.join(h2, 'Library', 'Application Support', 'CherryStudio', 'Data', 'Agents', '.claude',
        'projects', '-Users-u-cherryproj', '2d2d2d2d-2e2e-4f4f-8a8a-2d2d2d2d2d2d.jsonl'),
      noCwdUser('2d2d2d2d-2e2e-4f4f-8a8a-2d2d2d2d2d2d', 'cherry 问'))

      const rows = (list) => list.sources.flatMap((x) => x.projects.flatMap((pr) => pr.artifacts))
      const brief = (i) => JSON.stringify(i && [i.title, i.cwd, i.project, i.projectLabel])
      const synced = await scan.scan({ home: h2, platform: 'darwin', env: {}, all: true, force: true })
      check('同步夹具：scan 没有采集错误', synced.errors.length === 0, JSON.stringify(synced.errors))
      const cache = { entries: {}, dirty: false }
      const syncInv = await inventory.buildInventory(synced, { cache })
      // 按文件找条目：文件会话比路径；目录会话（DSH / Kimi / Antigravity）比"文件在其目录之下"。
      const inList = (list) => (file) => rows(list).find((i) => i.primary === file
        || (i.paths || []).some((p) => file === p || file.startsWith(p + path.sep)))
      const item = inList(syncInv)
      const expect = (name, file, title, cwd, project) => {
        const i = item(file)
        check(name, i && (title === undefined || i.title === title) && (cwd === undefined || i.cwd === cwd)
          && (project === undefined || i.project === project), `${path.basename(String(file))} ${brief(i)}`)
      }
      expect('Codex 分页：cwd 取自首页，项目按 cwd；标题取索引（索引里的 null / 数字 / 数组行被跳过）',
        p2, 'null 行之后的线程名', '/tmp/codex-proj', 'codex-proj')
      expect('Codex 记录无 cwd 时项目名按 sessions/YYYY/MM 布局', noCwd, undefined, null, '2026/11')
      expect('Codex 同一月的另一个项目：项目按各自的 cwd', sameMonth, '另一个项目', '/tmp/other-proj', 'other-proj')
      expect('Qwen：标题取 humanInput.text，项目 / cwd 取 workspace-directories 里的真实工作目录', qa,
        '千问提问', '/Users/u/qwen-proj', 'qwen-proj')
      expect('Qwen 空文件（无 workspace-directories）→ 未分组', blank, undefined, null, null)
      expect('Qwen：没有 humanInput 的记录跳过 <system 注入块', q2, '真实追问', '/Users/u/q2-proj', 'q2-proj')
      expect('Grok Build 项目名：目录名按 encodeURIComponent 解码后取末段', grokEmpty, undefined, null, 'my proj')
      expect('Grok Build 畸形的 %XX 序列原样回退', grokBad, undefined, null, '%E0%A4%A')
      expect('WorkBuddy：项目目录名是不可逆编码，原样作项目名', wb, 'workbuddy 问', null, wbHash)
      expect('CodeBuddy：项目目录名是不可逆编码，原样作项目名', cb, 'codebuddy 问', null, cbKey)
      expect('DSH：项目名只还原 ~XXXX 转义，不把连字符猜成路径分隔符', dsh, 'dsh 问', null, '--Users-u-DSH Repo--')
      expect('Kimi：cwd 由 kimi.json 的 work_dirs（md5 目录名）还原', kimi1, 'kimi 问', kproj, 'kproj')
      expect('Kimi：cwd 由 .kimi-code/workspaces.json 还原（{ root } 与字符串两种值）', kimi2, undefined, '/Users/u/kcode', 'kcode')
      expect('Kimi：字符串值的工作区', kimi4, undefined, '/Users/u/str-root', 'str-root')
      expect('Kimi：<kaos>_<md5> 形态的目录名也认', kimi5, undefined, '/Users/u/other', 'other')
      expect('Kimi：相对路径的登记不认 → 项目名 = 目录名原样', kimi6, undefined, null, relHex)
      expect('Kimi：映射不到时项目名 = md5 目录名原样', kimi3, undefined, null, orphanHash)
      expect('OpenClaw：agents/<agent>/sessions → agent 作兜底名称', oc, 'openclaw 问', null, 'main-agent')
      expect('OpenClaw：同一个 agent 下带 cwd 的会话按 cwd 归项目', oc2, 'openclaw 二', '/Users/u/oc2-proj', 'oc2-proj')
      expect('Antigravity：没有 cwd 时用固定标签', ag, 'antigravity 问', null, 'antigravity')
      expect('Cherry Studio：Claude 形态的 projects/<slug> 布局', cherry, 'cherry 问', null, 'cherryproj')
      expect('Gemini：标题取首条 user 消息、cwd 取 directories[0]', gem, 'gemini 问', '/Users/u/gem-proj', 'gem-proj')
      expect('Gemini：没有 directories 时按 slot 分组', gemNoDir, '无目录', null, 'slot-b')
      expect('Gemini：超过 512KB 的会话 JSON 照样读出标题 / cwd', gemBig, '大会话提问', '/Users/u/gembig', 'gembig')
      expect('Copilot VS Code：扫描根就是 workspaceStorage 时工作区 hash 回退得出来', copilotFile, undefined, null, 'workspace:abc123')
      expect('Claude：没有 cwd 但 slug 对得上 ~/.claude.json（>512KB）里的项目 → 用真实路径（my-project 不被拆成 my/project）',
        claudeHinted, '带连字符的项目', '/Users/u/my-project', 'my-project')
      expect('Claude：对不上的 slug 退回按 "-" 拆开的解码结果', claudeUnhinted, '对不上的项目', null, 'proj')
      const groupKeys = (id) => (syncInv.sources.find((x) => x.id === id) || { projects: [] }).projects.map((p) => p.key).sort()
      const sameKeys = (id, expected) => groupKeys(id).join() === [...expected].sort().join()
      check('分组键：不是项目身份的布局（月份 / agent / slot）不提供键，交给 cwd；是项目身份的（编码目录）提供',
        sameKeys('codex', ['cwd:/tmp/codex-proj', 'name:2026/11', 'cwd:/tmp/other-proj', 'name:2026/12'])
        && sameKeys('openclaw', ['name:main-agent', 'cwd:/Users/u/oc2-proj'])
        && sameKeys('grokbuild', [`slug:${grokDir}`, 'slug:%E0%A4%A'])
        && sameKeys('gemini', ['cwd:/Users/u/gem-proj', 'cwd:/Users/u/gembig', 'name:slot-b'])
        && sameKeys('kimi', ['cwd:/Users/u/kproj', `name:${orphanHash}`, 'cwd:/Users/u/kcode', 'cwd:/Users/u/str-root',
          'cwd:/Users/u/other', `name:${relHex}`])
        && sameKeys('dsh', ['slug:--Users-u-DSH~0020Repo--'])
        && sameKeys('workbuddy', [`slug:${wbHash}`]) && sameKeys('codebuddy', [`slug:${cbKey}`])
        && sameKeys('cherrystudio', ['slug:-Users-u-cherryproj']) && sameKeys('antigravity', ['name:antigravity'])
        && sameKeys('copilot-vscode', ['workspace:abc123'])
        // slug 还原出真实路径后分组键仍是目录 slug（同一目录下的会话永远同组）。
        && sameKeys('claude', ['slug:-Users-u-my-project', 'slug:-Users-u-other-proj']),
      JSON.stringify(['codex', 'openclaw', 'grokbuild', 'gemini', 'kimi', 'dsh', 'workbuddy', 'codebuddy', 'cherrystudio',
        'antigravity', 'copilot-vscode', 'claude'].map((id) => [id, groupKeys(id)])))
      check('previewMessagesFromRecords：jcode / Gemini 的整文件快照展开 messages；Qwen 没humanInput 时跳过注入块',
        inventory.previewMessagesFromRecords([{ messages: [
          { role: 'user', display_role: 'system', content: '注入' }, { role: 'user', content: 'jc 问' }, { role: 'assistant', content: 'jc 答' },
        ] }], 'jcode').map((m) => m.text).join('|') === 'jc 问|jc 答'
        && inventory.previewMessagesFromRecords([{ messages: [
          { type: 'user', content: [{ text: 'g 问' }] }, { type: 'gemini', content: [{ text: 'g 答' }] }, { type: 'info', content: 'x' },
        ] }], 'gemini').map((m) => `${m.role}:${m.text}`).join('|') === 'user:g 问|assistant:g 答'
        && inventory.previewMessagesFromRecords([{ type: 'user', message: { role: 'user', content: [
          { type: 'text', text: '<system>x</system>' }, { type: 'text', text: '真实追问' },
        ] } }], 'qwen').map((m) => m.text).join('|') === '真实追问')
      check('previewMessagesFromRecords：多记录来源（jcode / gemini）外层也遵守 max 上限',
        inventory.previewMessagesFromRecords([
          { messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] },
          { messages: [{ role: 'user', content: 'c' }, { role: 'assistant', content: 'd' }] },
        ], 'jcode', 2).length === 2
        && inventory.previewMessagesFromRecords([
          { messages: [{ type: 'user', content: [{ text: '1' }] }] },
          { messages: [{ type: 'user', content: [{ text: '2' }] }, { type: 'gemini', content: [{ text: '3' }] }] },
        ], 'gemini', 1).length === 1)
      const artifactOf = (result, file) => result.artifacts
        .find((a) => a.primary === file || (a.paths || []).includes(file))
      // 子代理 rollout：与 Claude 的 agent-*.jsonl 同样归 subagent 一类——默认不在候选里，
      // 勾选「包含子代理」后可选可清（此前直接丢弃，永远清不掉）。
      const defaultInv = await inventory.buildInventory(synced, {
        candidateIds: new Set(synced.candidates.map((a) => a.id)), cache: null,
      })
      const dItem = inList(defaultInv)
      check('Codex 子代理 rollout 在清单里是 subagent 一类，默认不进候选、不可选',
        item(sub)?.kind === 'subagent' && item(subZ)?.kind === 'subagent'
        && dItem(sub)?.selectable === false && dItem(subZ)?.selectable === false
        && !synced.candidates.some((a) => [sub, subZ].some((file) => a.paths.includes(file))),
        JSON.stringify([item(sub)?.kind, item(subZ)?.kind, dItem(sub)?.selectable]))
      const withSubs = await scan.scan({
        home: h2, platform: 'darwin', env: {}, all: true, force: true, includeSubagents: true, includeIndexed: true,
      })
      check('Codex 子代理 rollout 勾选「包含子代理」后进入候选', [sub, subZ].every((file) => withSubs.candidates.some((a) => a.paths.includes(file))))
      // 一个会话多份落盘：记录每页 / 每份只读一份，预览不重复、后面的分页不被挤掉。
      const chainPreview = inventory.previewMessagesFromRecords(
        await inventory.sessionPreviewRecords(artifactOf(synced, p2)), 'codex')
      check('Codex 分页链预览：同一页只读一份，消息不重复且后面的分页也在',
        chainPreview.map((m) => m.text).join('|') === '首页提问|第二页提问', JSON.stringify(chainPreview))
      const qwenPreview = inventory.previewMessagesFromRecords(
        await inventory.sessionPreviewRecords(artifactOf(synced, qa)), 'qwen')
      check('Qwen 双副本预览：只读一份，消息不重复', qwenPreview.map((m) => m.text).join('|') === '千问提问',
        JSON.stringify(qwenPreview))
      // 旧口径的保护标记：id 换了口径之后，按"每个文件一个 id"存过的保护仍要生效。
      const legacyChain = util.stableId('codex', p2)
      const legacyQwen = util.stableId('qwen', qa)
      const guarded = await scan.scan({
        home: h2, platform: 'darwin', env: {}, all: true, force: true, protectedIds: [legacyChain, legacyQwen],
      })
      const guardedInv = await inventory.buildInventory(guarded, {
        candidateIds: new Set(guarded.candidates.map((a) => a.id)), cache: null,
      })
      const gItem = inList(guardedInv)
      check('旧口径的保护标记仍生效：会话不进候选、清单里标为受保护且不可选',
        !guarded.candidates.some((a) => [p1, p1z, p2, qa, qb].some((file) => a.paths.includes(file)))
        && [p2, qa].every((file) => gItem(file)?.flags.includes('protected') && gItem(file)?.selectable === false
          && gItem(file)?.note?.includes('受保护')),
      JSON.stringify([gItem(p2)?.flags, gItem(qa)?.flags]))
      check('isProtectedArtifact：认当前 id，也认旧口径的文件 id；清单 / 无关 id 不算',
        scan.isProtectedArtifact({ id: 'now', aliasIds: ['old-a', 'old-b'] }, new Set(['now']))
        && scan.isProtectedArtifact({ id: 'now', aliasIds: ['old-a'] }, new Set(['old-a']))
        && !scan.isProtectedArtifact({ id: 'now', aliasIds: ['old-a'] }, new Set(['other']))
        && !scan.isProtectedArtifact({ id: 'now' }, null))
      // 缓存命中要有证据：往两条缓存条目里塞哨兵标题，第二轮若真的命中就会原样带出来
      // （只是结果一致的话，每次都重算也能过）。其余条目比对四字段一致；kimi.json 变了
      // （会话文件没动）的条目必须重算。
      cache.entries[`codex|${p1z}`].title = '缓存哨兵·分页链'
      cache.entries[`gemini|${gem}`].title = '缓存哨兵·Gemini'
      await put(kimiJson, JSON.stringify({ work_dirs: [{ path: '/Users/u/somewhere-else' }] }), 60)
      const second = await inventory.buildInventory(
        await scan.scan({ home: h2, platform: 'darwin', env: {}, all: true, force: true }), { cache })
      const again = inList(second)
      check('缓存命中：哨兵标题被原样带出（条目确实命中，不是每次重算）',
        again(p2)?.title === '缓存哨兵·分页链' && again(gem)?.title === '缓存哨兵·Gemini',
        JSON.stringify([again(p2)?.title, again(gem)?.title]))
      check('缓存命中：cwd / 项目名与首次解析一致，未塞哨兵的条目标题也一致',
        [p2, noCwd, sameMonth, qa, blank, q2, grokEmpty, wb, cb, dsh, kimi2, kimi3, kimi4, oc, oc2, ag, gem, gemBig, gemNoDir,
          copilotFile, claudeHinted, claudeUnhinted].every((file) => {
          const a = item(file)
          const b = again(file)
          const sameTitle = file === p2 || file === gem ? true : a?.title === b?.title
          return a && b && sameTitle && a.cwd === b.cwd && a.project === b.project && a.projectLabel === b.projectLabel
        }))
      const kimiMoved = again(kimi1)
      check('Kimi：kimi.json 变化后（会话文件没动）缓存条目重算', kimiMoved?.cwd === null && kimiMoved?.project === khash, brief(kimiMoved))
      check('Claude：slug 还原在缓存之外每次现算（第一次缓存命中仍还原出真实路径）',
        again(claudeHinted)?.cwd === '/Users/u/my-project', brief(again(claudeHinted)))
      // 改 ~/.claude.json（去掉 my-project 那条）：会话文件没动、缓存条目仍命中，
      // 但 slug 还原必须跟着变回按 '-' 拆开的解码结果（.claude.json 不进缓存指纹）。
      await put(path.join(h2, '.claude.json'), JSON.stringify({ projects: { '/Users/u/文档': {} } }), 30)
      const third = await inventory.buildInventory(
        await scan.scan({ home: h2, platform: 'darwin', env: {}, all: true, force: true }), { cache })
      const afterHints = inList(third)(claudeHinted)
      check('Claude：.claude.json 改动后（缓存仍命中）slug 还原结果跟着变',
        afterHints?.cwd === null && afterHints?.project === 'project', brief(afterHints))
      // 稳定身份：primary 取的是较新的形态 / 副本，哪一份更新会变（Codex 压缩归档、
      // 副本被改写）；id 不能跟着变——受保护标记与日志关联都按 id 存。
      const idOf = (result, file) => artifactOf(result, file)?.id
      const chainBefore = idOf(synced, p2)
      const qwenBefore = idOf(synced, qa)
      check('identity / aliasIds / transcriptFiles 只在引擎内部用，不出现在清单条目里',
        synced.artifacts.every((a) => !('identity' in a)) && rows(syncInv).every((i) => !('identity' in i)
          && !('aliasIds' in i) && !('transcriptFiles' in i)))
      check('id 唯一：文件名不含 UUID 的两种形态归并后不会撞 id',
        new Set(synced.artifacts.map((a) => a.id)).size === synced.artifacts.length)
      // measureArtifact：primary 在采集与计量之间消失（Codex 归档时先写 .zst 再删明文）。
      const goneRoot = path.join(h2, 'gone')
      const goneLead = path.join(goneRoot, `rollout-2026-12-01T10-00-00-${T}.jsonl.zst`)
      const keptPage = await put(path.join(goneRoot, `rollout-2026-12-03T09-00-00-${T}_${P2}.jsonl`), metaLine(T) + ask('还在的那一页'))
      const goneDb = path.join(goneRoot, 'data.db')
      const substitute = await scan.measureArtifact({
        kind: 'session', role: 'main', source: 'codex', root: goneRoot,
        primary: goneLead, paths: [goneLead, keptPage], identity: goneLead.replace(/\.zst$/i, ''),
        transcriptFiles: [keptPage],
      })
      check('measureArtifact：多文件会话的 primary 消失时用仍存在的文件顶上（id 仍取自 identity、声明的记录来源清空）；单文件 / 库文件没了照旧丢弃',
        substitute?.primary === keptPage && substitute?.sessionId === path.basename(keptPage, '.jsonl')
        && substitute?.id === util.stableId('codex', goneLead.replace(/\.zst$/i, ''))
        && substitute?.transcriptFiles === undefined
        && (await scan.measureArtifact({ kind: 'session', source: 'codex', root: goneRoot, primary: goneLead, paths: [goneLead, keptPage] })) === null
        && (await scan.measureArtifact({ kind: 'db', source: 'x', root: goneRoot, primary: goneDb, paths: [goneDb, keptPage] })) === null,
        JSON.stringify(substitute && [substitute.primary, substitute.sessionId, substitute.transcriptFiles]))
      const flippedTime = new Date(past.getTime() - 600 * 1000)
      await fsp.utimes(p1z, flippedTime, flippedTime)
      await fsp.utimes(qb, flippedTime, flippedTime)
      const flipped = await scan.scan({ home: h2, platform: 'darwin', env: {}, all: true, force: true })
      check('primary 在两种形态 / 两份副本之间切换后 id 保持不变',
        chainBefore && qwenBefore && artifactOf(flipped, p2)?.primary === p1 && artifactOf(flipped, qa)?.primary === qa
        && idOf(flipped, p2) === chainBefore && idOf(flipped, qa) === qwenBefore,
      JSON.stringify([chainBefore, idOf(flipped, p2), qwenBefore, idOf(flipped, qa),
        artifactOf(flipped, p2)?.primary, artifactOf(flipped, qa)?.primary]))
    }
    // 每个来源的 collect 都在空根上执行一次：不得抛出、必须返回数组。
    const emptyRoot = path.join(home, 'empty-root')
    await fsp.mkdir(emptyRoot)
    const collectErrors = []
    for (const s of sources) {
      try {
        const out = await s.collect(emptyRoot)
        if (!Array.isArray(out)) collectErrors.push(`${s.id}:非数组`)
      } catch (e) { collectErrors.push(`${s.id}:${e.message}`) }
    }
    check('每个来源 collect(空根) 都返回数组且不抛出', collectErrors.length === 0, collectErrors.join(' | '))

    check('ACTIVE_WINDOW_MS / KIND_LABELS', scan.ACTIVE_WINDOW_MS === 10 * 60 * 1000 && scan.KIND_LABELS.session === 'sessions')
    check('allowedKinds', scan.allowedKinds({}).has('session') && !scan.allowedKinds({}).has('subagent')
      && scan.allowedKinds({ includeSubagents: true, includeAux: true }).size === 3)
    const art = (over = {}) => ({
      id: 'i', kind: 'session', source: 'x', agentId: 'x', unsafe: false, active: false, indexed: false, sizeBytes: 100, ageDays: 100, ...over,
    })
    check('selectCandidates 过滤', scan.selectCandidates(
      [art(), art({ id: 'hot', active: true }), art({ id: 'idx', indexed: true }), art({ id: 'sm', sizeBytes: 1 }),
        art({ id: 'new', ageDays: 1 }), art({ id: 'prot' })],
      { protectedIds: ['prot'], minSize: 10 },
    ).map((a) => a.id).join() === 'i'
      && scan.selectCandidates([art({ active: true, indexed: true, sizeBytes: 1, ageDays: 0 })], { all: true, force: true, includeIndexed: true }).length === 1
      && scan.selectCandidates([art({ kind: 'aux', agentId: 'zcode' })], { includeAux: true, toolFilter: ['zcode'] }).length === 1
      && scan.selectCandidates([art({ kind: 'aux', agentId: 'qoder' })], { includeAux: true, toolFilter: ['zcode'] }).length === 0)
    check('selectCandidates 整库清理来源', scan.selectCandidates(
      [art({ kind: 'db', dbFileCleanable: true }), art({ id: 'ro', kind: 'db', dbFileCleanable: false })], { all: true },
    ).map((a) => a.id).join() === 'i'
      && scan.selectCandidates([art({ kind: 'db', dbFileCleanable: true })], { olderThanDays: 90, minSize: 10 * 1024 * 1024 }).length === 0)
    const result = await scan.scan({ home, platform: 'darwin', env: {}, all: true, force: true, includeAux: true })
    check('scan 返回结构', Array.isArray(result.artifacts) && Array.isArray(result.candidates) && Array.isArray(result.roots)
      && Array.isArray(result.errors) && Array.isArray(result.missingRoots) && result.summary.totalArtifacts === result.artifacts.length
      && result.artifacts.every((a) => a.id && a.kind && Number.isFinite(a.sizeBytes) && Number.isFinite(a.mtimeMs)))
    const only = await scan.scan({ home, platform: 'darwin', env: {}, all: true, toolFilter: ['claude'] })
    check('scan toolFilter', only.artifacts.every((a) => a.source === 'claude') && only.sources.every((x) => x.id === 'claude')
      && only.roots.every((x) => x.source === 'claude'))
    check('scan 不存在的 home → 空结果不崩溃',
      (await scan.scan({ home: path.join(home, 'nope'), platform: 'darwin', env: {}, all: true })).artifacts.length === 0)
    const inv = await inventory.buildInventory(result, { candidateIds: new Set(result.candidates.map((a) => a.id)), cache: null })
    const flatOf = (list) => list.sources.flatMap((x) => x.projects.flatMap((pr) => pr.artifacts))
    check('buildInventory 返回结构', Array.isArray(inv.sources)
      && inv.sources.every((x) => x.id && x.label && Array.isArray(x.projects)
        && x.count === x.projects.reduce((n, pr) => n + pr.artifacts.length, 0))
      && inv.missingRoots === result.missingRoots.length)
    const claudeItem = flatOf(inv).find((i) => i.primary === claude)
    check('buildInventory Claude 标题/cwd', claudeItem?.title === '你好' && claudeItem?.cwd === '/tmp/p' && claudeItem?.project === 'p',
      JSON.stringify(claudeItem && [claudeItem.title, claudeItem.cwd, claudeItem.project]))
    check('buildInventory 条目字段齐全', flatOf(inv).every((i) => typeof i.id === 'string' && typeof i.title === 'string'
      && typeof i.selectable === 'boolean' && typeof i.safe === 'boolean' && Number.isFinite(i.sizeBytes) && Array.isArray(i.flags ?? [])))
    const invDefault = await inventory.buildInventory(await scan.scan({ home, platform: 'darwin', env: {} }), { cache: null })
    check('buildInventory candidateIds 缺省 = 全部候选', flatOf(invDefault).filter((i) => i.selectable).length > 0)
    const protScan = await scan.scan({
      home, platform: 'darwin', env: {}, all: true, force: true, includeAux: true, protectedIds: [claudeItem.id],
    })
    check('scan 受保护条目不进候选', !protScan.candidates.some((a) => a.id === claudeItem.id))
    const protectedInv = await inventory.buildInventory(protScan, { candidateIds: new Set(protScan.candidates.map((a) => a.id)), cache: null })
    const protItem = flatOf(protectedInv).find((i) => i.primary === claude)
    check('buildInventory 受保护条目', protItem.selectable === false && protItem.flags.includes('protected') && protItem.note.includes('受保护'),
      JSON.stringify(protItem.flags))
    const recs = await inventory.sessionPreviewRecords(result.artifacts.find((a) => a.primary === claude))
    check('sessionPreviewRecords', recs.length === 1 && recs[0].sessionId === 'abc')
    check('sessionPreviewRecords 缺 paths → 空', (await inventory.sessionPreviewRecords({})).length === 0)
    const pm = inventory.previewMessagesFromRecords(recs, 'claude')
    check('previewMessagesFromRecords', pm.length === 1 && pm[0].role === 'user' && pm[0].text === '你好')
    const wrapped = '<ADDITIONAL_METADATA>{"ide":"x"}</ADDITIONAL_METADATA><USER_REQUEST>antigravity</USER_REQUEST>'
    const synthetic = [
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'text', text: 'codex' }] } },
      { type: 'USER_INPUT', content: wrapped },
      { role: 'user', message: { content: 'cursor' } },
      { type: 'user/message', data: { content: 'dsh' } },
      { type: 'user', message: { role: 'user', content: 'claude' } },
      { message: { type: 'TurnBegin', payload: { user_input: 'kimi' } } },
      { type: 'user.message', data: { content: 'copilot' } },
      { type: 'PLANNER_RESPONSE', content: 'assistant text' },
    ]
    // Antigravity 剥掉环境信封与 USER_REQUEST 外壳；grokbuild / vibe / codearts 的
    // USER_INPUT 正文是纯文本，按原样取。
    const bySource = {
      codex: 'codex', antigravity: 'antigravity', grokbuild: wrapped, vibe: wrapped, codearts: wrapped, cursor: 'cursor', dsh: 'dsh',
      claude: 'claude', qoder: 'claude', workbuddy: 'claude', qwen: 'claude', kimi: 'kimi', 'copilot-cli': 'copilot',
    }
    check('previewMessagesFromRecords 各来源形态', Object.entries(bySource).every(([source, text]) =>
      inventory.previewMessagesFromRecords(synthetic, source).some((m) => m.text === text)),
    JSON.stringify(Object.fromEntries(Object.keys(bySource).map((source) =>
      [source, inventory.previewMessagesFromRecords(synthetic, source).map((m) => m.text)]))))
    check('previewMessagesFromRecords Antigravity 助手回复 / 截断与条数上限',
      inventory.previewMessagesFromRecords(synthetic, 'antigravity').some((m) => m.role === 'assistant' && m.text === 'assistant text')
      && (() => {
        const many = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: 'x'.repeat(1000) + i }))
        const out = inventory.previewMessagesFromRecords(many, 'unknown-source', 5, 50)
        return out.length === 5 && out.every((m) => m.text.length === 50 && m.text.endsWith('…'))
      })())
    {
      const twenty = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `MSG-${i + 1}` }))
      const pv20 = inventory.previewMessagesFromRecords(twenty, 'unknown-source', 8)
      check('previewMessagesFromRecords：超过上限时首尾各取一半（不只取头部）',
        pv20.length === 8 && pv20[0].text === 'MSG-1' && pv20[3].text === 'MSG-4'
          && pv20[4].text === 'MSG-17' && pv20[7].text === 'MSG-20',
        JSON.stringify(pv20.map((m) => m.text)))
    }
  }

  // ── dbstore：每种库结构家族 ────────────────────────────────────────────────
  console.log('\n[dbstore：每种库结构家族的列举 / 预检 / 备份 / 删除 / 恢复 / 索引同步]')
  {
    const home = await mk('fam')
    const old = Date.now() - 40 * 86_400_000
    const families = {}
    const mkFamily = async (tag, file, ddl, inserts) => {
      await newDb(file, ddl, inserts)
      families[tag] = file
    }
    await mkFamily('opencode-v1', path.join(home, 'oc.db'),
      'CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT);'
      + ' CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);'
      + ' CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);'
      + ' CREATE TABLE todo (id TEXT PRIMARY KEY, session_id TEXT, content TEXT)',
      [['INSERT INTO session VALUES (?,?,?,?,?,?)', ['ses_A', 'A', '/tmp/a', old, old, null]],
        ['INSERT INTO session VALUES (?,?,?,?,?,?)', ['ses_Achild', 'A child', '/tmp/a', old, old, 'ses_A']],
        ['INSERT INTO session VALUES (?,?,?,?,?,?)', ['ses_B', 'B', '/tmp/b', old, old, null]],
        ['INSERT INTO message VALUES (?,?,?)', ['mA', 'ses_A', '{"role":"user"}']],
        ['INSERT INTO message VALUES (?,?,?)', ['mAc', 'ses_Achild', '{}']],
        ['INSERT INTO message VALUES (?,?,?)', ['mB', 'ses_B', '{}']],
        ['INSERT INTO part VALUES (?,?,?)', ['pA', 'mA', '{"text":"x"}']],
        ['INSERT INTO part VALUES (?,?,?)', ['pB', 'mB', '{}']],
        ['INSERT INTO todo VALUES (?,?,?)', ['tA', 'ses_A', 'x']]])
    await mkFamily('opencode-v2', path.join(home, 'oc2.db'),
      'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);'
      + ' CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)',
      [['INSERT INTO session_v2 VALUES (?,?,?,?,?)', ['v2_A', 'A', '/tmp/a', old, old]],
        ['INSERT INTO session_v2 VALUES (?,?,?,?,?)', ['v2_B', 'B', '/tmp/b', old, old]],
        ['INSERT INTO session_message VALUES (?,?,?)', ['v2m', 'v2_A', '{}']]])
    await mkFamily('goose', path.join(home, 'goose.db'),
      'CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, session_type TEXT, parent_session_id TEXT, name TEXT, created_at REAL, updated_at REAL);'
      + ' CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, content_json TEXT)',
      [['INSERT INTO sessions VALUES (?,?,?,?,?,?,?)', ['g_A', '/tmp/a', 'main', null, 'A', old, old]],
        ['INSERT INTO sessions VALUES (?,?,?,?,?,?,?)', ['g_Asub', '/tmp/a', 'sub', 'g_A', 'sub', old, old]],
        ['INSERT INTO sessions VALUES (?,?,?,?,?,?,?)', ['g_B', '/tmp/b', 'main', null, 'B', old, old]],
        ['INSERT INTO messages VALUES (?,?,?)', ['gm', 'g_A', '{"role":"user"}']]])
    await mkFamily('zed', path.join(home, 'threads.db'),
      'CREATE TABLE threads (id TEXT PRIMARY KEY, summary TEXT, parent_id TEXT, data BLOB, title TEXT)',
      [['INSERT INTO threads VALUES (?,?,?,?,?)', ['z_A', 'A', null, Buffer.from('x'.repeat(500)), null]],
        ['INSERT INTO threads VALUES (?,?,?,?,?)', ['z_Ac', 'child', 'z_A', Buffer.from('y'.repeat(100)), null]],
        ['INSERT INTO threads VALUES (?,?,?,?,?)', ['z_B', 'B', null, Buffer.from('z'.repeat(300)), null]]])
    await mkFamily('crush', path.join(home, 'crush.db'),
      'CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, summary_message_id TEXT, directory TEXT, created_at TEXT, updated_at TEXT);'
      + ' CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, parts TEXT);'
      + ' CREATE TABLE read_files (id TEXT PRIMARY KEY, session_id TEXT, path TEXT)',
      [['INSERT INTO sessions VALUES (?,?,?,?,?,?)', ['c_A', null, null, '/tmp/a', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z']],
        ['INSERT INTO sessions VALUES (?,?,?,?,?,?)', ['c_B', null, null, '/tmp/b', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z']],
        ['INSERT INTO messages VALUES (?,?,?)', ['cm', 'c_A', '[{"text":"hi"}']],
        ['INSERT INTO read_files VALUES (?,?,?)', ['cr', 'c_A', '/tmp/a/x']]])
    await mkFamily('hermes', path.join(home, 'hermes.db'),
      'CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT); CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, content TEXT)',
      [['INSERT INTO sessions VALUES (?,?)', ['h_A', 'A']], ['INSERT INTO sessions VALUES (?,?)', ['h_B', 'B']],
        ['INSERT INTO messages VALUES (?,?,?)', ['hm', 'h_A', 'hello']]])
    await mkFamily('opencowork-next', path.join(home, 'next.db'),
      'CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, workspace_id TEXT, root_path_at_creation TEXT, parent_session_id TEXT, created_at TEXT, updated_at TEXT);'
      + ' CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, parts TEXT, ordinal INTEGER)',
      [['INSERT INTO sessions VALUES (?,?,?,?,?,?,?)', ['n_A', 'A', 'ws', '/tmp/a', null, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z']],
        ['INSERT INTO sessions VALUES (?,?,?,?,?,?,?)', ['n_B', 'B', 'ws', '/tmp/b', null, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z']],
        ['INSERT INTO messages VALUES (?,?,?,?)', ['nm', 'n_A', '{"text":"hi"}', 0]]])
    await mkFamily('opencowork-legacy', path.join(home, 'legacy.db'),
      'CREATE TABLE projects (id TEXT PRIMARY KEY, working_folder TEXT);'
      + ' CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, project_id TEXT, working_folder TEXT, created_at TEXT, updated_at TEXT, parent_session_id TEXT);'
      + ' CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, content TEXT, sort_order INTEGER)',
      [['INSERT INTO projects VALUES (?,?)', ['p1', '/tmp/legacy']],
        ['INSERT INTO sessions VALUES (?,?,?,?,?,?,?)', ['l_A', 'A', 'p1', null, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', null]],
        ['INSERT INTO sessions VALUES (?,?,?,?,?,?,?)', ['l_B', 'B', 'p1', null, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', null]],
        ['INSERT INTO messages VALUES (?,?,?,?)', ['lm', 'l_A', 'hello', 0]]])
    await mkFamily('zcode-tasks', path.join(home, 'tasks.sqlite'),
      'CREATE TABLE tasks (task_id TEXT PRIMARY KEY, title TEXT, workspace_key TEXT, workspace_path TEXT, created_at TEXT, updated_at TEXT, deleted INTEGER);'
      + ' CREATE TABLE task_purge (session_id TEXT, root_id TEXT, operation_id TEXT);'
      + ' CREATE TABLE task_group_members (group_id TEXT, task_id TEXT)',
      [['INSERT INTO tasks VALUES (?,?,?,?,?,?,?)', ['t_A', 'A', 'k', '/tmp/w', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0]],
        ['INSERT INTO tasks VALUES (?,?,?,?,?,?,?)', ['t_B', 'B', 'k', '/tmp/w', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0]],
        ['INSERT INTO task_group_members VALUES (?,?)', ['g1', 't_A']]])
    await mkFamily('trae-cn', path.join(home, 'trae-cn', 'database.db'),
      'CREATE TABLE chat_session (session_id TEXT PRIMARY KEY, project_id TEXT, session_title TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);'
      + ' CREATE TABLE chat_message (id TEXT PRIMARY KEY, session_id TEXT, message_type TEXT, message_role TEXT, message_index INTEGER, created_at INTEGER);'
      + ' CREATE TABLE chat_message_general (id TEXT PRIMARY KEY, content TEXT);'
      + ' CREATE TABLE chat_message_task (id TEXT PRIMARY KEY, content TEXT);'
      + ' CREATE TABLE project (project_id TEXT PRIMARY KEY, absolute_path TEXT)',
      [
        ['INSERT INTO project VALUES (?,?)', ['p1', '/tmp/trae']],
        ['INSERT INTO chat_session VALUES (?,?,?,?,?,?)', ['tc_A', 'p1', 'A', old, old, null]],
        ['INSERT INTO chat_session VALUES (?,?,?,?,?,?)', ['tc_del', 'p1', 'deleted', old, old, old]],
        ['INSERT INTO chat_message VALUES (?,?,?,?,?,?)', ['m1', 'tc_A', 'general', 'user', 0, old]],
        ['INSERT INTO chat_message VALUES (?,?,?,?,?,?)', ['m2', 'tc_A', 'task', 'assistant', 1, old]],
        ['INSERT INTO chat_message_general VALUES (?,?)', ['m1', '[{"type":"text","text_content":"hi"}]']],
        ['INSERT INTO chat_message_task VALUES (?,?)', ['m2', '{"messages":[{"type":"plan_item","plan_item":{"tool_call_info":{"name":"finish","params":{"summary":"done"}}}}]}']],
      ])

    const expectFamily = {
      'opencode-v1': 'opencode-v1', 'opencode-v2': 'opencode-v2', goose: 'goose', zed: 'zed', crush: 'crush', hermes: 'hermes',
      'opencowork-next': 'opencowork', 'opencowork-legacy': 'opencowork', 'zcode-tasks': 'zcode-tasks',
      'trae-cn': 'trae-cn',
    }
    for (const [tag, file] of Object.entries(families)) {
      const fam = await dbstore.detectFamily(file)
      check(`detectFamily ${tag}`, fam?.family === expectFamily[tag], fam?.family)
      const rows = await dbstore.listSessions(file)
      check(`listSessions ${tag}`, Array.isArray(rows) && rows.length === (tag === 'trae-cn' ? 1 : 2)
        && rows.every((x) => typeof x.id === 'string' && Number.isFinite(x.bytes)),
      JSON.stringify(rows?.map((x) => [x.id, x.title, x.directory, x.bytes, x.messageCount])))
    }
    await fsp.writeFile(path.join(home, 'garbage.db'), 'not a database at all')
    check('detectFamily 非库 / 损坏 / 不存在 → null', (await dbstore.detectFamily('/etc/hosts')) === null
      && (await dbstore.detectFamily(path.join(home, 'garbage.db'))) === null && (await dbstore.detectFamily(path.join(home, 'nope.db'))) === null)
    check('listSessions 非库 → null', (await dbstore.listSessions(path.join(home, 'garbage.db'))) === null)

    // 每种家族：删主会话（子会话、消息、附属行级联）→ 只剩另一个 → 备份恢复 → 完整回来
    const tablesOf = {
      'opencode-v1': { session: 'id', message: 'session_id', part: null, todo: 'session_id' },
      'opencode-v2': { session_v2: 'id', session_message: 'session_id' },
      goose: { sessions: 'id', messages: 'session_id' },
      zed: { threads: 'id' },
      crush: { sessions: 'id', messages: 'session_id', read_files: 'session_id' },
      hermes: { sessions: 'id', messages: 'session_id' },
      'opencowork-next': { sessions: 'id', messages: 'session_id' },
      'opencowork-legacy': { sessions: 'id', messages: 'session_id' },
    }
    const aIds = {
      'opencode-v1': ['ses_A', 'ses_Achild'], goose: ['g_A', 'g_Asub'], zed: ['z_A', 'z_Ac'], 'opencode-v2': ['v2_A'], crush: ['c_A'], hermes: ['h_A'],
      'opencowork-next': ['n_A'], 'opencowork-legacy': ['l_A'],
    }
    const bIds = {
      'opencode-v1': 'ses_B', goose: 'g_B', zed: 'z_B', 'opencode-v2': 'v2_B', crush: 'c_B', hermes: 'h_B',
      'opencowork-next': 'n_B', 'opencowork-legacy': 'l_B',
    }
    for (const [tag, tables] of Object.entries(tablesOf)) {
      const file = families[tag]
      const snapshot = async () => JSON.stringify(Object.keys(tables).map((t) => count(file, `SELECT COUNT(*) FROM ${t}`)))
      const before = await snapshot()
      const backup = path.join(home, 'bak', `${tag}.db`)
      const noop = await dbstore.deleteSessions(file, ['<id-that-does-not-exist>'], { backupPath: backup })
      check(`${tag}：不存在的 id 不改动任何行、仍生成备份`, noop.deleted === 1 && await exists(backup) && await snapshot() === before,
        JSON.stringify([noop, await snapshot(), before]))
      const mainId = aIds[tag][0]
      const backup2 = path.join(home, 'bak', `${tag}-2.db`)
      const del = await dbstore.deleteSessions(file, [mainId], { backupPath: backup2 })
      const sessionTable = Object.keys(tables)[0]
      const sessionKeyCol = tag === 'trae-cn' ? 'session_id' : 'id'
      const remaining = rowsOf(file, `SELECT ${sessionKeyCol} FROM ${sessionTable} ORDER BY ${sessionKeyCol}`).map((x) => x[sessionKeyCol])
      check(`${tag}：删除主会话（子会话级联）`, del.deleted === 1 && del.backupPath === backup2 && remaining.join() === bIds[tag],
        JSON.stringify([del, remaining]))
      const afterDelete = await snapshot()
      const emptyRestore = await dbstore.restoreSessions(backup2, file, [])
      check(`${tag}：空数组恢复零项（不退化成全量恢复）`,
        emptyRestore.restored === 0 && emptyRestore.existing === 0 && await snapshot() === afterDelete,
        JSON.stringify(emptyRestore))
      const orphanFree = []
      for (const [table, col] of Object.entries(tables)) {
        if (!col || table === sessionTable) continue
        if (table === 'part') orphanFree.push(count(file, 'SELECT COUNT(*) FROM part WHERE message_id = ?', 'mA') === 0)
        else orphanFree.push(count(file, `SELECT COUNT(*) FROM ${table} WHERE ${col} = ?`, mainId) === 0)
      }
      check(`${tag}：消息 / 附属行一并删除`, orphanFree.every(Boolean), JSON.stringify(orphanFree))
      const restored = await dbstore.restoreSessions(backup2, file, null)
      check(`${tag}：从备份恢复全部缺失会话`, restored.restored === aIds[tag].length && await snapshot() === before,
        JSON.stringify([restored, await snapshot(), before]))
      const again = await dbstore.restoreSessions(backup2, file, null)
      check(`${tag}：重复恢复幂等`, again.restored === 0 && await snapshot() === before)
      const noBackup = await dbstore.deleteSessions(file, [mainId], {})
      check(`${tag}：不带备份路径也能删（result.backupPath = null）`, noBackup.deleted === 1 && noBackup.backupPath === null)
      const exact = await dbstore.restoreSessions(backup2, file, aIds[tag])
      check(`${tag}：按 id 精确恢复（含后代）`, exact.restored === aIds[tag].length && await snapshot() === before, JSON.stringify(exact))
      let missing = ''
      try { await dbstore.restoreSessions(backup2, file, [mainId, 'not-in-backup']) } catch (e) { missing = e.message }
      check(`${tag}：id 不在备份里 → 报错且不改库`, missing.includes('不在该备份') && await snapshot() === before, missing)
      const partial = await dbstore.restoreSessions(backup2, file, [mainId, 'not-in-backup'], { allowMissing: true })
      check(`${tag}：allowMissing 跳过不在备份里的 id`, partial.restored === 0 && partial.existing === 1 && await snapshot() === before,
        JSON.stringify(partial))
      if (tag === 'trae-cn') {
        await dbstore.deleteSessions(file, [mainId], {})
        const keyRestore = await dbstore.restoreSessions(backup2, file, [mainId])
        check(`${tag}：按 session_id 主键精确恢复`, keyRestore.restored === 1 && remaining.join() === mainId,
        JSON.stringify(keyRestore))
      }
      const emptyIds = await dbstore.deleteSessions(file, [], { backupPath: path.join(home, 'bak', 'unused.db') })
      check(`${tag}：空 id 清单不改动任何行、不生成备份`, emptyIds.deleted === 0 && await snapshot() === before
        && !(await exists(path.join(home, 'bak', 'unused.db'))))
    }
    // 列举细节
    const oc = await dbstore.listSessions(families['opencode-v1'])
    check('opencode-v1 字节 = 消息 + 部件、子会话不单列', oc.find((x) => x.id === 'ses_A').bytes > 0
      && oc.find((x) => x.id === 'ses_A').messageCount === 1 && !oc.some((x) => x.id === 'ses_Achild'),
    JSON.stringify(oc.find((x) => x.id === 'ses_A')))
    const zed = await dbstore.listSessions(families.zed)
    check('zed 字节取自 data 列、子线程不单列', zed.find((x) => x.id === 'z_A').bytes === 500 && !zed.some((x) => x.id === 'z_Ac'),
      JSON.stringify(zed))
    check('openCoWork legacy cwd 回退 projects.working_folder',
      (await dbstore.listSessions(families['opencowork-legacy'])).every((x) => x.directory === '/tmp/legacy'))
    const tasks = await dbstore.listSessions(families['zcode-tasks'])
    check('zcode-tasks listSessions', tasks.length === 2 && tasks[0].title === 'A', JSON.stringify(tasks))
    const traeCn = await dbstore.listSessions(families['trae-cn'])
    check('trae-cn listSessions：目录映射/软删除过滤/二级表体积',
      traeCn.length === 1 && traeCn[0].id === 'tc_A' && traeCn[0].directory === '/tmp/trae'
      && traeCn[0].bytes === ('[{"type":"text","text_content":"hi"}]'.length
        + '{"messages":[{"type":"plan_item","plan_item":{"tool_call_info":{"name":"finish","params":{"summary":"done"}}}}]}'.length)
      && traeCn[0].messageCount === 2, JSON.stringify(traeCn))
    {
      const probeFile = path.join(home, 'trae-cn-probe.db')
      await mkFamily('trae-cn-delete', probeFile,
        'CREATE TABLE chat_session (session_id TEXT PRIMARY KEY, project_id TEXT, session_title TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);'
        + ' CREATE TABLE chat_message (id TEXT PRIMARY KEY, session_id TEXT, message_type TEXT, message_role TEXT, message_index INTEGER, created_at INTEGER);'
        + ' CREATE TABLE chat_message_general (id TEXT PRIMARY KEY, content TEXT);'
        + ' CREATE TABLE chat_message_task (id TEXT PRIMARY KEY, content TEXT);'
        + ' CREATE TABLE project (project_id TEXT PRIMARY KEY, absolute_path TEXT)',
        [
          ['INSERT INTO chat_session VALUES (?,?,?,?,?,?)', ['del_A', null, 'A', old, old, null]],
          ['INSERT INTO chat_message VALUES (?,?,?,?,?,?)', ['dm1', 'del_A', 'general', 'user', 0, old]],
          ['INSERT INTO chat_message_general VALUES (?,?)', ['dm1', 'hello']],
        ])
      const del = await dbstore.deleteSessions(probeFile, ['del_A'], {})
      check('trae-cn deleteSessions：按 session_id 删除会话与消息',
        del.deleted === 1
        && count(probeFile, 'SELECT COUNT(*) FROM chat_session') === 0
        && count(probeFile, 'SELECT COUNT(*) FROM chat_message') === 0,
      JSON.stringify(del))
    }
    // 备份
    const bfile = families['opencode-v1']
    const b1 = await dbstore.backupDatabase(bfile, path.join(home, 'bak', 'x.db'))
    const b2 = await dbstore.backupDatabase(bfile, path.join(home, 'bak', 'x.db'))
    check('backupDatabase：VACUUM INTO；目标已存在时原子替换且仍为一致快照', b1.mode === 'vacuum-into' && b2.mode === 'vacuum-into'
      && (await dbstore.detectFamily(path.join(home, 'bak', 'x.db')))?.family === 'opencode-v1')
    {
      const walFile = path.join(home, 'wal-source.db')
      const walBackup = path.join(home, 'bak', 'wal-copy.db')
      const walDb = new DatabaseSync(walFile)
      walDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
      walDb.prepare('INSERT INTO t VALUES (?, ?)').run(1, 'one')
      await dbstore.backupDatabase(walFile, walBackup)
      walDb.prepare('INSERT INTO t VALUES (?, ?)').run(2, 'two')
      await dbstore.backupDatabase(walFile, walBackup)
      walDb.close()
      const walCopy = new DatabaseSync(walBackup, { readOnly: true })
      const walRows = walCopy.prepare('SELECT id FROM t ORDER BY id').all().map((r) => Number(r.id))
      walCopy.close()
      check('backupDatabase：WAL 中已提交数据进入一致备份', walRows.join() === '1,2', JSON.stringify(walRows))
    }
    const bg = await dbstore.backupDatabase(path.join(home, 'garbage.db'), path.join(home, 'bak', 'g.db'))
    let backupFail = ''
    try { await dbstore.backupDatabase(path.join(home, 'nope', 'none.db'), path.join(home, 'bak', 'g2.db')) } catch (e) { backupFail = e.message }
    check('backupDatabase：非库文件回退文件拷贝；源不存在给出原因', bg.mode === 'file-copy' && backupFail.includes('备份失败'),
      `${bg.mode} | ${backupFail}`)
    const lb = await dbstore.listBackups(path.join(home, 'bak'))
    check('listBackups 递归列举 .db/.sqlite', lb.length >= 18 && lb.every((f) => /\.(db|sqlite)$/.test(f)), String(lb.length))
    await fsp.mkdir(path.join(home, 'bak', 'index-backups'), { recursive: true })
    await fsp.writeFile(path.join(home, 'bak', 'index-backups', 'i.db'), 'x')
    await fsp.mkdir(path.join(home, 'bak', 'quarantine'), { recursive: true })
    await fsp.writeFile(path.join(home, 'bak', 'quarantine', 'q.db'), 'x')
    await fsp.writeFile(path.join(home, 'bak', 'notes.txt'), 'x')
    await fsp.symlink(path.join(home, 'bak', 'x.db'), path.join(home, 'bak', 'link.db'))
    check('listBackups 跳过 index-backups / quarantine 目录、符号链接与非库文件',
      (await dbstore.listBackups(path.join(home, 'bak'))).length === lb.length
      && (await dbstore.listBackups(path.join(home, 'bak', 'index-backups'))).length === 0)
    check('listBackups 目录不存在 → 空', (await dbstore.listBackups(path.join(home, 'nodir'))).length === 0)
    // 预检
    await dbstore.preflightDeleteSessions(families['opencode-v1'], ['ses_A'])
    await dbstore.preflightDeleteSessions(families['opencode-v1'], [])
    check('preflightDeleteSessions 可写库通过 / 空 id 直接返回', true)
    let pf = ''
    try { await dbstore.preflightDeleteSessions(path.join(home, 'garbage.db'), ['x']) } catch (e) { pf = e.message }
    check('preflightDeleteSessions 非会话库 → 拒绝', pf.includes('不是可识别的会话库'), pf)
    const ro = path.join(home, 'ro.db')
    await fsp.copyFile(families['opencode-v1'], ro)
    await fsp.chmod(ro, 0o444)
    let pfRo = ''
    try { await dbstore.preflightDeleteSessions(ro, ['ses_A']) } catch (e) { pfRo = e.message }
    await fsp.chmod(ro, 0o644)
    check('preflightDeleteSessions 只读库 → 拒绝', pfRo.includes('只读'), pfRo)
    // 索引同步
    const cline = path.join(home, 'cline.db')
    await newDb(cline, 'CREATE TABLE sessions (session_id TEXT PRIMARY KEY, title TEXT); CREATE TABLE other (x TEXT)',
      [['INSERT INTO sessions VALUES (?,?)', ['c1', 't1']], ['INSERT INTO sessions VALUES (?,?)', ['c2', 't2']]])
    check('preflightClineIndex 通过', (await dbstore.preflightClineIndex(cline)) === true)
    const plain = path.join(home, 'plain.db')
    await newDb(plain, 'CREATE TABLE other (x TEXT)', [])
    check('preflightClineIndex 无索引表 → false', (await dbstore.preflightClineIndex(plain)) === false)
    let pfC = ''
    try { await dbstore.preflightClineIndex(path.join(home, 'garbage.db')) } catch (e) { pfC = e.message }
    check('preflightClineIndex 损坏 → 报错', pfC.includes('无法读取'), pfC)
    const cp = await dbstore.purgeClineIndexRows(cline, ['c1', 'c1', 'c9'], { backupPath: path.join(home, 'bak', 'cline.db') })
    check('purgeClineIndexRows', cp.purged === 1 && count(cline, 'SELECT COUNT(*) FROM sessions') === 1)
    const noSid = path.join(home, 'nosid.db')
    await newDb(noSid, 'CREATE TABLE sessions (id TEXT)', [])
    check('purgeClineIndexRows 空 id / 无 session_id 列 → 0', (await dbstore.purgeClineIndexRows(cline, [])).purged === 0
      && (await dbstore.purgeClineIndexRows(noSid, ['c1'])).purged === 0)
    const cr = await dbstore.restoreClineIndexRows(cline, path.join(home, 'bak', 'cline.db'), ['c1'])
    check('restoreClineIndexRows', cr.restored === 1 && count(cline, 'SELECT COUNT(*) FROM sessions') === 2
      && (await dbstore.restoreClineIndexRows(cline, null, [])).restored === 0)
    // 备份与主库列不一致（应用升级过表结构）：必须按共有列补回，不能因 SELECT * 失败。
    const clineDriftBak = path.join(home, 'bak', 'cline-drift.db')
    const clineDrift = path.join(home, 'cline-drift.db')
    await newDb(clineDriftBak, 'CREATE TABLE sessions (session_id TEXT PRIMARY KEY, title TEXT, extra TEXT)',
      [['INSERT INTO sessions VALUES (?,?,?)', ['c1', 't1', 'x']]])
    await newDb(clineDrift, 'CREATE TABLE sessions (session_id TEXT PRIMARY KEY, title TEXT)',
      [['INSERT INTO sessions VALUES (?,?)', ['c2', 't2']]])
    const cdr = await dbstore.restoreClineIndexRows(clineDrift, clineDriftBak, ['c1'])
    check('restoreClineIndexRows：备份与主库列不一致时按共有列补回',
      cdr.restored === 1 && count(clineDrift, "SELECT COUNT(*) FROM sessions WHERE session_id = 'c1' AND title = 't1'") === 1,
      JSON.stringify(cdr))
    // 应用在清理之后重新写入了同 id 行：恢复不能覆盖应用的新数据。
    const clineNewBak = path.join(home, 'bak', 'cline-new.db')
    const clineNew = path.join(home, 'cline-new.db')
    await newDb(clineNewBak, 'CREATE TABLE sessions (session_id TEXT PRIMARY KEY, title TEXT)',
      [['INSERT INTO sessions VALUES (?,?)', ['c1', '旧标题']]])
    await newDb(clineNew, 'CREATE TABLE sessions (session_id TEXT PRIMARY KEY, title TEXT)',
      [['INSERT INTO sessions VALUES (?,?)', ['c1', '应用新标题']]])
    const cnew = await dbstore.restoreClineIndexRows(clineNew, clineNewBak, ['c1'])
    check('restoreClineIndexRows：不覆盖应用在清理后新写入的同 id 行',
      cnew.restored === 0 && rowsOf(clineNew, "SELECT title FROM sessions WHERE session_id = 'c1'")[0]?.title === '应用新标题',
      JSON.stringify(cnew))
    const idx = path.join(home, 'index.jsonl')
    await fsp.writeFile(idx, `${JSON.stringify({ id: 'a', thread_name: 'A' })}\nnot json\n${JSON.stringify({ id: 'b', thread_name: 'B' })}\n`)
    const pc = await dbstore.purgeCodexIndexEntries(idx, ['a'], { backupPath: path.join(home, 'bak', 'idx.jsonl') })
    check('purgeCodexIndexEntries：删目标、保留无关与坏行、先备份',
      pc.purged === 1 && (await fsp.readFile(idx, 'utf8')) === `not json\n${JSON.stringify({ id: 'b', thread_name: 'B' })}\n`
      && (await fsp.readFile(path.join(home, 'bak', 'idx.jsonl'), 'utf8')).includes('"id":"a"'), await fsp.readFile(idx, 'utf8'))
    const idx2 = path.join(home, 'index2.jsonl')
    await fsp.writeFile(idx2, JSON.stringify({ id: 'a' }) + '\n' + JSON.stringify({ id: 'b' }) + '\n')
    check('purgeCodexIndexEntries 全部清掉 → 空文件', (await dbstore.purgeCodexIndexEntries(idx2, ['a', 'b'])).purged === 2
      && (await fsp.stat(idx2)).size === 0)
    check('purgeCodexIndexEntries 空 keys / 文件不存在 → 0', (await dbstore.purgeCodexIndexEntries(idx, [])).purged === 0
      && (await dbstore.purgeCodexIndexEntries(path.join(home, 'nope.jsonl'), ['a'])).purged === 0)
    const cont = path.join(home, 'sessions.json')
    await fsp.writeFile(cont, '\uFEFF' + JSON.stringify([{ sessionId: 'a', title: 'A' }, { sessionId: 'b' }, { nope: 1 }, 'str']))
    const pcont = await dbstore.purgeContinueIndexEntries(cont, ['a'])
    check('purgeContinueIndexEntries', pcont.purged === 1 && JSON.parse(await fsp.readFile(cont, 'utf8')).length === 3)
    check('purgeContinueIndexEntries 非数组 / 无匹配 → 0', (await dbstore.purgeContinueIndexEntries(idx2, ['a'])).purged === 0
      && (await dbstore.purgeContinueIndexEntries(cont, ['zz'])).purged === 0)
    const ocIdx = path.join(home, 'oc.json')
    await fsp.writeFile(ocIdx, JSON.stringify({ a: { sessionId: 'a' }, b: { sessionId: 'b' } }))
    check('purgeOpenClawIndexEntries', (await dbstore.purgeOpenClawIndexEntries(ocIdx, ['a'])).purged === 1
      && Object.keys(JSON.parse(await fsp.readFile(ocIdx, 'utf8'))).join() === 'b'
      && (await dbstore.purgeOpenClawIndexEntries(ocIdx, ['zz'])).purged === 0
      && (await dbstore.purgeOpenClawIndexEntries(cont, ['a'])).purged === 0)
    // 读-改-写期间 agent 往索引里追加了条目：必须基于最新内容重算，不能把新条目覆盖掉
    {
      const race = path.join(home, 'race.jsonl')
      await fsp.writeFile(race, `${JSON.stringify({ id: 'old', thread_name: '要清理的' })}\n${JSON.stringify({ id: 'keep', thread_name: '保留' })}\n`)
      const realReadFile = fsp.readFile
      let reads = 0
      fsp.readFile = async function (file, ...rest) {
        const text = await realReadFile.call(fsp, file, ...rest)
        // 第一次读完（即计算期间）模拟 agent 追加一条新会话
        if (file === race && reads++ === 0) await fsp.appendFile(race, `${JSON.stringify({ id: 'new', thread_name: '并发追加的新会话' })}\n`)
        return text
      }
      let outcome = null
      try { outcome = await dbstore.purgeCodexIndexEntries(race, ['old']) } finally { fsp.readFile = realReadFile }
      const after = (await fsp.readFile(race, 'utf8')).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l).id)
      check('索引改写的并发保护：读与写之间被追加的条目不丢失', outcome?.purged === 1 && after.join() === 'keep,new',
        JSON.stringify([outcome, after]))
    }
    const wb = path.join(home, 'wb.db')
    await newDb(wb, 'CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT);'
      + ' CREATE TABLE session_usage (session_id TEXT, used INTEGER); CREATE TABLE unrelated (x TEXT)',
    [['INSERT INTO sessions VALUES (?,?)', ['w1', 't']], ['INSERT INTO sessions VALUES (?,?)', ['w2', 't2']],
      ['INSERT INTO session_usage VALUES (?,?)', ['w1', 1]], ['INSERT INTO unrelated VALUES (?)', ['w1']]])
    const pw = await dbstore.purgeWorkbuddyIndexRows(wb, ['w1'], { backupPath: path.join(home, 'bak', 'wb.db') })
    // 此前这个函数第一行就是 new Set(...).filter(...)（Set 没有 filter）：自诞生起每次
    // 都抛 TypeError，被降级成一条"索引同步失败"的警告吞掉——没有任何测试执行过它。
    check('purgeWorkbuddyIndexRows：sessions 按主键 id、附属表按 session_id、无关表不动',
      pw.purged === 2 && rowsOf(wb, 'SELECT id FROM sessions').map((x) => x.id).join() === 'w2'
      && count(wb, 'SELECT COUNT(*) FROM session_usage') === 0 && count(wb, 'SELECT COUNT(*) FROM unrelated') === 1, JSON.stringify(pw))
    check('purgeWorkbuddyIndexRows 空 id → 0', (await dbstore.purgeWorkbuddyIndexRows(wb, [])).purged === 0)
    // ZCode 任务台账：删除 + 撤销
    const tasksFile = families['zcode-tasks']
    const tasksBackup = path.join(home, 'bak', 'tasks.sqlite')
    const dt = await dbstore.deleteZcodeTasks(tasksFile, ['t_A'], { backupPath: tasksBackup })
    check('deleteZcodeTasks：任务行 + 引用行删除', dt.deleted === 1 && dt.family === 'zcode-tasks' && dt.dbFile === tasksFile
      && count(tasksFile, 'SELECT COUNT(*) FROM tasks') === 1 && count(tasksFile, 'SELECT COUNT(*) FROM task_group_members') === 0,
    JSON.stringify(dt))
    const rt = await dbstore.restoreZcodeTaskRows(tasksFile, tasksBackup, ['t_A'])
    check('restoreZcodeTaskRows：任务行 + 引用行补回、重复执行不产生重复行',
      rt >= 2 && count(tasksFile, 'SELECT COUNT(*) FROM tasks') === 2 && count(tasksFile, 'SELECT COUNT(*) FROM task_group_members') === 1
      && (await dbstore.restoreZcodeTaskRows(tasksFile, tasksBackup, ['t_A'])) === 0, String(rt))
    // 应用已给该任务重建了记录（与备份里的不同）→ 这张表保持不动，不追加旧记录
    const other = path.join(home, 'tasks-other.sqlite')
    await newDb(other, 'CREATE TABLE tasks (task_id TEXT PRIMARY KEY, deleted INTEGER); CREATE TABLE task_group_members (group_id TEXT, task_id TEXT)',
      [['INSERT INTO tasks VALUES (?,?)', ['t_A', 0]], ['INSERT INTO task_group_members VALUES (?,?)', ['g2', 't_A']]])
    check('restoreZcodeTaskRows：应用已重建记录的表保持不动',
      (await dbstore.restoreZcodeTaskRows(other, tasksBackup, ['t_A'])) === 0
      && rowsOf(other, 'SELECT group_id FROM task_group_members').map((x) => x.group_id).join() === 'g2'
      && count(other, 'SELECT COUNT(*) FROM tasks') === 1)
    // 主库缺引用表（应用升级 / 重建过）：ATTACH 里的同名表不能让结构探测误判，
    // tasks 行本体必须照常补回，不能整批回滚。
    const tasksNoRef = path.join(home, 'tasks-no-ref.sqlite')
    await newDb(tasksNoRef, 'CREATE TABLE tasks (task_id TEXT PRIMARY KEY, deleted INTEGER)',
      [['INSERT INTO tasks VALUES (?,?)', ['t_B', 0]]])
    let rtNoRef = -1
    let rtNoRefErr = ''
    try {
      rtNoRef = await dbstore.restoreZcodeTaskRows(tasksNoRef, tasksBackup, ['t_A'])
    } catch (e) { rtNoRefErr = e.message }
    check('restoreZcodeTaskRows：主库缺引用表时只补回存在的表',
      rtNoRef === 1 && count(tasksNoRef, 'SELECT COUNT(*) FROM tasks') === 2
        && count(tasksNoRef, "SELECT COUNT(*) FROM tasks WHERE task_id = 't_A'") === 1,
      JSON.stringify({ rtNoRef, rtNoRefErr }))
    check('restoreZcodeTaskRows 无备份 / 空 id → 0', (await dbstore.restoreZcodeTaskRows(tasksFile, null, ['t_A'])) === 0
      && (await dbstore.restoreZcodeTaskRows(tasksFile, tasksBackup, [])) === 0)
    // 草稿回收：空 draft-* 目录必须删掉；叫 draft-* 的普通文件必须保留。
    const draftRoot = path.join(home, '.zcode')
    const draftTasks = path.join(draftRoot, 'v2', 'tasks-index.sqlite')
    await fsp.mkdir(path.join(draftRoot, 'workspace', 'draft-empty'), { recursive: true })
    const draftUserFile = path.join(draftRoot, 'workspace', 'draft-user-file')
    await fsp.writeFile(draftUserFile, 'user data')
    await fsp.mkdir(path.dirname(draftTasks), { recursive: true })
    await newDb(draftTasks,
      'CREATE TABLE tasks (task_id TEXT PRIMARY KEY, deleted INTEGER, workspace_path TEXT, title TEXT);'
      + ' CREATE TABLE task_purge (task_id TEXT)',
      [
        ['INSERT INTO tasks VALUES (?,?,?,?)', ['t_empty', 0, path.join(draftRoot, 'workspace', 'draft-empty'), 'empty']],
        ['INSERT INTO tasks VALUES (?,?,?,?)', ['t_file', 0, draftUserFile, 'file']],
      ])
    const draftDelete = await dbstore.deleteZcodeTasks(draftTasks, ['t_empty', 't_file'], {})
    check('deleteZcodeTasks：空草稿目录被删除、同名普通文件保留',
      draftDelete.draftsRemoved === 1
      && !(await exists(path.join(draftRoot, 'workspace', 'draft-empty')))
      && await exists(draftUserFile)
      && count(draftTasks, 'SELECT COUNT(*) FROM tasks') === 0,
    JSON.stringify(draftDelete))
    let famErr = ''
    try { await dbstore.restoreSessions(tasksBackup, tasksFile, null) } catch (e) { famErr = e.message }
    check('restoreSessions 任务台账 → 明确拒绝', famErr.includes('任务台账'), famErr)
    let mismatch = ''
    try { await dbstore.restoreSessions(path.join(home, 'bak', 'goose-2.db'), families['opencode-v1'], null) } catch (e) { mismatch = e.message }
    check('restoreSessions 家族不一致 → 拒绝', mismatch.includes('家族不一致'), mismatch)
    let noLive = ''
    try { await dbstore.restoreSessions(path.join(home, 'bak', 'goose-2.db'), path.join(home, 'nope.db'), null) } catch (e) { noLive = e.message }
    check('restoreSessions 主库不存在 → 报错', noLive.includes('主库不存在'), noLive)
    let notDb = ''
    try { await dbstore.restoreSessions(path.join(home, 'garbage.db'), families.goose, null) } catch (e) { notDb = e.message }
    check('restoreSessions 备份不可识别 → 报错', notDb.includes('不是可识别'), notDb)
  }

  // ── quarantine / migrate ───────────────────────────────────────────────────
  console.log('\n[quarantine / migrate]')
  {
    const home = await mk('q')
    const root = path.join(home, '.claude', 'projects', 'p')
    const a = path.join(root, 'a.jsonl')
    const b = path.join(root, 'b.jsonl')
    const dir = path.join(root, 'd')
    await fsp.mkdir(dir, { recursive: true })
    await fsp.writeFile(a, 'A')
    await fsp.writeFile(b, 'B')
    await fsp.writeFile(path.join(dir, 'x.jsonl'), 'X')
    const describe = (primary, id, isDir = false) => ({
      kind: 'session', role: 'main', paths: [primary], primary, root, isDir, source: 'claude', sourceLabel: 'Claude Code', sizeBytes: 1, id,
    })
    let msg = ''
    try { await quarantine.quarantineArtifacts([describe(a, 'a')], { home, platform: 'darwin', mode: 'bogus' }) } catch (e) { msg = e.message }
    check('quarantineArtifacts 未知模式', msg.includes('未知清理模式'), msg)
    msg = ''
    try { await quarantine.quarantineArtifacts([{ ...describe(a, 'a'), kind: 'db' }], { home, platform: 'darwin' }) } catch (e) { msg = e.message }
    check('quarantineArtifacts 拒绝共享库（非整库可清理）', msg.includes('只报告'), msg)
    msg = ''
    try { await quarantine.quarantineArtifacts([{ kind: 'session' }], { home, platform: 'darwin' }) } catch (e) { msg = e.message }
    check('quarantineArtifacts 不带 paths → 报错', msg.includes('可操作路径'), msg)
    const result = await quarantine.quarantineArtifacts([describe(a, 'a'), describe(dir, 'd', true)], {
      home, platform: 'darwin', mode: 'quarantine', onProgress: () => {},
    })
    check('quarantineArtifacts：文件与目录移入隔离区', Boolean(result.batchId) && result.manifest.items.length === 2
      && !(await exists(a)) && !(await exists(dir)) && await exists(result.manifestPath))
    const batchDir = result.dir
    const batches = await quarantine.listBatches({ home, platform: 'darwin' })
    check('listBatches', batches.length === 1 && batches[0].items.length === 2 && batches[0].items[0].id === 'a')
    const fileHome = path.join(home, 'not-a-dir')
    await fsp.writeFile(fileHome, 'x')
    check('listBatches 隔离区不存在 / home 是文件 → 空', (await quarantine.listBatches({ home: await mk('noq'), platform: 'darwin' })).length === 0
      && (await quarantine.listBatches({ home: fileHome, platform: 'darwin' })).length === 0)
    // 清单归一：手改过 / 早期版本写出的清单缺字段
    const brokenId = '2026-01-01T00-00-00-000Z-broken'
    const brokenDir = path.join(home, '.agent-session-cleaner', 'quarantine', brokenId)
    await fsp.mkdir(brokenDir, { recursive: true })
    await fsp.writeFile(path.join(brokenDir, 'manifest.json'), JSON.stringify({
      items: [{ primary: '/x/y.jsonl' }, { nope: true }, { primary: '/z.jsonl', id: 'keep-me', sizeBytes: 'bad', paths: 'oops' }],
    }))
    const normalized = (await quarantine.listBatches({ home, platform: 'darwin' })).find((x) => x.batchId === brokenId)
    check('listBatches：缺字段的清单被归一（而不是让整份列表解码失败）',
      Boolean(normalized) && normalized.items.length === 2 && normalized.items[0].id.length === 12 && normalized.items[0].sizeBytes === 0
      && normalized.items[1].id === 'keep-me' && normalized.items[1].sizeBytes === 0 && Array.isArray(normalized.items[1].paths)
      && normalized.mode === 'quarantine' && typeof normalized.createdAt === 'string', JSON.stringify(normalized))
    await fsp.rm(brokenDir, { recursive: true, force: true })
    // 按条 / 按批次恢复
    const r1 = await quarantine.restoreArtifacts({ home, platform: 'darwin', itemId: 'a' })
    check('restoreArtifacts 按条', r1.length === 1 && r1[0].restored && await exists(a))
    const r1again = await quarantine.restoreArtifacts({ home, platform: 'darwin', itemId: 'a' })
    check('restoreArtifacts 已恢复 → skipped', r1again[0].skipped === true)
    const r2 = await quarantine.restoreArtifacts({ home, platform: 'darwin', batchId: result.batchId })
    check('restoreArtifacts 按批次（剩余条目）', r2.length === 2 && r2.filter((x) => x.restored).length === 1
      && await exists(path.join(dir, 'x.jsonl')))
    // 幽灵条目 + 同批好条目：逐条恢复，失败如实返回、不拖累其余条目
    const result2 = await quarantine.quarantineArtifacts([describe(a, 'a'), describe(b, 'b')], { home, platform: 'darwin' })
    for (const item of result2.manifest.items) if (item.id === 'b') await fsp.rm(item.paths[0].to)
    const r3 = await quarantine.restoreArtifacts({ home, platform: 'darwin', batchId: result2.batchId })
    check('restoreArtifacts：一个条目的副本缺失不拖累其余条目', r3.length === 2 && r3.find((x) => x.item.id === 'a').restored === true
      && r3.find((x) => x.item.id === 'b').failed === true && r3.find((x) => x.item.id === 'b').error.includes('隔离区文件缺失')
      && await exists(a), JSON.stringify(r3))
    const r4 = await quarantine.restoreArtifacts({ home, platform: 'darwin', batchId: result2.batchId })
    check('restoreArtifacts：全都没恢复成也只返回失败项',
      r4.length === 2 && r4.filter((x) => x.skipped).length === 1 && r4.filter((x) => x.failed).length === 1)
    // 清单不能被当成任意路径搬运指令：to 经 symlink 逃逸、from 在源根外都必须拒绝。
    {
      const h = await mk('tamper-to')
      const srcRoot = path.join(h, '.claude', 'projects', 'p')
      const srcFile = path.join(srcRoot, 's.jsonl')
      await fsp.mkdir(srcRoot, { recursive: true })
      await fsp.writeFile(srcFile, 's')
      const q = await quarantine.quarantineArtifacts([{ kind: 'session', role: 'main', paths: [srcFile], primary: srcFile, root: srcRoot, source: 'claude', sizeBytes: 1, id: 's' }], { home: h, platform: 'darwin' })
      const outside = path.join(await mk('tamper-outside'), 'victim')
      await fsp.writeFile(outside, 'outside')
      const link = path.join(q.dir, 'data', 'evil-link')
      await fsp.symlink(outside, link)
      const doc = JSON.parse(await fsp.readFile(q.manifestPath, 'utf8'))
      doc.items[0].paths[0].to = link
      await fsp.writeFile(q.manifestPath, JSON.stringify(doc))
      const badTo = await quarantine.restoreArtifacts({ home: h, platform: 'darwin', batchId: q.batchId })
      check('restoreArtifacts 拒绝经 symlink 逃逸的隔离副本',
        badTo[0].failed === true && /逃逸|符号链接/.test(badTo[0].error) && await exists(outside),
        JSON.stringify(badTo[0]))
    }
    {
      const h = await mk('tamper-from')
      const srcRoot = path.join(h, '.claude', 'projects', 'p')
      const srcFile = path.join(srcRoot, 's.jsonl')
      await fsp.mkdir(srcRoot, { recursive: true })
      await fsp.writeFile(srcFile, 's')
      const q = await quarantine.quarantineArtifacts([{ kind: 'session', role: 'main', paths: [srcFile], primary: srcFile, root: srcRoot, source: 'claude', sizeBytes: 1, id: 's' }], { home: h, platform: 'darwin' })
      const outside = path.join(await mk('tamper-victim'), 'victim')
      await fsp.writeFile(outside, 'outside')
      const doc = JSON.parse(await fsp.readFile(q.manifestPath, 'utf8'))
      doc.items[0].paths[0].from = outside
      await fsp.writeFile(q.manifestPath, JSON.stringify(doc))
      const badFrom = await quarantine.restoreArtifacts({ home: h, platform: 'darwin', batchId: q.batchId })
      check('restoreArtifacts 拒绝源根外的 from 路径',
        badFrom[0].failed === true && /安全根内/.test(badFrom[0].error) && await exists(outside),
        JSON.stringify(badFrom[0]))
    }
    let nf = ''
    try { await quarantine.restoreArtifacts({ home, platform: 'darwin', itemId: 'nope' }) } catch (e) { nf = e.message }
    let nb = ''
    try { await quarantine.restoreArtifacts({ home, platform: 'darwin', batchId: 'nope' }) } catch (e) { nb = e.message }
    check('restoreArtifacts 找不到条目 / 批次 → 报错', nf.includes('找不到隔离项') && nb.includes('找不到批次'), `${nf} | ${nb}`)
    check('restoreArtifacts --items 命中 → 恢复', await (async () => {
      const h2 = await mk('items')
      const f = path.join(h2, 'sess.jsonl')
      await fsp.writeFile(f, 'I')
      const art2 = { kind: 'session', role: 'main', paths: [f], primary: f, root: h2, source: 'claude', sizeBytes: 1, id: 'only' }
      await quarantine.quarantineArtifacts([art2], { home: h2, platform: 'darwin' })
      const r = await quarantine.restoreArtifacts({ home: h2, platform: 'darwin', itemIds: ['only'] })
      return r.length === 1 && r[0].restored && await exists(f)
    })())
    check('restoreArtifacts 没有任何批次 → 报错', await (async () => {
      try { await quarantine.restoreArtifacts({ home: await mk('empty'), platform: 'darwin' }) } catch (e) { return e.message.includes('没有可恢复的隔离批次') }
      return false
    })())
    // purge：预览 / 按条（含幽灵条目）/ 批次
    const preview = await quarantine.purgeQuarantine({ home, platform: 'darwin', all: true, dryRun: true })
    check('purgeQuarantine 预览：不删除、removed=0、字节不含已恢复与幽灵副本',
      preview.dryRun === true && preview.removed === 0 && preview.batches.length === 2 && preview.bytes === 0 && preview.removedItems === 0,
      JSON.stringify({ n: preview.batches.length, bytes: preview.bytes, items: preview.removedItems }))
    const ghost = (await quarantine.listBatches({ home, platform: 'darwin' }))
      .find((x) => x.batchId === result2.batchId).items.find((i) => i.id === 'b')
    const pg = await quarantine.purgeQuarantine({ home, platform: 'darwin', itemIds: [ghost.id], dryRun: true })
    check('purgeQuarantine 按条预览', pg.dryRun === true && pg.removedItems === 1 && pg.bytes === 0)
    const pgReal = await quarantine.purgeQuarantine({ home, platform: 'darwin', itemIds: [ghost.id], dryRun: false })
    check('purgeQuarantine 按条删除幽灵条目', pgReal.removedItems === 1 && pgReal.bytes === 0
      && (await quarantine.listBatches({ home, platform: 'darwin' })).find((x) => x.batchId === result2.batchId).items.length === 1,
      JSON.stringify(pgReal))
    const none = await quarantine.purgeQuarantine({ home, platform: 'darwin', olderThanDays: 30, dryRun: false })
    check('purgeQuarantine 未到期不删', none.removed === 0 && (await quarantine.listBatches({ home, platform: 'darwin' })).length === 2)
    const all = await quarantine.purgeQuarantine({ home, platform: 'darwin', all: true, dryRun: false })
    check('purgeQuarantine 全部删除', all.removed === 2 && all.removedItems === 0
      && (await quarantine.listBatches({ home, platform: 'darwin' })).length === 0 && !(await exists(batchDir)))
    check('purgeQuarantine 无内容', (await quarantine.purgeQuarantine({ home, platform: 'darwin', all: true, dryRun: false })).removed === 0)

    let nested = ''
    try { migrate.assertMovable('/a/b', '/a/b/c') } catch (e) { nested = e.message }
    let nestedUp = ''
    try { migrate.assertMovable('/a/b/c', '/a/b') } catch (e) { nestedUp = e.message }
    migrate.assertMovable('/a/b', '/a/b')
    migrate.assertMovable('/a/b', '/c')
    check('assertMovable', nested.includes('互相嵌套') && nestedUp.includes('互相嵌套'))
    const src = path.join(home, 'from')
    const dest = path.join(home, 'to')
    await fsp.mkdir(path.join(src, 'batch-1'), { recursive: true })
    await fsp.writeFile(path.join(src, 'a.txt'), 'A')
    await fsp.writeFile(path.join(src, 'log.jsonl'), 'L')
    await fsp.mkdir(dest)
    await fsp.writeFile(path.join(dest, 'log.jsonl'), 'EXISTING')
    const mv = await migrate.moveDirContents(src, dest)
    check('moveDirContents：重名项不覆盖并如实报告', mv.moved === 2 && mv.conflicts.join() === 'log.jsonl' && mv.failed.length === 0
      && await exists(path.join(dest, 'a.txt')) && await exists(path.join(src, 'log.jsonl'))
      && (await fsp.readFile(path.join(dest, 'log.jsonl'), 'utf8')) === 'EXISTING', JSON.stringify(mv))
    check('moveDirContents 同目录 / 源不存在', (await migrate.moveDirContents('/same', '/same')).moved === 0
      && (await migrate.moveDirContents(path.join(home, 'nope'), dest)).moved === 0)
    const oldQ = path.join(home, 'oldq')
    const newQ = path.join(home, 'newq')
    for (const name of ['b1', 'b2', 'b3']) await fsp.mkdir(path.join(oldQ, name), { recursive: true })
    await fsp.writeFile(path.join(oldQ, 'b1', 'manifest.json'), JSON.stringify({
      items: [{ paths: [{ from: '/x/a.jsonl', to: path.join(oldQ, 'b1', 'data', 'a.jsonl') }, { to: 'C:\\old\\x' }] }],
    }))
    await fsp.writeFile(path.join(oldQ, 'b2', 'manifest.json'),
      JSON.stringify({ items: [{ paths: [{ to: path.join(oldQ, 'b2', 'data', 'b.jsonl') }] }] }))
    await fsp.writeFile(path.join(oldQ, 'b3', 'manifest.json'), '{broken')
    const rw = await migrate.rewriteQuarantineManifests(oldQ, oldQ, newQ)
    const b1 = JSON.parse(await fsp.readFile(path.join(oldQ, 'b1', 'manifest.json'), 'utf8'))
    check('rewriteQuarantineManifests：改写旧前缀、其他路径不动、坏清单跳过',
      rw.rewritten === 2 && rw.failed.length === 0 && b1.items[0].paths[0].to === path.join(newQ, 'b1', 'data', 'a.jsonl')
      && b1.items[0].paths[1].to === 'C:\\old\\x', JSON.stringify(rw))
    check('rewriteQuarantineManifests 目录不存在 → 0', (await migrate.rewriteQuarantineManifests(path.join(home, 'nope'), '/a', '/b')).rewritten === 0)
  }
} finally {
  process.env.HOME = realHome
  // 守卫目录留到最后：先核对它仍是空的，再清掉。
  for (const dir of createdDirs) {
    if (dir !== guardHome) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

// ── 覆盖守卫：每个导出都必须在本文件里以 <模块别名>.<导出名> 的形式被引用 ────────
// 整词匹配：此前用 includes，`readZstdJsonlHead` 会被 `readZstdJsonlHeadTail` 的引用
// 顺带"覆盖"——名字互为前缀的导出，后加的那个从没被调用过也能过守卫。
const source = await fsp.readFile(fileURLToPath(import.meta.url), 'utf8')
for (const [alias, mod] of Object.entries(MODULES)) {
  const unreferenced = Object.keys(mod).filter((key) => (
    !new RegExp(`${alias}\\.${key}(?![\\w$])`).test(source)
  ))
  check(`${alias}.mjs 的导出全部被覆盖`, unreferenced.length === 0, unreferenced.join(', '))
}
const guardLeak = (await fsp.readdir(guardHome)).length > 0
await fsp.rm(guardHome, { recursive: true, force: true }).catch(() => {})
check('没有调用落到默认 HOME（守卫目录保持为空）', !guardLeak)

console.log(`\n通过 ${passed} · 失败 ${failures.length}`)
for (const f of failures) console.log('  ✗', f)
if (failures.length) process.exit(1)
console.log('模块 API 冒烟全部通过 ✓')
