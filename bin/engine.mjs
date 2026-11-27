#!/usr/bin/env node
// 引擎入口：仅供 dist\AgentSessionCleaner.exe（GUI）与测试内部调用。
// 用户界面只有 GUI，这里不再提供交互式终端命令。

import { main } from '../src/engine.mjs'

main(process.argv.slice(2))
