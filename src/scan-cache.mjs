// 扫描缓存：按 mtime+size 指纹缓存会话的标题/cwd/项目，避免每次扫描重复
// 解析头尾记录（大会话库的扫描耗时以数量级改善）。缓存只影响展示元数据，
// 不影响任何清理决策；写入原子替换，条目数上限截断。

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { quarantineRoot } from './safety.mjs'

const CACHE_LIMIT = 8000

// 标题 / cwd / 项目的提取规则变了就递增。条目的命中判定只看会话文件的
// mtime+size，文件没动的会话会一直复用旧条目——不升版本，新规则对存量会话
// 永远不生效（例如修正了某个来源的 cwd 取法，界面上却还是旧项目名）。
//   2  上游同步：Qwen 标题 / cwd 取法、各来源布局项目名、Kimi cwd 映射。
const CACHE_VERSION = 2

function cacheFile(home) {
  return path.join(quarantineRoot(home), 'scan-cache.json')
}

export async function loadScanCache(home) {
  try {
    const doc = JSON.parse(await fsp.readFile(cacheFile(home), 'utf8'))
    if (doc && typeof doc === 'object' && doc.version === CACHE_VERSION
      && doc.entries && typeof doc.entries === 'object') {
      return { entries: doc.entries, dirty: false }
    }
  } catch { /* 无缓存/损坏/旧版本：空缓存起步 */ }
  return { entries: {}, dirty: false }
}

export async function saveScanCache(home, cache) {
  if (!cache || !cache.dirty) return
  let pairs = Object.entries(cache.entries)
  if (pairs.length > CACHE_LIMIT) {
    pairs.sort((a, b) => String(b[1]?.at ?? '').localeCompare(String(a[1]?.at ?? '')))
    pairs = pairs.slice(0, CACHE_LIMIT)
    cache.entries = Object.fromEntries(pairs)
  }
  // 尽力而为：缓存只影响展示元数据，写不进去（应用数据目录只读、磁盘满）
  // 不该让扫描 / 清理 / 预览整体失败——此前这里一抛，整个界面就只剩一条
  // "EACCES … scan-cache.json.tmp-…"。真正的写入（隔离、备份、日志）各有各的报错。
  try {
    const temp = `${cacheFile(home)}.tmp-${process.pid}-${Date.now()}`
    await fsp.mkdir(path.dirname(cacheFile(home)), { recursive: true })
    await fsp.writeFile(temp, JSON.stringify({ version: CACHE_VERSION, entries: cache.entries }), 'utf8')
    await fsp.rename(temp, cacheFile(home))
    cache.dirty = false
  } catch (err) {
    console.error(`⚠ 扫描缓存未能写入（不影响清理，只是扫描会慢一些）: ${err && err.message ? err.message : err}`)
  }
}
