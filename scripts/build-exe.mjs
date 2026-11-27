#!/usr/bin/env node
// Build dist/AgentSessionCleaner.exe: a single-file Windows GUI launcher that
// bundles the WPF script, the engine bundle and a compressed Node.js runtime.
//
// Requirements (build machine only): Windows, .NET Framework 4.x csc.exe,
// Node.js 22.13+ (the same runtime that gets embedded).

import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { buildGui } from './make-gui.mjs'

const run = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const distDir = path.join(root, 'dist')
const buildDir = path.join(root, 'work', 'build-exe')
const outExe = path.join(distDir, 'AgentSessionCleaner.exe')
const pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8'))

function fail(message) {
  console.error('build:exe 失败：' + message)
  process.exit(1)
}

function findCsc() {
  const candidates = [
    process.env.ASC_CSC,
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ].filter(Boolean)
  for (const c of candidates) if (fs.existsSync(c)) return c
  fail('找不到 .NET Framework 编译器 csc.exe（Windows 10/11 自带）。可用 ASC_CSC 指定路径。')
}

function resolveNodeExe() {
  const explicit = process.env.ASC_NODE_EXE
  if (explicit) {
    if (!fs.existsSync(explicit)) fail('ASC_NODE_EXE 不存在: ' + explicit)
    return explicit
  }
  const candidates = [
    process.execPath,
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
  ]
  for (const c of candidates) if (c && fs.existsSync(c)) return c
  fail('找不到 node.exe；请安装 Node.js 22.13+ 或设置 ASC_NODE_EXE。')
}

async function fetchNodeLicense(nodeExe) {
  // 仓库里自带一份（assets/node-LICENSE.txt），构建机离线也能打包。
  const bundled = path.join(root, 'assets', 'node-LICENSE.txt')
  if (fs.existsSync(bundled)) return await fsp.readFile(bundled, 'utf8')
  const local = [
    path.join(path.dirname(nodeExe), 'LICENSE'),
    path.join(path.dirname(nodeExe), 'LICENSE.md'),
    path.join(path.dirname(nodeExe), '..', 'LICENSE'),
  ]
  for (const c of local) {
    if (fs.existsSync(c)) return await fsp.readFile(c, 'utf8')
  }
  try {
    const res = await fetch('https://raw.githubusercontent.com/nodejs/node/main/LICENSE', { signal: AbortSignal.timeout(15000) })
    if (res.ok) return await res.text()
  } catch { }
  return null
}

function xmlEscape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function versionTuple(version) {
  const parts = String(version).split('.').map((n) => Number.parseInt(n, 10) || 0)
  while (parts.length < 4) parts.push(0)
  return parts.slice(0, 4)
}

async function writeResourceScript(resDir, iconPath) {
  const [a, b, c, d] = versionTuple(pkg.version)
  const versionText = `${a}.${b}.${c}.${d}`
  const productName = 'Agent Session Cleaner'
  const fileDescription = 'Agent 会话清理工具'
  const rc = `#include <windows.h>

1 ICON "${iconPath.replaceAll('\\', '\\\\')}"

1 VERSIONINFO
FILEVERSION ${a},${b},${c},${d}
PRODUCTVERSION ${a},${b},${c},${d}
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS 0x40004L
FILETYPE 0x1L
FILESUBTYPE 0x0L
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "080404B0"
    BEGIN
      VALUE "CompanyName", "Agent Session Cleaner"
      VALUE "FileDescription", "${fileDescription}"
      VALUE "FileVersion", "${versionText}"
      VALUE "InternalName", "AgentSessionCleaner"
      VALUE "LegalCopyright", "MIT License"
      VALUE "OriginalFilename", "AgentSessionCleaner.exe"
      VALUE "ProductName", "${productName}"
      VALUE "ProductVersion", "${versionText}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x804, 1200
  END
END
`
  const rcPath = path.join(resDir, 'app.rc')
  await fsp.writeFile(rcPath, rc, 'utf8')
  return rcPath
}

async function findRcTool() {
  const candidates = []
  for (const sdkRoot of [
    path.join(process.env.ProgramFilesX86 || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin'),
  ]) {
    if (!fs.existsSync(sdkRoot)) continue
    for (const version of fs.readdirSync(sdkRoot).sort().reverse()) {
      for (const arch of ['x64', 'x86']) {
        candidates.push(path.join(sdkRoot, version, arch, 'rc.exe'))
      }
    }
  }
  return candidates.find((c) => fs.existsSync(c)) || null
}

async function gzipFile(src) {
  return await new Promise((resolve, reject) => {
    const chunks = []
    const stream = fs.createReadStream(src).pipe(zlib.createGzip({ level: 9 }))
    stream.on('data', (chunk) => chunks.push(chunk))
    stream.on('end', () => resolve(Buffer.concat(chunks)))
    stream.on('error', reject)
  })
}

async function main() {
  if (process.platform !== 'win32') fail('只支持在 Windows 上构建 EXE。')
  const csc = findCsc()
  const nodeExe = resolveNodeExe()
  const iconPath = path.join(root, 'assets', 'app.ico')
  if (!fs.existsSync(iconPath)) fail('缺少 assets/app.ico，请先运行 scripts/make-icon.ps1。')

  const nodeVersion = (await run(nodeExe, ['-p', 'process.versions.node'])).stdout.trim()
  const [major, minor] = nodeVersion.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 13)) {
    fail(`内置 Node 版本过低：v${nodeVersion}（需要 22.13+）。`)
  }

  await fsp.rm(buildDir, { recursive: true, force: true })
  await fsp.mkdir(buildDir, { recursive: true })
  await fsp.mkdir(distDir, { recursive: true })

  // EXE 正在运行时无法覆盖：提前给出可操作的提示，而不是甩一段 CS0016。
  if (fs.existsSync(outExe)) {
    let locked = false
    try {
      const probe = await fsp.open(outExe, 'r+')
      await probe.close()
    } catch {
      locked = true
    }
    if (locked) {
      fail(`无法写入 ${outExe}：文件正被运行中的 AgentSessionCleaner 占用。\n` +
        '请先关闭程序窗口（或结束任务管理器里的 AgentSessionCleaner.exe）再重新构建。')
    }
  }

  console.log(`[1/5] 生成 WPF GUI（Node v${nodeVersion}）…`)
  const gui = await buildGui({
    outDir: buildDir,
    embedBundle: false,
    writeCmd: false,
    writeEngine: true,
    ps1Name: 'asc-gui.ps1',
  })

  console.log('[2/5] 压缩运行载荷…')
  const payloads = [
    ['Payload.node.exe.gz', nodeExe],
    ['Payload.engine.cjs.gz', gui.enginePath],
    ['Payload.asc-gui.ps1.gz', gui.ps1Path],
    ['Payload.app.ico.gz', iconPath],
  ]
  for (const [name, src] of payloads) {
    const bytes = await gzipFile(src)
    await fsp.writeFile(path.join(buildDir, name), bytes)
    console.log(`  ${name} ${(bytes.length / 1024 / 1024).toFixed(1)} MB`)
  }

  const license = await fetchNodeLicense(nodeExe)
  if (license) {
    await fsp.writeFile(path.join(buildDir, 'node-LICENSE.txt'), license, 'utf8')
  }

  console.log('[3/5] 生成资源（图标 + 版本信息）…')
  const rcTool = await findRcTool()
  let resourceArg = null
  if (rcTool) {
    const rcPath = await writeResourceScript(buildDir, iconPath)
    const resPath = path.join(buildDir, 'app.res')
    await run(rcTool, ['/nologo', '/fo', resPath, rcPath])
    resourceArg = resPath
  } else {
    // 没有 rc.exe：Program.cs 里已有 AssemblyTitle/Version 等特性，
    // 属性页的版本信息由它们提供，图标由 /win32icon 写入。
    console.warn('  未找到 rc.exe，跳过 Win32 版本资源（属性页仍显示程序集版本）。')
  }

  console.log('[4/5] 编译启动器…')
  const args = [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/debug-',
    '/win32icon:' + iconPath,
    '/win32manifest:' + path.join(root, 'launcher', 'app.manifest'),
    '/out:' + outExe,
  ]
  if (resourceArg) args.push('/win32res:' + resourceArg)
  const resources = payloads.map(([name]) => '/resource:' + path.join(buildDir, name) + ',' + name)
  args.push(...resources)
  args.push(path.join(root, 'launcher', 'Program.cs'))

  const { stderr } = await run(csc, args, { maxBuffer: 16 * 1024 * 1024 })
  if (stderr && stderr.trim()) console.warn(stderr.trim())

  console.log('[5/5] 生成发布物…')
  const exeBytes = await fsp.stat(outExe)
  const readme = [
    'Agent Session Cleaner',
    '',
    '双击 AgentSessionCleaner.exe 即可运行，无需安装 Node.js / PowerShell 模块。',
    `首次启动会把内置运行时解压到 %LOCALAPPDATA%\\AgentSessionCleaner\\runtime\\（约 95 MB，含 Node.js v${nodeVersion}），`,
    '之后启动直接复用；只有 EXE 更新后才重新解压。',
    '',
    '备份与日志默认生成在 EXE 同目录；如果该目录不可写（例如 Program Files），',
    '会自动改到 %LOCALAPPDATA%\\AgentSessionCleaner\\data\\。',
    '',
    '内置 Node.js 运行时版权与许可：',
  ].join('\r\n')
  await fsp.writeFile(path.join(distDir, 'README.txt'), readme + '\r\n' + (license || '(见 https://nodejs.org/ 的 LICENSE)'), 'utf8')
  await fsp.writeFile(path.join(distDir, 'NOTICE.txt'),
    `Agent Session Cleaner ${pkg.version}\r\n` +
    'MIT License. 路径布局与来源发现思路改编自 dsh-chat-import（MIT, Copyright (c) 2026 Nwflower / Scarlett）。\r\n' +
    `内置 Node.js v${nodeVersion}（MIT，Copyright Node.js contributors）。\r\n`, 'utf8')

  // dist 只保留可直接双击的 EXE + 两份说明；旧 .cmd / ps1 是开发备用产物。
  for (const stale of ['AgentSessionCleaner.cmd', 'asc-gui.ps1', 'engine.cjs']) {
    try { await fsp.rm(path.join(distDir, stale), { force: true }) } catch { }
  }

  console.log(`完成: ${outExe} (${(exeBytes.size / 1024 / 1024).toFixed(1)} MB)`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
