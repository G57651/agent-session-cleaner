// 终端输出（仅剩恢复结果的可读打印；扫描/清理结果由 GUI 呈现）。

import { shortPath } from './util.mjs'

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR
const ansi = (code) => (value) => (useColor ? `\u001b[${code}m${value}\u001b[0m` : String(value))
const dim = ansi('2')
const bold = ansi('1')
const green = ansi('32')

export function printRestoreResult(results, { home = '', platform = process.platform } = {}) {
  const restored = results.filter((r) => r.restored)
  const skipped = results.filter((r) => r.skipped)
  console.log()
  console.log(green(bold(`已恢复 ${restored.length} 项`)) + (skipped.length ? dim(`，跳过 ${skipped.length} 项（已恢复过）`) : ''))
  for (const result of restored) {
    console.log(`  ${result.item.id}  ${shortPath(result.item.primary, home, platform)}`)
  }
  console.log()
}
