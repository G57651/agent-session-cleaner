// Windows-side path audit: every fix mirrors a dsh-chat-import detection rule
// that the cleaner was missing (third audit round).

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSources } from '../src/registry.mjs'
import { scan } from '../src/scan.mjs'
import { buildInventory } from '../src/inventory.mjs'

async function makeWinHome() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-win-'))
  const env = {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  }
  return { home, env }
}

test('Claude-3p root (win32) is registered and metadata is report-only', async () => {
  const { home, env } = await makeWinHome()
  const sources = createSources({ platform: 'win32', home, env })
  const claude = sources.find((s) => s.id === 'claude')
  const root = claude.roots.find((r) => r.includes('Claude-3p'))
  assert.ok(root, 'Claude-3p root missing')
  await fsp.mkdir(root, { recursive: true })
  await fsp.writeFile(path.join(root, 'local_1.json'), '{"sessionId":"x"}')
  const artifacts = await claude.collect(root)
  assert.equal(artifacts.length, 1)
  assert.equal(artifacts[0].kind, 'db')
})

test('DSH desktop harness root (win32) only when DSH_HOME unset', async () => {
  const { home, env } = await makeWinHome()
  const dsh = createSources({ platform: 'win32', home, env }).find((s) => s.id === 'dsh')
  assert.ok(dsh.roots.some((r) => r.includes('dsh-desktop')), 'desktop root missing')
  const custom = createSources({
    platform: 'win32',
    home,
    env: { ...env, DSH_HOME: path.join(home, 'custom-dsh') },
  }).find((s) => s.id === 'dsh')
  assert.ok(!custom.roots.some((r) => r.includes('dsh-desktop')), 'desktop root must yield to DSH_HOME')
  assert.ok(custom.roots.includes(path.join(home, 'custom-dsh', 'sessions')))
})

test('reasonix: sidecars/subagents/CLI names filtered, meta sidecar bundled', async () => {
  const { home, env } = await makeWinHome()
  const sessions = path.join(home, '.reasonix', 'sessions')
  await fsp.mkdir(sessions, { recursive: true })
  await fsp.writeFile(path.join(sessions, 'desktop-a.jsonl'), '{}')
  await fsp.writeFile(path.join(sessions, 'desktop-a.jsonl.meta'), '{"topic_title":"T"}')
  await fsp.writeFile(path.join(sessions, 'desktop-a.events.jsonl'), '{}')
  await fsp.writeFile(path.join(sessions, 'random-b.jsonl'), '{}')
  await fsp.writeFile(path.join(sessions, 'subagent-sub-c.jsonl'), '{}')
  const reasonix = createSources({ platform: 'win32', home, env }).find((s) => s.id === 'reasonix')
  const artifacts = await reasonix.collect(sessions)
  assert.deepEqual(artifacts.map((a) => path.basename(a.primary)), ['desktop-a.jsonl'])
  assert.ok(artifacts[0].indexed, '.titles.json is a shared index')
  assert.ok(artifacts[0].paths.some((p) => p.endsWith('.meta')), 'meta sidecar must be bundled')
})

test('pi/omp require a session header', async () => {
  const { home, env } = await makeWinHome()
  const pi = path.join(home, '.pi', 'agent', 'sessions')
  await fsp.mkdir(pi, { recursive: true })
  await fsp.writeFile(path.join(pi, 'good.jsonl'), '{"type":"session","version":1}\n')
  await fsp.writeFile(path.join(pi, 'bad.jsonl'), '{"type":"other"}\n')
  const omp = path.join(home, '.omp', 'agent', 'sessions')
  await fsp.mkdir(omp, { recursive: true })
  await fsp.writeFile(path.join(omp, 'good.jsonl'), '{"type":"session","id":"s1"}\n')
  await fsp.writeFile(path.join(omp, 'bad.jsonl'), '{"type":"noise"}\n')
  const result = await scan({ home, platform: 'win32', env, all: true })
  const names = result.artifacts.map((a) => path.basename(a.primary))
  assert.ok(names.includes('good.jsonl'))
  assert.ok(!names.includes('bad.jsonl'))
  assert.ok(names.filter((n) => n === 'good.jsonl').length === 2) // pi + omp
})

test('hermes: jsonl without session/user/message records is not claimed', async () => {
  const { home, env } = await makeWinHome()
  const hermes = path.join(env.LOCALAPPDATA, 'hermes')
  await fsp.mkdir(hermes, { recursive: true })
  await fsp.writeFile(path.join(hermes, 'good.jsonl'), '{"type":"session","id":"s1"}\n')
  await fsp.writeFile(path.join(hermes, 'bad.jsonl'), '{"type":"noise"}\n')
  const result = await scan({ home, platform: 'win32', env, all: true })
  const names = result.artifacts.filter((a) => a.source === 'hermes').map((a) => path.basename(a.primary))
  assert.ok(names.includes('good.jsonl'))
  assert.ok(!names.includes('bad.jsonl'))
})

test('continue: files without sessionId+history are not claimed', async () => {
  const { home, env } = await makeWinHome()
  const sessions = path.join(home, '.continue', 'sessions')
  await fsp.mkdir(sessions, { recursive: true })
  await fsp.writeFile(path.join(sessions, 'good.json'), '{"sessionId":"s","history":[]}')
  await fsp.writeFile(path.join(sessions, 'bad.json'), '{"foo":1}')
  const result = await scan({ home, platform: 'win32', env, all: true, includeIndexed: true })
  const names = result.artifacts.filter((a) => a.source === 'continue').map((a) => path.basename(a.primary))
  assert.ok(names.includes('good.json'))
  assert.ok(!names.includes('bad.json'))
})

test('trae: direct <User>/state.vscdb is a report-only artifact', async () => {
  const { home, env } = await makeWinHome()
  const user = path.join(env.APPDATA, 'Trae CN', 'User')
  await fsp.mkdir(user, { recursive: true })
  await fsp.writeFile(path.join(user, 'state.vscdb'), 'sqlite')
  const result = await scan({ home, platform: 'win32', env, all: true })
  const artifact = result.artifacts.find((a) => a.source === 'trae')
  assert.ok(artifact, 'trae artifact missing')
  assert.equal(artifact.kind, 'db')
  assert.ok(artifact.primary.endsWith('state.vscdb'))
})

test('doubao: indexeddb dir without leveldb content files is not reported', async () => {
  const { home, env } = await makeWinHome()
  const dbDir = path.join(
    env.LOCALAPPDATA, 'Doubao', 'User Data', 'Default', 'IndexedDB',
    'chrome_doubao-chat_0.indexeddb.leveldb',
  )
  await fsp.mkdir(dbDir, { recursive: true })
  const empty = await scan({ home, platform: 'win32', env, all: true })
  assert.ok(!empty.artifacts.some((a) => a.source === 'doubao'))
  await fsp.writeFile(path.join(dbDir, 'CURRENT'), 'x')
  const withContent = await scan({ home, platform: 'win32', env, all: true })
  assert.ok(withContent.artifacts.some((a) => a.source === 'doubao'))
})

test('codex: requires session_meta; subagent rollouts are skipped', async () => {
  const { home, env } = await makeWinHome()
  const sessions = path.join(home, '.codex', 'sessions', '2026', '01', '01')
  await fsp.mkdir(sessions, { recursive: true })
  await fsp.writeFile(path.join(sessions, 'rollout-1-aaa.jsonl'),
    '{"type":"session_meta","payload":{"id":"s1","cwd":"C:\\\\demo"}}\n' +
    '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}}\n')
  await fsp.writeFile(path.join(sessions, 'rollout-2-bbb.jsonl'),
    '{"type":"session_meta","payload":{"id":"s2","thread_source":"subagent"}}\n')
  await fsp.writeFile(path.join(sessions, 'rollout-3-ccc.jsonl'),
    '{"type":"session_meta"}\n{"type":"response_item","payload":{"type":"message","role":"user"}}\n')
  await fsp.writeFile(path.join(sessions, 'rollout-4-ddd.jsonl'), '{"type":"other"}\n')
  const result = await scan({ home, platform: 'win32', env, all: true, includeIndexed: true })
  const codex = result.artifacts.filter((a) => a.source === 'codex').map((a) => path.basename(a.primary))
  assert.deepEqual(codex, ['rollout-1-aaa.jsonl'])
})

test('claude: transcript must carry its own sessionId in head or tail', async () => {
  const { home, env } = await makeWinHome()
  const project = path.join(home, '.claude', 'projects', 'proj')
  await fsp.mkdir(project, { recursive: true })
  await fsp.writeFile(path.join(project, 'main.jsonl'), '{"sessionId":"main","cwd":"C:\\\\demo"}\n{"type":"user"}\n')
  // fork-style: opens with the parent id, closes with its own (upstream both-ends rule)
  await fsp.writeFile(path.join(project, 'fork.jsonl'), '{"sessionId":"main"}\n{"sessionId":"fork"}\n')
  await fsp.writeFile(path.join(project, 'stray.jsonl'), '{"type":"user","message":{"content":"hi"}}\n')
  const result = await scan({ home, platform: 'win32', env, all: true })
  const claude = result.artifacts.filter((a) => a.source === 'claude').map((a) => path.basename(a.primary))
  assert.ok(claude.includes('main.jsonl'))
  assert.ok(claude.includes('fork.jsonl'))
  assert.ok(!claude.includes('stray.jsonl'))
})

test('dsh: generation is tagged from the log filename (V4+ = dsh4)', async () => {
  const { home, env } = await makeWinHome()
  const s1 = path.join(home, '.dsh', 'sessions', 'ws', 'session-a')
  const s2 = path.join(home, '.dsh', 'sessions', 'ws', 'session-b')
  await fsp.mkdir(s1, { recursive: true })
  await fsp.mkdir(s2, { recursive: true })
  await fsp.writeFile(path.join(s1, 'session.v4.jsonl'), '{}')
  await fsp.writeFile(path.join(s2, 'session.jsonl'), '{}')
  const result = await scan({ home, platform: 'win32', env, all: true })
  const gens = Object.fromEntries(result.artifacts.filter((a) => a.source === 'dsh')
    .map((a) => [path.basename(a.primary), a.generation]))
  assert.equal(gens['session-a'], 'dsh4')
  assert.equal(gens['session-b'], 'dsh')
})

test('inventory filter gates: subagents/indexed/active sessions follow options', async () => {
  const { home, env } = await makeWinHome()
  const proj = path.join(home, '.claude', 'projects', 'proj')
  await fsp.mkdir(proj, { recursive: true })
  await fsp.writeFile(path.join(proj, 'main.jsonl'), '{"sessionId":"main"}\n')
  await fsp.writeFile(path.join(proj, 'agent-sub.jsonl'), '{"sessionId":"main"}\n{"type":"assistant"}\n')
  const codex = path.join(home, '.codex', 'sessions')
  await fsp.mkdir(codex, { recursive: true })
  await fsp.writeFile(path.join(codex, 'rollout-x.jsonl'), '{"type":"session_meta","payload":{"id":"cx"}}\n')
  const hot = path.join(home, '.dsh', 'sessions', 'ws', 'session-hot')
  await fsp.mkdir(hot, { recursive: true })
  await fsp.writeFile(path.join(hot, 'session.v4.jsonl'), '{}')
  await fsp.writeFile(path.join(hot, 'session.lock'), 'lock')

  const base = { home, platform: 'win32', env, all: true }
  const def = await buildInventory(await scan({ ...base }))
  const byKind = (inv) => Object.fromEntries(
    inv.sources.flatMap((s) => s.projects.flatMap((p) => p.artifacts)).map((a) => [a.kind + ':' + a.source, a]),
  )
  const defItems = byKind(def)
  assert.equal(defItems['subagent:claude'].selectable, false, 'subagents excluded by default')
  assert.equal(defItems['db-session:zcode']?.selectable, undefined, 'no zcode fixture here')
  assert.equal(defItems['session:codex'].selectable, false, 'indexed excluded by default')
  assert.equal(defItems['session:dsh'], undefined, 'active sessions hidden by default')
  assert.equal(defItems['session:claude'].selectable, true)

  const gated = await buildInventory(await scan({
    ...base, includeSubagents: true, includeIndexed: true, force: true,
  }))
  const gatedItems = byKind(gated)
  assert.equal(gatedItems['subagent:claude'].selectable, true)
  assert.equal(gatedItems['session:codex'].selectable, true)
  // 「显示活跃会话」只让它出现，永远不可清理
  assert.ok(gatedItems['session:dsh'], 'active session listed when shown')
  assert.equal(gatedItems['session:dsh'].selectable, false, 'active session never selectable')
  assert.equal(gatedItems['session:dsh'].recentLock, true)
  assert.match(gatedItems['session:dsh'].note || '', /不可清理/)
})
