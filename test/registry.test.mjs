import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSources } from '../src/registry.mjs'

function byId(sources, id) {
  return sources.find((source) => source.id === id)
}

test('Windows roots use APPDATA / LOCALAPPDATA and backslashes', () => {
  const env = {
    APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
  }
  const sources = createSources({ platform: 'win32', home: 'C:\\Users\\tester', env })
  assert.deepEqual(byId(sources, 'zcode').roots, [
    'C:\\Users\\tester\\.zcode\\cli\\db\\db.sqlite',
    'C:\\Users\\tester\\.zcode\\v2\\tasks-index.sqlite',
  ])
  assert.deepEqual(byId(sources, 'dsh').roots, [
    'C:\\Users\\tester\\.dsh\\sessions',
    'C:\\Users\\tester\\AppData\\Roaming\\dsh-desktop\\harness\\sessions',
  ])
  assert.deepEqual(byId(sources, 'goose').roots, [
    'C:\\Users\\tester\\AppData\\Roaming\\Block\\goose\\data\\sessions',
  ])
  assert.deepEqual(byId(sources, 'zed').roots, [
    'C:\\Users\\tester\\AppData\\Local\\Zed\\threads',
  ])
  assert.deepEqual(byId(sources, 'doubao').roots, [
    'C:\\Users\\tester\\AppData\\Local\\Doubao\\User Data',
  ])
  assert.ok(byId(sources, 'trae').roots[0].endsWith('\\Trae\\User'))
  assert.ok(byId(sources, 'copilot-vscode').roots[0].includes('WorkspaceStorage') === false)
  assert.ok(byId(sources, 'copilot-vscode').roots[0].includes('workspaceStorage'))
})

test('environment overrides move default roots', () => {
  const sources = createSources({
    home: 'C:\\Users\\tester',
    env: {
      DSH_HOME: 'C:\\custom\\dsh',
      GROK_HOME: 'C:\\custom\\grok',
      GOOSE_PATH_ROOT: 'C:\\custom\\goose',
      CONTINUE_GLOBAL_DIR: 'C:\\custom\\continue',
      CLINE_SESSION_DATA_DIR: 'C:\\custom\\cline\\sessions',
      CLINE_DB_DATA_DIR: 'C:\\custom\\cline\\db',
      TELEAGENT_HOME: 'C:\\custom\\teleagent',
      COPILOT_HOME: 'C:\\custom\\copilot',
      CODEARTS_HOME: 'C:\\custom\\codearts',
      VIBE_HOME: 'C:\\custom\\vibe',
    },
  })
  assert.deepEqual(byId(sources, 'dsh').roots, ['C:\\custom\\dsh\\sessions'])
  assert.deepEqual(byId(sources, 'grokbuild').roots, ['C:\\custom\\grok\\sessions', 'C:\\custom\\grok\\archived_sessions'])
  assert.deepEqual(byId(sources, 'goose').roots, ['C:\\custom\\goose\\data\\sessions'])
  assert.deepEqual(byId(sources, 'continue').roots, ['C:\\custom\\continue\\sessions'])
  assert.ok(byId(sources, 'cline').roots.includes('C:\\custom\\cline\\sessions'))
  assert.deepEqual(byId(sources, 'teleagent').roots, ['C:\\custom\\teleagent\\users'])
  assert.deepEqual(byId(sources, 'copilot-cli').roots, ['C:\\custom\\copilot\\session-state'])
  assert.ok(byId(sources, 'codearts').roots.includes('C:\\custom\\codearts\\kernel\\sessions'))
  assert.ok(byId(sources, 'vibe').roots.includes('C:\\custom\\vibe\\logs\\session'))
})

test('relative environment values never become default roots', () => {
  const sources = createSources({
    home: 'C:\\Users\\tester',
    env: {
      DSH_HOME: 'relative\\dsh',
      GROK_HOME: '',
      CONTINUE_GLOBAL_DIR: '.\\continue',
      COPILOT_HOME: 'copilot',
      VIBE_HOME: '..\\vibe',
    },
  })
  assert.deepEqual(byId(sources, 'dsh').roots, ['C:\\Users\\tester\\.dsh\\sessions'])
  assert.deepEqual(byId(sources, 'grokbuild').roots, ['C:\\Users\\tester\\.grok\\sessions', 'C:\\Users\\tester\\.grok\\archived_sessions'])
  assert.deepEqual(byId(sources, 'continue').roots, ['C:\\Users\\tester\\.continue\\sessions'])
  assert.deepEqual(byId(sources, 'copilot-cli').roots, ['C:\\Users\\tester\\.copilot\\session-state'])
  assert.deepEqual(byId(sources, 'vibe').roots, ['C:\\Users\\tester\\.vibe\\logs\\session'])
})

test('ZCode v2 任务台账跟随 setting.json 的 dataBaseDir', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'asc-zcode-home-'))
  const dataBase = path.join(home, 'moved-data')
  const settingsDir = path.join(home, '.zcode', 'v2')
  await fsp.mkdir(settingsDir, { recursive: true })
  // 声明了 dataBaseDir 且库里确实存在 → 用它，旧位置（home 下）不再列出
  await fsp.mkdir(path.join(dataBase, '.zcode', 'v2'), { recursive: true })
  await fsp.writeFile(path.join(dataBase, '.zcode', 'v2', 'tasks-index.sqlite'), '')
  await fsp.writeFile(path.join(settingsDir, 'setting.json'), JSON.stringify({ dataBaseDir: dataBase }))
  assert.deepEqual(byId(createSources({ home, env: {} }), 'zcode').roots[1],
    path.win32.join(dataBase, '.zcode', 'v2', 'tasks-index.sqlite'))

  // 声明的路径下没有库（例如刚换过 dataBaseDir）→ 回落默认位置
  await fsp.rm(path.join(dataBase, '.zcode'), { recursive: true, force: true })
  assert.deepEqual(byId(createSources({ home, env: {} }), 'zcode').roots[1],
    path.win32.join(home, '.zcode', 'v2', 'tasks-index.sqlite'))
})
