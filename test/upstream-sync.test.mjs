// 上游 dsh-chat-import 0.26.5–0.26.10 同步：Codex 压缩归档 + 三个新来源 + TeleAgent 路径三级链
// + Trae CN 加密库（上游 0.26.10 单列 trae-cn 来源，我们的 trae 来源按清理场景收成超集）。
// 规则逐条对应上游 changelog，与 path-audit.test.mjs 同风格。

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createSources } from '../src/registry.mjs'
import { scan } from '../src/scan.mjs'
import { buildInventory } from '../src/inventory.mjs'

const ZSTD_OK = typeof zlib.zstdCompressSync === 'function'

async function makeWinHome() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-up-'))
  const env = {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  }
  return { home, env }
}

// ---- Codex 压缩归档（上游 0.26.6）----

test('codex: .jsonl.zst 压缩归档被发现且 sessionId 归一为 uuid', async () => {
  if (!ZSTD_OK) return // 老.Node 无内置 zstd 编解码：跳过（生产端同样降级为直接认领）
  const { home, env } = await makeWinHome()
  const sessions = path.join(home, '.codex', 'sessions', '2026', '11', '18')
  await fsp.mkdir(sessions, { recursive: true })
  const uuid = '01a1e9d0-02aa-7722-89b4-b55248c60bcc'
  const jsonl = '{"type":"session_meta","payload":{"id":"' + uuid + '"}}\n{"type":"user"}\n'
  await fsp.writeFile(path.join(sessions, 'rollout-2026-11-18T10-00-00-' + uuid + '.jsonl.zst'),
    zlib.zstdCompressSync(Buffer.from(jsonl, 'utf8')))

  const result = await scan({ home, platform: 'win32', env, all: true, includeIndexed: true })
  const codex = result.artifacts.filter((a) => a.source === 'codex')
  assert.equal(codex.length, 1, 'compressed rollout discovered')
  assert.equal(codex[0].sessionId, uuid, 'sessionId normalized to plain uuid')
  assert.equal(codex[0].compressed, true)

  const inv = await buildInventory(result)
  const item = inv.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts)).find((a) => a.source === 'codex')
  assert.ok(item, 'codex item in inventory')
  assert.equal(item.selectable, true, 'compressed rollout selectable with includeIndexed')
  assert.ok((item.flags || []).includes('压缩归档'), 'flagged as compressed archive')
})

test('codex: 明文与压缩归档并存时只保留较新的一份', async () => {
  if (!ZSTD_OK) return
  const { home, env } = await makeWinHome()
  const sessions = path.join(home, '.codex', 'sessions')
  await fsp.mkdir(sessions, { recursive: true })
  const uuid = 'dddddddd-1111-2222-3333-444444444444'
  const jsonl = '{"type":"session_meta","payload":{"id":"' + uuid + '"}}\n'
  const plain = path.join(sessions, 'rollout-old-' + uuid + '.jsonl')
  const zst = path.join(sessions, 'rollout-new-' + uuid + '.jsonl.zst')
  await fsp.writeFile(plain, jsonl)
  await fsp.writeFile(zst, zlib.zstdCompressSync(Buffer.from(jsonl, 'utf8')))
  // 压缩版更新
  const now = new Date()
  await fsp.utimes(plain, new Date(now - 86_400_000), new Date(now - 86_400_000))
  await fsp.utimes(zst, now, now)

  const result = await scan({ home, platform: 'win32', env, all: true, includeIndexed: true })
  const codex = result.artifacts.filter((a) => a.source === 'codex')
  assert.equal(codex.length, 1, 'plain vs zst for the same uuid collapses to one artifact')
  assert.equal(path.basename(codex[0].primary), path.basename(zst), 'the newer (zst) one wins')
})

test('codex: 压缩归档里的 subagent rollout 仍被跳过', async () => {
  if (!ZSTD_OK) return
  const { home, env } = await makeWinHome()
  const sessions = path.join(home, '.codex', 'sessions')
  await fsp.mkdir(sessions, { recursive: true })
  const jsonl = '{"type":"session_meta","payload":{"id":"sub","thread_source":"subagent"}}\n'
  await fsp.writeFile(path.join(sessions, 'rollout-sub.jsonl.zst'),
    zlib.zstdCompressSync(Buffer.from(jsonl, 'utf8')))
  const result = await scan({ home, platform: 'win32', env, all: true, includeIndexed: true })
  assert.ok(!result.artifacts.some((a) => a.source === 'codex'), 'subagent zst skipped')
})

// ---- jcode（上游 0.26.8）----

test('jcode: session_*.json 被发现，bak/coord/req 被排除', async () => {
  const { home, env } = await makeWinHome()
  const sessions = path.join(home, '.jcode', 'sessions')
  await fsp.mkdir(sessions, { recursive: true })
  await fsp.writeFile(path.join(sessions, 'session_abc.json'), '{"title":"JCode 会话","messages":[]}')
  await fsp.writeFile(path.join(sessions, 'session_abc.json.bak'), '{}')
  await fsp.writeFile(path.join(sessions, 'coord.json'), '{}')
  await fsp.writeFile(path.join(sessions, 'req.json'), '{}')

  const result = await scan({ home, platform: 'win32', env, all: true })
  const names = result.artifacts.filter((a) => a.source === 'jcode').map((a) => path.basename(a.primary))
  assert.deepEqual(names, ['session_abc.json'])
})

test('jcode: 大快照超过读取上限时按文件名认领（截断头部解析必然失败）', async () => {
  const { home, env } = await makeWinHome()
  const sessions = path.join(home, '.jcode', 'sessions')
  await fsp.mkdir(sessions, { recursive: true })
  // 100KB 合法 JSON 快照（超过 64KB 头部读取上限）
  const big = { title: '大快照', messages: [], pad: 'x'.repeat(100 * 1024) }
  await fsp.writeFile(path.join(sessions, 'session_big.json'), JSON.stringify(big))
  await fsp.writeFile(path.join(sessions, 'session_junk.json'), '{ broken')

  const result = await scan({ home, platform: 'win32', env, all: true })
  const jcode = result.artifacts.filter((a) => a.source === 'jcode').map((a) => path.basename(a.primary))
  assert.deepEqual(jcode.sort(), ['session_big.json'], 'big snapshot claimed; broken small one rejected')
})

// ---- Cherry Studio（上游 0.26.8）----

test('cherrystudio: Claude 同构 JSONL 被发现，subagents 转录与噪声文件跳过', async () => {
  const { home, env } = await makeWinHome()
  const projects = path.join(env.APPDATA, 'CherryStudio', 'Data', 'Agents', '.claude', 'projects', 'ws1')
  await fsp.mkdir(path.join(projects, 'sess-1', 'subagents'), { recursive: true })
  await fsp.writeFile(path.join(projects, 'sess-1.jsonl'), '{"sessionId":"sess-1"}\n{"type":"user"}\n')
  await fsp.writeFile(path.join(projects, 'sess-1', 'subagents', 'agent-1.jsonl'), '{"sessionId":"agent-1"}\n')
  await fsp.writeFile(path.join(projects, 'noise.jsonl'), '{"type":"other"}\n')

  const result = await scan({ home, platform: 'win32', env, all: true })
  const cherry = result.artifacts.filter((a) => a.source === 'cherrystudio').map((a) => path.basename(a.primary))
  assert.deepEqual(cherry.sort(), ['sess-1.jsonl'], 'main transcript claimed; subagent + noise skipped')
})

// ---- openCoWork / NextCoWork（上游 0.26.5）----

test('opencowork: 两个 SQLite 库被注册且只报告', async () => {
  const { home, env } = await makeWinHome()
  const oldDb = path.join(home, '.open-cowork', 'data.db')
  const newDb = path.join(home, '.next-cowork', 'data', 'nextcowork.db')
  await fsp.mkdir(path.dirname(oldDb), { recursive: true })
  await fsp.mkdir(path.dirname(newDb), { recursive: true })
  await fsp.writeFile(oldDb, 'not sqlite')
  await fsp.writeFile(newDb, 'not sqlite')

  const result = await scan({ home, platform: 'win32', env, all: true })
  const items = result.artifacts.filter((a) => a.source === 'opencowork')
  assert.equal(items.length, 2, 'both dbs discovered')
  assert.ok(items.every((a) => a.kind === 'db'), 'report-only')
})

test('opencowork / jcode / cherrystudio 均已注册进来源表', () => {
  const { home, env } = makeWinHome()
  const ids = createSources({ platform: 'win32', home, env }).map((s) => s.id)
  for (const id of ['opencowork', 'jcode', 'cherrystudio']) {
    assert.ok(ids.includes(id), id + ' registered')
  }
})

// ---- Trae CN 加密库（上游 0.26.10）----
// 上游 0.26.10 起对 %APPDATA%\<Trae CN|TRAE SOLO CN>\ModularData\ai-agent\database.db
// 单列 trae-cn 来源（SQLCipher v4，只收库本体）。我们的 trae 来源把同一目录收成
// 超集：加密库 + WAL 边车 + snapshot/inbox 会话目录，按「加密库·整库」只报告、
// 不进按会话拆分。
test('trae: ModularData 加密库与 WAL 边车被 trae 来源认领（上游 0.26.10 锚定）', async () => {
  const { home, env } = await makeWinHome()
  const appData = env.APPDATA
  const userRoot = path.join(appData, 'Trae CN', 'User')
  await fsp.mkdir(path.join(userRoot, 'globalStorage'), { recursive: true })
  const agentDir = path.join(appData, 'Trae CN', 'ModularData', 'ai-agent')
  await fsp.mkdir(agentDir, { recursive: true })
  const fakeEncrypted = Buffer.alloc(4096)
  for (let i = 0; i < fakeEncrypted.length; i += 1) fakeEncrypted[i] = (i * 37 + 11) % 256
  await fsp.writeFile(path.join(agentDir, 'database.db'), fakeEncrypted)
  await fsp.writeFile(path.join(agentDir, 'database.db-wal'), fakeEncrypted.subarray(0, 512))

  const result = await scan({ home, platform: 'win32', env, all: true })
  const dbArtifacts = result.artifacts.filter((a) => a.source === 'trae' && a.kind === 'db')
  assert.ok(dbArtifacts.length >= 1, 'encrypted db claimed by trae source')
  const encDb = dbArtifacts.find((a) => a.paths.some((p) => p.endsWith('database.db')))
  assert.ok(encDb, 'database.db discovered')
  assert.ok(encDb.paths.some((p) => p.endsWith('database.db-wal')), 'WAL sidecar claimed together')
})

// ---- TeleAgent 路径三级链（上游 0.26.9）----
// 发现层与导入层共用 $TELEAGENT_HOME > $XDG_DATA_HOME/TeleAgent > ~/.local/share/TeleAgent
// （仅认绝对路径）的解析；单账户库损坏只影响该账户（collectDb 只 stat 不打开库，
// 坏库不会抛错拖垮同目录其他账户）。本软件是发现+清理层，上游 0.26.9 的导入/转换层
// 修复（豆包协议键漂移、V8 反序列化引用表、Codex 信封扫描、opencode V2 缺 model 列）
// 不适用：豆包库只报告大小；opencode V2 列表走 SELECT * + 列探测，缺列天然容忍。
test('teleagent: 三级路径链 XDG_DATA_HOME 中间级（上游 0.26.9）', async () => {
  const { home, env } = await makeWinHome()
  const teleagentOf = (e) =>
    createSources({ platform: 'win32', home, env: { ...env, ...e } })
      .find((s) => s.id === 'teleagent')
  const defaultRoot = home + '\\.local\\share\\TeleAgent\\users'
  // 默认无环境变量 → 数据根默认落点
  assert.deepEqual(teleagentOf({}).roots, [defaultRoot])
  // XDG_DATA_HOME 为绝对路径 → 中间级接管数据根
  assert.deepEqual(
    teleagentOf({ XDG_DATA_HOME: 'D:\\xdg-data' }).roots,
    ['D:\\xdg-data\\TeleAgent\\users'],
  )
  // TELEAGENT_HOME 优先级最高；相对路径 / 空串一律不认
  assert.deepEqual(
    teleagentOf({ TELEAGENT_HOME: 'E:\\ta', XDG_DATA_HOME: 'D:\\xdg-data' }).roots,
    ['E:\\ta\\users'],
  )
  assert.deepEqual(
    teleagentOf({ TELEAGENT_HOME: 'ta-only', XDG_DATA_HOME: './nope' }).roots,
    [defaultRoot],
  )
})
