// Deletion guardrails. Every artifact must live strictly inside its declared
// source root, must exist, and must not be a symlink (or resolve through one).

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { isInside, lstatOrNull, pathApi } from './util.mjs'

async function realpathOrNull(p) {
  try {
    return await fsp.realpath(p)
  } catch {
    return null
  }
}

export async function validateArtifact(artifact, { platform = process.platform } = {}) {
  if (!artifact || !Array.isArray(artifact.paths) || artifact.paths.length === 0) {
    throw new Error('工件没有可操作路径')
  }
  if (!artifact.root) throw new Error('工件缺少安全根')
  const api = pathApi(platform)
  const root = api.resolve(String(artifact.root))
  const rootStat = await lstatOrNull(root)
  if (!rootStat) throw new Error(`安全根不存在: ${root}`)
  // A symlink at the source root would silently redefine the safety boundary to
  // whatever it points at (including '/'). Source roots are configuration values;
  // require them to be the real directory the user selected.
  if (rootStat.isSymbolicLink()) throw new Error(`安全根不能是符号链接: ${root}`)
  const rootReal = await realpathOrNull(root)
  if (!rootReal) throw new Error(`无法解析安全根: ${root}`)

  for (const raw of artifact.paths) {
    const target = api.resolve(String(raw))
    if (target === root) throw new Error(`拒绝操作安全根本身: ${target}`)
    if (!isInside(root, target, platform)) {
      throw new Error(`拒绝操作安全根之外的路径: ${target}（根: ${root}）`)
    }
    if (target === api.parse(target).root) throw new Error(`拒绝操作文件系统根: ${target}`)

    const st = await lstatOrNull(target)
    if (!st) throw new Error(`路径不存在: ${target}`)
    if (st.isSymbolicLink()) throw new Error(`拒绝操作符号链接: ${target}`)

    const real = await realpathOrNull(target)
    if (!real) throw new Error(`无法解析真实路径: ${target}`)
    if (!isInside(rootReal, real, platform)) {
      throw new Error(`拒绝操作经符号链接逃逸的路径: ${target} -> ${real}`)
    }
  }
  return true
}

export function quarantineRoot(home, platform = process.platform) {
  const api = pathApi(platform)
  return api.join(home, '.agent-session-cleaner')
}
