// DeepSeek Harness（dsh）会话识别：布局、代次、压缩、标题与项目解码。
// 布局依据上游 lib/discovery/dsh.mjs：
//   $DSH_HOME/sessions/<encoded-workspace>/<session-id>/session[.vN].jsonl[.zstd]

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { scan } from '../src/scan.mjs'
import { buildInventory } from '../src/inventory.mjs'
import { createSources } from '../src/registry.mjs'

const ZSTD_OK = typeof zlib.zstdCompressSync === 'function'
const WS = 'D--demo-DSH~0020Repo'   // 'D--demo-DSH Repo' 的宿主 projectKey 编码
const CWD = 'D:/demo/DSH Repo'

async function makeHome() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-dsh-'))
  const env = { APPDATA: path.join(home, 'AppData', 'Roaming') }
  return { home, env }
}

async function writeSession(root, sid, fileName, records) {
  const dir = path.join(root, WS, sid)
  await fsp.mkdir(dir, { recursive: true })
  const text = records.map((r) => JSON.stringify(r)).join('\n') + '\n'
  if (/\.zstd$/i.test(fileName)) {
    if (!ZSTD_OK) return null
    await fsp.writeFile(path.join(dir, fileName), zlib.zstdCompressSync(Buffer.from(text, 'utf8')))
  } else {
    await fsp.writeFile(path.join(dir, fileName), text)
  }
  return dir
}

async function inventoryOf(home, env) {
  const result = await scan({ home, platform: 'win32', env, all: true })
  const inv = await buildInventory(result)
  return inv.sources.find((s) => s.id === 'dsh')
}

test('dsh: 注册 ~/.dsh/sessions 与桌面端 harness 根', async () => {
  const { home, env } = await makeHome()
  const dsh = createSources({ home, platform: 'win32', env }).find((s) => s.id === 'dsh')
  assert.ok(dsh.roots.includes(path.win32.join(home, '.dsh', 'sessions')))
  assert.ok(dsh.roots.some((r) => r.includes('dsh-desktop') && r.endsWith('sessions')))
  // DSH_HOME 显式覆盖时不再探测桌面端（避免扫到两处不同域）
  const custom = createSources({
    home, platform: 'win32',
    env: { ...env, DSH_HOME: path.join(home, 'custom-dsh') },
  }).find((s) => s.id === 'dsh')
  assert.deepEqual(custom.roots, [path.win32.join(home, 'custom-dsh', 'sessions')])
})

test('dsh: v0 明文、v3 明文、v4 压缩三种代次都被识别并正确分桶', async () => {
  const { home, env } = await makeHome()
  const root = path.join(home, '.dsh', 'sessions')
  const base = { cwd: CWD, createdAt: Date.now() - 86_400_000 }
  await writeSession(root, 'sess-v0', 'session.jsonl', [
    { type: 'session', id: 'sess-v0', ...base },
    { type: 'session/title', data: { title: 'v0 明文会话' } },
  ])
  await writeSession(root, 'sess-v3', 'session.v3.jsonl', [
    { type: 'session', id: 'sess-v3', ...base },
    { type: 'user/message', data: { content: [{ text: 'v3 首条提问' }] } },
  ])
  await writeSession(root, 'sess-v4z', 'session.v4.jsonl.zstd', [
    { type: 'session', id: 'sess-v4z', ...base },
    { type: 'session/title', data: { title: 'v4 压缩会话' } },
  ])

  const dsh = await inventoryOf(home, env)
  const items = dsh.projects.flatMap((p) => p.artifacts).sort((a, b) => a.sessionId.localeCompare(b.sessionId))
  const expectCount = ZSTD_OK ? 3 : 2
  assert.equal(items.length, expectCount, 'all generations discovered')
  const byId = Object.fromEntries(items.map((a) => [a.sessionId, a]))

  assert.equal(byId['sess-v0'].generation, 'dsh')
  assert.equal(byId['sess-v0'].title, 'v0 明文会话', 'explicit session/title wins')
  assert.equal(byId['sess-v3'].generation, 'dsh')
  assert.equal(byId['sess-v3'].title, 'v3 首条提问', 'falls back to first user message')
  if (ZSTD_OK) {
    assert.equal(byId['sess-v4z'].generation, 'dsh4', 'v4+ bucketed as dsh4')
    assert.equal(byId['sess-v4z'].title, 'v4 压缩会话', 'zstd head decompressed for title')
  }
  assert.ok(items.every((a) => a.selectable), 'all selectable')
})

test('dsh: 桌面端 harness 根同样被识别', async () => {
  const { home, env } = await makeHome()
  const deskRoot = path.join(env.APPDATA, 'dsh-desktop', 'harness', 'sessions')
  await writeSession(deskRoot, 'sess-desk', 'session.v3.jsonl', [
    { type: 'session', id: 'sess-desk', cwd: CWD },
    { type: 'session/title', data: { title: '桌面端会话' } },
  ])
  const dsh = await inventoryOf(home, env)
  const items = dsh.projects.flatMap((p) => p.artifacts)
  assert.equal(items.length, 1)
  assert.equal(items[0].sessionId, 'sess-desk')
  assert.equal(items[0].title, '桌面端会话')
})

test('dsh: cwd 缺失时用 workspace 目录名解码项目（~XXXX 还原）', async () => {
  const { home, env } = await makeHome()
  const root = path.join(home, '.dsh', 'sessions')
  await writeSession(root, 'sess-nocwd', 'session.v3.jsonl', [
    { type: 'session', id: 'sess-nocwd' },  // 无 cwd
  ])
  const dsh = await inventoryOf(home, env)
  const project = dsh.projects[0]
  assert.equal(project.label, 'D--demo-DSH Repo', '~0020 decoded to a space')
})

test('dsh: 伴生状态文件不会被当成会话目录', async () => {
  const { home, env } = await makeHome()
  const root = path.join(home, '.dsh', 'sessions')
  // 只有伴生文件、没有 session*.jsonl 的目录不应被认领
  const stray = path.join(root, WS, 'not-a-session')
  await fsp.mkdir(stray, { recursive: true })
  await fsp.writeFile(path.join(stray, 'events.jsonl'), '{"type":"event"}\n')
  await fsp.writeFile(path.join(stray, 'coord.json'), '{}')
  const dsh = await inventoryOf(home, env)
  // 没有工件时 inventory 不会生成该来源分组（这是正确行为）
  const count = dsh ? dsh.projects.flatMap((p) => p.artifacts).length : 0
  assert.equal(count, 0, 'directory without session log is not claimed')
})
