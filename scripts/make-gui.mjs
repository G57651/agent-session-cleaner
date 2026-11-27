#!/usr/bin/env node
// Build the WPF GUI assets used by both launchers.
//
// Default (CLI) output is the legacy dist/AgentSessionCleaner.cmd bundle.
// build-exe.mjs calls buildGui() with embedBundle=false + writeCmd=false and
// packages asc-gui.ps1 + engine.cjs + node.exe into one native EXE instead.

import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import esbuild from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')

async function buildEngineBundle() {
  const result = await esbuild.build({
    entryPoints: [path.join(root, 'bin', 'engine.mjs')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    write: false,
    minify: false,
    sourcemap: false,
    legalComments: 'none',
  })
  const bundle = result.outputFiles[0].text
  if (!bundle.trim()) throw new Error('empty engine bundle')
  return bundle
}

async function buildAgentIconsBlock() {
  // 官方 Agent 图标（assets/icons/wpf/*.png，<=64px）→ base64 → $AgentIcons 哈希表
  // 清单从 registry 自动推导：每个来源 id 对应 assets/icons/wpf/<id>.png，
  // 新增来源只要放好 png 就会被打进 GUI，无需手改这里。
  const registryUrl = pathToFileURL(path.join(root, 'src', 'registry.mjs')).href
  const { createSources } = await import(registryUrl)
  const sourceIds = new Set(createSources({ home: '', platform: 'win32', env: {} }).map((s) => s.id))
  // 来源 id 之外，还要打入 wpf 目录里的全部 PNG（如 TRAE 宝父项的 trae-bao 专属图标）
  const pngIds = fs.readdirSync(path.join(root, 'assets', 'icons', 'wpf'))
    .filter((f) => f.endsWith('.png'))
    .map((f) => f.slice(0, -4))
  const iconIds = [...new Set([...sourceIds, ...pngIds])]
  const iconEntries = []
  for (const id of iconIds) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('图标 id 含不安全字符: ' + id)
    const file = path.join(root, 'assets', 'icons', 'wpf', id + '.png')
    if (fs.existsSync(file)) {
      iconEntries.push(`  '${id}'='${fs.readFileSync(file).toString('base64')}'`)
    }
  }
  if (iconEntries.length === 0) throw new Error('no agent icons found in assets/icons/wpf/')
  return '@{\n' + iconEntries.join('\n') + '\n}'
}

function buildCmd(ps1) {
  const ps1B64 = Buffer.from(ps1, 'utf8').toString('base64')
  const ps1Lines = []
  for (let i = 0; i < ps1B64.length; i += 64) ps1Lines.push(ps1B64.slice(i, i + 64))

  return [
    '@echo off',
    'setlocal EnableExtensions',
    'title Agent Session Cleaner',
    'rem 切到 UTF-8 代码页：本文件是 UTF-8 编码且含中文提示，否则中文系统上按 GBK 解析会乱码',
    '>nul chcp 65001',
    'rem 数据库备份位置 = 本 .cmd 文件所在目录下的 db-backups\\',
    'set "ASC_LAUNCH_DIR=%~dp0"',
    'set "ASCDIR=%TEMP%\\agent-session-cleaner-gui"',
    'set "PSB64=%ASCDIR%\\gui.ps1.b64"',
    'set "PS1=%ASCDIR%\\gui.ps1"',
    'if not exist "%ASCDIR%" mkdir "%ASCDIR%" >nul 2>nul',
    'del "%PSB64%" "%PS1%" >nul 2>nul',
    '',
    ...ps1Lines.map((line) => `>>"%PSB64%" echo(${line}`),
    '',
    'rem 用 PowerShell 解码内嵌程序。不用 certutil：部分安全软件会按哈希启发式',
    'rem 拦截「certutil 解码大 base64」，导致同一次打包时好时坏。',
    '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command "try { [IO.File]::WriteAllBytes($env:PS1, [Convert]::FromBase64String([IO.File]::ReadAllText($env:PSB64))) } catch { exit 1 }"',
    'if errorlevel 1 (',
    '  echo 无法解码内嵌程序，文件可能损坏或被安全软件拦截。',
    '  pause',
    '  exit /b 1',
    ')',
    'del "%PSB64%" >nul 2>nul',
    '',
    'start "" %SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%PS1%"',
    'exit /b 0',
    '',
  ].join('\r\n')
}

/**
 * Render the WPF script.
 *
 * @param {object} opts
 * @param {string} [opts.outDir]          output directory
 * @param {boolean} [opts.embedBundle]    embed engine.cjs as base64 (legacy .cmd)
 * @param {boolean} [opts.writeCmd]       write AgentSessionCleaner.cmd
 * @param {boolean} [opts.writeEngine]    write engine.cjs next to the ps1
 * @param {string} [opts.ps1Name]         output PowerShell file name
 */
export async function buildGui(opts = {}) {
  const outDir = opts.outDir || path.join(root, 'dist')
  const embedBundle = opts.embedBundle !== false
  const writeCmd = opts.writeCmd !== false
  const writeEngine = Boolean(opts.writeEngine)
  const ps1Name = opts.ps1Name || 'asc-gui.ps1'

  const bundle = await buildEngineBundle()
  const tpl = await fsp.readFile(path.join(here, 'agent-gui.ps1.tpl'), 'utf8')
  const bundleB64 = embedBundle ? Buffer.from(bundle, 'utf8').toString('base64') : ''
  let ps1 = '\uFEFF' + tpl
    .replace('__BUNDLE_B64__', bundleB64)
    .replace('__AGENT_ICONS__', await buildAgentIconsBlock())
  if (ps1.includes('__BUNDLE_B64__') || ps1.includes('__AGENT_ICONS__')) {
    throw new Error('template placeholder not replaced')
  }

  await fsp.mkdir(outDir, { recursive: true })
  const ps1Path = path.join(outDir, ps1Name)
  await fsp.writeFile(ps1Path, ps1, { mode: 0o644 })

  const result = { ps1Path, cmdPath: null, enginePath: null }
  if (writeEngine) {
    const enginePath = path.join(outDir, 'engine.cjs')
    await fsp.writeFile(enginePath, bundle, { mode: 0o644 })
    result.enginePath = enginePath
  }
  if (writeCmd) {
    const cmdPath = path.join(outDir, 'AgentSessionCleaner.cmd')
    await fsp.writeFile(cmdPath, buildCmd(ps1), { mode: 0o644 })
    result.cmdPath = cmdPath
  }
  return result
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const result = await buildGui()
  const size = (await fsp.stat(result.cmdPath)).size
  console.log(`wrote ${result.cmdPath} (${Math.round(size / 1024)} KB)`)
  console.log(`also wrote ${result.ps1Path} (PowerShell source)`)
}
