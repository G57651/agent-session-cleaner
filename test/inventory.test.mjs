import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scan } from '../src/scan.mjs'
import { buildInventory } from '../src/inventory.mjs'

async function makeHome() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-inv-'))
  const project = path.join(home, '.claude', 'projects', 'D--demo-login-app')
  await fsp.mkdir(project, { recursive: true })
  await fsp.writeFile(path.join(project, 'sess-1.jsonl'), [
    JSON.stringify({ sessionId: 'sess-1' }),
    JSON.stringify({ type: 'custom-title', customTitle: '重构登录流程' }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: '帮我重构登录' }, cwd: 'D:/demo/login-app' }),
  ].join('\n') + '\n')
  return home
}

test('inventory groups Agent -> project -> session and extracts titles', async () => {
  const home = await makeHome()
  const result = await scan({ home, platform: process.platform, env: {}, all: true })
  const inventory = await buildInventory(result)
  const source = inventory.sources.find((s) => s.id === 'claude')
  assert.ok(source)
  assert.equal(source.projects.length, 1)
  const session = source.projects[0].artifacts[0]
  assert.equal(session.title, '重构登录流程')
  assert.equal(session.selectable, true)
  assert.equal(session.readOnly, false)
})

test('trae-memory keeps its own source group (kind=aux without auxAgent must not split)', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-traemem-'))
  // 造两个会话记忆文件：如果按 kind==='aux' 分组，它们会被拆成两个 aux:<id> 伪来源
  const dayDir = path.join(home, '.trae-cn', 'memory', 'projects', 'D--demo', '2026-01-01')
  await fsp.mkdir(dayDir, { recursive: true })
  await fsp.writeFile(path.join(dayDir, 'session_memory_abc.jsonl'), '{"t":1}\n')
  await fsp.writeFile(path.join(dayDir, 'session_memory_def.jsonl'), '{"t":2}\n')
  const result = await scan({ home, platform: process.platform, env: {}, all: true })
  const inventory = await buildInventory(result)
  const mem = inventory.sources.find((s) => s.id === 'trae-memory')
  assert.ok(mem, 'trae-memory source group exists')
  assert.equal(mem.count, 2, 'both memory files grouped under trae-memory')
  assert.ok(!inventory.sources.some((s) => s.id.startsWith('aux:')), 'no aux: pseudo-sources leaked')
})
