#!/usr/bin/env node
// Build the native Mac app: dist/AgentSessionCleaner.app
//
// - esbuild bundles the internal Node engine (bin/engine.mjs) into one CJS file
// - swiftc compiles the AppKit front end
// - the .app runs `node engine.cjs <command> --json`; the engine is not a user CLI

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const distDir = path.join(root, 'dist')
const appDir = path.join(distDir, 'AgentSessionCleaner.app')
const contentsDir = path.join(appDir, 'Contents')
const macosDir = path.join(contentsDir, 'MacOS')
const resourcesDir = path.join(contentsDir, 'Resources')
const sourcesDir = path.join(root, 'macapp', 'Sources')

const result = await esbuild.build({
  entryPoints: [path.join(root, 'bin', 'engine.mjs')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  write: false,
  minify: false,
  sourcemap: false,
  legalComments: 'none',
})
const bundle = result.outputFiles[0].text
if (!bundle.trim()) throw new Error('empty engine bundle')

await fsp.mkdir(macosDir, { recursive: true })
await fsp.mkdir(resourcesDir, { recursive: true })
await fsp.writeFile(path.join(resourcesDir, 'engine.cjs'), bundle, 'utf8')



// Bundle the official agent logos (assets/icons/*.svg) into the app.
const iconsSource = path.join(root, 'assets', 'icons')
const iconsTarget = path.join(resourcesDir, 'icons')
// Clean the target first so removed/renamed icons never linger in a rebuild.
await fsp.rm(iconsTarget, { recursive: true, force: true })
await fsp.mkdir(iconsTarget, { recursive: true })
let iconCount = 0
if (await fsp.stat(iconsSource).then(() => true).catch(() => false)) {
  for (const file of await fsp.readdir(iconsSource)) {
    if (!/\.(svg|png)$/i.test(file)) continue
    await fsp.copyFile(path.join(iconsSource, file), path.join(iconsTarget, file))
    iconCount++
  }
}

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Agent Session Cleaner</string>
  <key>CFBundleDisplayName</key><string>Agent Session Cleaner</string>
  <key>CFBundleIdentifier</key><string>local.agent-session-cleaner</string>
  <key>CFBundleVersion</key><string>0.2.0</string>
  <key>CFBundleShortVersionString</key><string>0.2.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>AgentSessionCleaner</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
</dict>
</plist>
`
await fsp.writeFile(path.join(contentsDir, 'Info.plist'), plist, 'utf8')

const swiftFiles = (await fsp.readdir(sourcesDir))
  .filter((f) => f.endsWith('.swift'))
  .map((f) => path.join(sourcesDir, f))
if (swiftFiles.length === 0) throw new Error('no Swift sources found')

const binary = path.join(macosDir, 'AgentSessionCleaner')
execFileSync('swiftc', [
  '-O',
  '-o', binary,
  ...swiftFiles,
], { stdio: 'inherit' })
await fsp.chmod(binary, 0o755)

// ad-hoc 签名在 macOS 上几乎必然可用；失败意味着构建环境异常（缺 CLT /
// 签名器错误），产出的 arm64 app 会被内核拒绝启动——必须显式报错，不能
// 以"成功"假象退出 0。
execFileSync('codesign', ['--force', '--sign', '-', appDir], { stdio: 'inherit' })

const kb = (await fsp.stat(binary)).size / 1024
console.log(`wrote ${appDir}`)
console.log(`  binary ${Math.round(kb)} KB · engine ${Math.round(bundle.length / 1024)} KB · icons ${iconCount}`)
