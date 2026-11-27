import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scan } from '../src/scan.mjs'

async function makeHome() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-scan-'))
  const dsh = path.join(home, '.dsh', 'sessions', 'workspace', 'session-1')
  await fsp.mkdir(dsh, { recursive: true })
  await fsp.writeFile(path.join(dsh, 'session.v4.jsonl'), '{"type":"session"}\n')
  await fsp.writeFile(path.join(dsh, 'session.lock'), 'lock')

  const claude = path.join(home, '.claude', 'projects', 'proj')
  await fsp.mkdir(claude, { recursive: true })
  await fsp.writeFile(path.join(claude, 'main.jsonl'), '{"sessionId":"main"}\n{"type":"user"}\n')
  await fsp.writeFile(path.join(claude, 'agent-sub.jsonl'), '{"sessionId":"main"}\n{"type":"assistant"}\n')

  const zcode = path.join(home, '.zcode', 'cli', 'db')
  await fsp.mkdir(zcode, { recursive: true })
  await fsp.writeFile(path.join(zcode, 'db.sqlite'), 'sqlite')
  await fsp.writeFile(path.join(zcode, 'db.sqlite-wal'), 'wal')

  return { home, dsh, claude, zcode }
}

test('scan finds file sessions, subagents and shared databases', async () => {
  const { home } = await makeHome()
  const result = await scan({
    home,
    platform: process.platform,
    env: {},
    olderThanDays: 0,
    minSize: 0,
    all: true,
    includeSubagents: true,
  })
  const kinds = result.artifacts.map((a) => `${a.source}:${a.kind}:${a.role}`).sort()
  assert.ok(kinds.includes('dsh:session:main'))
  assert.ok(kinds.includes('claude:session:main'))
  assert.ok(kinds.includes('claude:subagent:subagent'))
  assert.ok(kinds.includes('zcode:db:database'))

  const zcode = result.artifacts.find((a) => a.source === 'zcode')
  assert.equal(zcode.paths.length, 2)
  assert.ok(zcode.sizeBytes >= 9)
  // 活跃会话（有 .lock）永远不进候选，只能查看
  assert.ok(!result.candidates.some((a) => a.source === 'dsh'))
  assert.ok(!result.candidates.some((a) => a.kind === 'db'))
})

test('subagents are excluded unless requested', async () => {
  const { home } = await makeHome()
  const result = await scan({
    home,
    platform: process.platform,
    env: {},
    olderThanDays: 0,
    minSize: 0,
    all: true,
    includeSubagents: false,
  })
  assert.ok(!result.candidates.some((a) => a.role === 'subagent'))
  assert.ok(result.artifacts.some((a) => a.role === 'subagent'))
})

test('age and size filters select only old large sessions', async () => {
  const { home, claude } = await makeHome()
  const old = new Date(Date.now() - 120 * 86_400_000)
  const oldFile = path.join(claude, 'old.jsonl')
  await fsp.writeFile(oldFile, JSON.stringify({ sessionId: 'old' }) + '\n' + 'x'.repeat(2026))
  await fsp.utimes(oldFile, old, old)

  const result = await scan({
    home,
    platform: process.platform,
    env: {},
    olderThanDays: 90,
    minSize: 1024,
    all: false,
    includeSubagents: false,
  })
  assert.deepEqual(result.candidates.map((a) => a.primary), [oldFile])
})

test('measurement reports directory size and file count', async () => {
  const { home, dsh } = await makeHome()
  const result = await scan({
    home,
    platform: process.platform,
    env: {},
    olderThanDays: 0,
    minSize: 0,
    all: true,
  })
  const session = result.artifacts.find((a) => a.source === 'dsh')
  assert.equal(session.isDir, true)
  assert.equal(session.fileCount, 2)
  assert.ok(session.sizeBytes >= 20)
  assert.equal(session.primary, dsh)
})

test('indexed sources are excluded unless includeIndexed is set', async () => {
  const { home } = await makeHome()
  const codex = path.join(home, '.codex', 'sessions', '2026', '01', '01')
  await fsp.mkdir(codex, { recursive: true })
  await fsp.writeFile(path.join(codex, 'rollout-2026-01-01T00-00-00.jsonl'), '{"type":"session_meta","payload":{"id":"cx","cwd":"C:\\\\demo"}}\n')

  const plain = await scan({
    home,
    platform: process.platform,
    env: {},
    olderThanDays: 0,
    minSize: 0,
    all: true,
  })
  assert.ok(!plain.candidates.some((a) => a.source === 'codex'))
  assert.ok(plain.artifacts.find((a) => a.source === 'codex').indexed)

  const included = await scan({
    home,
    platform: process.platform,
    env: {},
    olderThanDays: 0,
    minSize: 0,
    all: true,
    includeIndexed: true,
  })
  assert.ok(included.candidates.some((a) => a.source === 'codex'))
})

test('sessions with a recent lock never become candidates, even with force', async () => {
  const { home } = await makeHome()
  const plain = await scan({
    home,
    platform: process.platform,
    env: {},
    olderThanDays: 0,
    minSize: 0,
    all: true,
  })
  assert.ok(!plain.candidates.some((a) => a.source === 'dsh'))
  assert.ok(plain.artifacts.find((a) => a.source === 'dsh').recentLock)

  // force 只控制界面是否「显示」活跃会话，不再让它变成可清理候选
  const forced = await scan({
    home,
    platform: process.platform,
    env: {},
    olderThanDays: 0,
    minSize: 0,
    all: true,
    force: true,
  })
  assert.ok(!forced.candidates.some((a) => a.source === 'dsh'), 'active sessions stay non-cleanable')
  assert.ok(forced.artifacts.find((a) => a.source === 'dsh').recentLock, 'still reported as active')
})
