// 文本型共享索引同步：Codex / Continue / OpenClaw。
// 核心诉求——正文隔离后，客户端会话列表里不能留下打不开的空条目。

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  purgeCodexSessionIndex, purgeContinueSessionsIndex, purgeOpenClawSessionsIndex,
  codexIndexFileFor, codexSessionIdOf,
} from '../src/indices.mjs'

async function tmp(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

test('codex: 从 rollout 文件名提取会话 uuid', () => {
  const name = 'rollout-2026-11-17T22-01-25-01a1e9d0-02aa-7722-89b4-b55248c60bcc'
  assert.equal(codexSessionIdOf(name), '01a1e9d0-02aa-7722-89b4-b55248c60bcc')
  // .jsonl.zst 只剥一层 .zst 时 sessionId 残留 .jsonl 后缀——仍要能提取
  assert.equal(codexSessionIdOf(name + '.jsonl'), '01a1e9d0-02aa-7722-89b4-b55248c60bcc')
  assert.equal(codexSessionIdOf(name + '.jsonl.zst'), '01a1e9d0-02aa-7722-89b4-b55248c60bcc')
  assert.equal(codexSessionIdOf('no-uuid-here'), '')
  assert.equal(codexSessionIdOf(''), '')
})

test('codex: 索引文件定位到 sessions 的父目录，archived_sessions 同样适用', () => {
  const base = 'C:\\Users\\me\\.codex\\'
  assert.equal(codexIndexFileFor(base + 'sessions\\2026\\01\\rollout-x.jsonl'), base + 'session_index.jsonl')
  assert.equal(codexIndexFileFor(base + 'archived_sessions\\rollout-y.jsonl'), base + 'session_index.jsonl')
  assert.equal(codexIndexFileFor('C:\\other\\rollout-z.jsonl'), null)
})

test('codex: 只删目标行，其余行原样保留（不重新序列化）', async () => {
  const dir = await tmp('asc-idx-codex-')
  const file = path.join(dir, 'session_index.jsonl')
  const keepLine = '{"id":"aaaaaaaa-1111-2222-3333-444444444444","thread_name":"保留","updated_at":"2026-01-01T00:00:00Z","extra_field":"必须保留"}'
  const dropLine = '{"id":"01a1e9d0-02aa-7722-89b4-b55248c60bcc","thread_name":"要删","updated_at":"2026-11-17T14:01:26Z"}'
  await fsp.writeFile(file, [keepLine, dropLine, ''].join('\n'))

  const backup = path.join(dir, 'bk', 'session_index.jsonl')
  const res = await purgeCodexSessionIndex(file, [
    'rollout-2026-11-17T22-01-25-01a1e9d0-02aa-7722-89b4-b55248c60bcc',
  ], { backupPath: backup })

  assert.equal(res.purged, 1)
  assert.ok(res.backupPath)
  const text = await fsp.readFile(file, 'utf8')
  // 保留行必须逐字节一致（含 extra_field 与字段顺序）
  assert.equal(text, keepLine + '\n')
  // 备份里仍有原始两行
  const bk = await fsp.readFile(backup, 'utf8')
  assert.equal(bk.split('\n').filter(Boolean).length, 2)
})

test('codex: 删空索引时写空文件（不留孤立换行），且坏行不被丢弃', async () => {
  const dir = await tmp('asc-idx-codex2-')
  const file = path.join(dir, 'session_index.jsonl')
  const drop = '{"id":"01a1e9d0-02aa-7722-89b4-b55248c60bcc","thread_name":"要删"}'
  const broken = '{not valid json'
  await fsp.writeFile(file, [drop, broken, ''].join('\n'))

  const res = await purgeCodexSessionIndex(file, ['01a1e9d0-02aa-7722-89b4-b55248c60bcc'])
  assert.equal(res.purged, 1)
  // 坏行原样保留（不替用户丢数据）
  assert.equal(await fsp.readFile(file, 'utf8'), broken + '\n')

  // 再删掉唯一坏行场景：换成只含目标行 → 结果为空文件
  await fsp.writeFile(file, drop + '\n')
  const res2 = await purgeCodexSessionIndex(file, ['01a1e9d0-02aa-7722-89b4-b55248c60bcc'])
  assert.equal(res2.purged, 1)
  assert.equal(await fsp.readFile(file, 'utf8'), '')
})

test('codex: 索引不存在 / 无匹配 / id 为空都安全返回 0', async () => {
  const dir = await tmp('asc-idx-codex3-')
  const missing = path.join(dir, 'session_index.jsonl')
  assert.equal((await purgeCodexSessionIndex(missing, ['x'])).purged, 0)

  await fsp.writeFile(missing, '{"id":"other"}\n')
  assert.equal((await purgeCodexSessionIndex(missing, ['01a1e9d0-02aa-7722-89b4-b55248c60bcc'])).purged, 0)
  assert.equal((await purgeCodexSessionIndex(missing, [])).purged, 0)
  // 无匹配时文件不应被改写
  assert.equal(await fsp.readFile(missing, 'utf8'), '{"id":"other"}\n')
})

test('continue: 数组索引按 sessionId 删除，其余条目与未知字段保留', async () => {
  const dir = await tmp('asc-idx-cont-')
  const file = path.join(dir, 'sessions.json')
  await fsp.writeFile(file, JSON.stringify([
    { sessionId: 's1', title: '要删', workspaceDirectory: 'D:/a', customField: 1 },
    { sessionId: 's2', title: '保留', workspaceDirectory: 'D:/b' },
  ], null, 2))

  const backup = path.join(dir, 'bk', 'sessions.json')
  const res = await purgeContinueSessionsIndex(file, ['s1'], { backupPath: backup })
  assert.equal(res.purged, 1)

  const kept = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert.deepEqual(kept.map((e) => e.sessionId), ['s2'])
  assert.equal(kept[0].workspaceDirectory, 'D:/b')
  assert.ok(await fsp.stat(backup), '备份已生成')
})

test('continue: 非数组 / 坏 JSON / 缺失文件都安全返回 0 且不改文件', async () => {
  const dir = await tmp('asc-idx-cont2-')
  const file = path.join(dir, 'sessions.json')

  await fsp.writeFile(file, '{"not":"array"}')
  assert.equal((await purgeContinueSessionsIndex(file, ['s1'])).purged, 0)
  assert.equal(await fsp.readFile(file, 'utf8'), '{"not":"array"}')

  await fsp.writeFile(file, 'broken json')
  assert.equal((await purgeContinueSessionsIndex(file, ['s1'])).purged, 0)
  assert.equal(await fsp.readFile(file, 'utf8'), 'broken json')

  assert.equal((await purgeContinueSessionsIndex(path.join(dir, 'nope.json'), ['s1'])).purged, 0)
})

test('openclaw: 对象索引按值里的 sessionId 删除，键名不匹配也能删', async () => {
  const dir = await tmp('asc-idx-oc-')
  const file = path.join(dir, 'sessions.json')
  await fsp.writeFile(file, JSON.stringify({
    'agent-a': { sessionId: 's1', displayName: '要删' },
    'agent-b': { sessionId: 's2', displayName: '保留' },
    'meta': { note: '不是会话条目' },
  }, null, 2))

  const res = await purgeOpenClawSessionsIndex(file, ['s1'])
  assert.equal(res.purged, 1)
  const kept = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert.deepEqual(Object.keys(kept).sort(), ['agent-b', 'meta'])
  assert.equal(kept['agent-b'].displayName, '保留')
})

test('openclaw: 值里没有 sessionId 时退回用键名匹配', async () => {
  const dir = await tmp('asc-idx-oc2-')
  const file = path.join(dir, 'sessions.json')
  await fsp.writeFile(file, JSON.stringify({
    s1: { displayName: '键名即 id' },
    s2: { displayName: '保留' },
  }, null, 2))

  const res = await purgeOpenClawSessionsIndex(file, ['s1'])
  assert.equal(res.purged, 1)
  const kept = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert.deepEqual(Object.keys(kept), ['s2'])
})

test('openclaw: 顶层是数组时不动（该布局由 continue 处理）', async () => {
  const dir = await tmp('asc-idx-oc3-')
  const file = path.join(dir, 'sessions.json')
  await fsp.writeFile(file, '[]')
  assert.equal((await purgeOpenClawSessionsIndex(file, ['s1'])).purged, 0)
  assert.equal(await fsp.readFile(file, 'utf8'), '[]')
})
