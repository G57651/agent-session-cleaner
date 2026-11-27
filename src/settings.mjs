// 用户设置：默认存放在 ~\.agent-session-cleaner\settings.json。
// 四类位置都可自定义：
//   backupDir     数据库备份目录（默认 <终端文件目录>\db-backups）
//   logDir        运行日志目录（默认 <终端文件目录>\logs）
//   quarantineDir 隔离区目录（默认 ~\.agent-session-cleaner\quarantine）
//   settingsFile  设置文件本身（默认 ~\.agent-session-cleaner\settings.json）
// 设置文件被改到别处时，在默认位置写一个 location.json 指针，保证下次仍能找到。

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const SETTINGS_DEFAULTS = Object.freeze({
  // 自动把每次删除/恢复会话的操作写入活动日志（默认开启）
  activityLog: true,
  // 日志目录覆盖；null = 用默认位置（终端文件所在目录下的 logs\）
  logDir: null,
  // Agent 展示方式：'tabs'（分段标签栏）| 'rail'（侧边图标栏）
  agentView: 'tabs',
  // 删除库内会话前先整库备份（默认开启；关闭后删除不可恢复）
  backupBeforeDelete: true,
  // 数据库备份目录覆盖；null = 终端文件所在目录下的 db-backups\
  backupDir: null,
  // 隔离区目录覆盖；null = ~\.agent-session-cleaner\quarantine\
  quarantineDir: null,
})

export function defaultStateDir(home = os.homedir()) {
  return path.win32.join(home, '.agent-session-cleaner')
}

export function defaultSettingsFile(home = os.homedir()) {
  return path.win32.join(defaultStateDir(home), 'settings.json')
}

// 兼容旧调用（测试/展示默认路径）
export function settingsFile(home = os.homedir()) {
  return defaultSettingsFile(home)
}

function pointerFile(home = os.homedir()) {
  return path.win32.join(defaultStateDir(home), 'location.json')
}

function normalizeDir(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? path.win32.resolve(trimmed) : null
}

// 解析实际使用的设置文件路径：环境变量 > 指针文件 > 默认位置
export async function settingsFilePath(home = os.homedir(), env = process.env) {
  if (env && env.ASC_SETTINGS_FILE) return path.win32.resolve(env.ASC_SETTINGS_FILE)
  const text = await fsp.readFile(pointerFile(home), 'utf8').catch(() => null)
  if (text) {
    try {
      const parsed = JSON.parse(text)
      if (typeof parsed?.settingsFile === 'string' && parsed.settingsFile.trim()) {
        return path.win32.resolve(parsed.settingsFile)
      }
    } catch { /* 指针损坏则回退默认 */ }
  }
  return defaultSettingsFile(home)
}

function normalize(parsed) {
  return {
    activityLog: parsed.activityLog !== false,
    logDir: normalizeDir(parsed.logDir),
    agentView: parsed.agentView === 'rail' ? 'rail' : 'tabs',
    backupBeforeDelete: parsed.backupBeforeDelete !== false,
    backupDir: normalizeDir(parsed.backupDir),
    quarantineDir: normalizeDir(parsed.quarantineDir),
  }
}

export async function loadSettings(home = os.homedir(), env = process.env) {
  const file = await settingsFilePath(home, env)
  const text = await fsp.readFile(file, 'utf8').catch(() => null)
  let parsed = {}
  if (text) {
    try { parsed = JSON.parse(text) } catch { parsed = {} }
    if (!parsed || typeof parsed !== 'object') parsed = {} // JSON 'null' 穿透防护
  }
  return normalize(parsed)
}

export async function saveSettings(home, patch, env = process.env) {
  const current = await loadSettings(home, env)
  const next = { ...SETTINGS_DEFAULTS, ...current, ...patch }
  const file = await settingsFilePath(home, env)
  await fsp.mkdir(path.win32.dirname(file), { recursive: true })
  // 原子写：临时文件+rename，崩溃/断电不截断 JSON
  const tmpFile = file + '.tmp-' + process.pid
  await fsp.writeFile(tmpFile, JSON.stringify(next, null, 2) + '\n', 'utf8')
  await fsp.rename(tmpFile, file)
  return next
}

// 迁移设置文件到新位置（写指针），避免"设置里改设置文件位置"的死锁。
// 旧位置的设置文件在成功写入新位置后删除，等同于"把设置文件搬到新目录"。
export async function setSettingsFile(home, target, env = process.env) {
  const resolved = path.win32.resolve(String(target))
  if (!/\.json$/i.test(resolved)) throw new Error('设置文件必须是 .json 文件')
  const pointerFileCheck = path.win32.join(path.win32.dirname(resolved), 'location.json')
  if (resolved.toLowerCase() === pointerFileCheck.toLowerCase()) throw new Error('设置文件不能命名为 location.json（与位置指针文件冲突）')
  const oldFile = await settingsFilePath(home, env)
  const current = await loadSettings(home, env)
  await fsp.mkdir(path.win32.dirname(resolved), { recursive: true })
  await fsp.writeFile(resolved, JSON.stringify({ ...SETTINGS_DEFAULTS, ...current }, null, 2) + '\n', 'utf8')
  const sameFile = resolved.toLowerCase() === path.win32.resolve(oldFile).toLowerCase()
  if (resolved.toLowerCase() === defaultSettingsFile(home).toLowerCase()) {
    await fsp.rm(pointerFile(home), { force: true })
  } else {
    await fsp.mkdir(defaultStateDir(home), { recursive: true })
    await fsp.writeFile(pointerFile(home), JSON.stringify({ settingsFile: resolved }, null, 2) + '\n', 'utf8')
  }
  if (!sameFile) await fsp.rm(oldFile, { force: true })
  return resolved
}
