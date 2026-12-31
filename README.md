# Agent Session Cleaner（Mac 原生版）

把 [dsh-chat-import](https://github.com/Nwflower/dsh-chat-import) 的「本地会话发现层」思路在 Mac 端**全部重写**为一个原生 GUI 工具：**AppKit 原生窗口 + 内部 Node JSON 引擎**。与 Windows 版功能对齐：

- 原生窗口内按 **Agent → 项目文件夹 → 会话** 分层展示
- 窗口内勾选（文件会话 + ZCode/Goose/Zed/Crush/Hermes/Trae 等**共享库的库内会话**）
- 「清理选中」→ 原生对话框二次确认 → 文件进隔离区，库内会话**先整库备份再事务删除**
- 隔离区窗口：恢复最近清理 / 恢复选中批次 / 删除选中批次 / 按份恢复库内备份
- 「恢复最近清理」按运行日志撤销最近一次清理：恢复它的文件批次，并只把它删掉的库内会话从那次清理自己的备份里补回
- 运行日志窗口（JSONL，按月分文件，可筛选 / 删除记录 / 清空）+ 设置（日志开关、备份、数据目录、Agent 展示方式）
- 健康检查、统计（按 Agent / 按月）
- 没有用户 CLI、没有浏览器、没有本地 HTTP 服务

> 唯一用户入口：`dist/AgentSessionCleaner.app`。引擎（`bin/engine.mjs`）只被 GUI 内部调用。

---

## 1. 快速开始

```bash
cd agent-session-cleaner
npm run build:app      # 首次或代码变更后执行
open dist/AgentSessionCleaner.app
```

要求：系统 Node.js **≥ 22.13**（库内清理使用 `node:sqlite`）。本机为 v24 时满足。
应用启动时会自动定位 Node：按 `NODE_BIN` → 当前 `PATH` → Homebrew / 官方安装位置 → volta / mise / asdf → nvm 已装版本（从新到旧）的顺序**逐个验证版本**，取第一个达标的；都太旧时才报「版本过旧」并列出找到的版本，最后再问一次登录 shell。装过多个 Node（旧版留在 `/usr/local/bin`、日常用 nvm 的新版）时不会再因为先撞见旧版而打不开。

窗口流程：

```text
启动 → 自动扫描 → Agent 标签栏/侧边栏 → 项目文件夹 → 会话（标题/大小/时间/路径）
勾选 → 「清理选中」→ NSAlert 二次确认 → 文件隔离 + 库内备份删除 → 列表自动刷新
```

## 2. 界面功能

| 按钮 | 作用 |
|---|---|
| 清理选中 | 文件会话 → 隔离区；库内会话 → 整库备份 + 事务删除（二次确认） |
| 隔离区 | 隔离区与恢复窗口：恢复最近清理 / 恢复选中批次 / 删除选中批次（不可恢复，确认框会点名要删的批次）/ 选中一份库内备份「恢复此备份」（写主库前先确认快照时间与目标主库） |
| 扫描 | 重新扫描全部来源，刷新会话树 |
| 查看日志 | 运行日志窗口：按动作筛选、看每条记录的明细、删除选中记录、清空日志 |
| 统计 | 聚合活动日志：清理次数 / 释放空间 / 按 Agent 分布 / 按月趋势（切回窗口时自动刷新） |
| 健康检查 | 来源根、隔离区可写性、磁盘剩余、`node:sqlite` 可用性、上游同步状态 |
| 取消 | 中断当前的扫描 / 预览 / 统计等只读操作；清理 / 恢复 / 删除做到一半被打断会跳过引擎的回滚，所以不接受取消 |
| 设置 | **运行日志开关（默认开启）**、**删除前备份**开关、**备份保留份数**（超出自动裁剪最旧快照，0 = 不限制；输入框失焦即保存）、Agent 展示方式（分段标签栏 / 侧边图标栏）、隔离区 / 备份 / 日志目录（可迁移，已有数据一并搬过去） |

筛选复选框（变化后自动重扫）：忽略时间/大小、包含子代理、包含日志/缓存、包含共享索引来源、包含活跃会话。

会话行右键菜单：在访达中显示、**预览会话内容**（文件会话的首尾消息只读窗口；库内会话与整库条目没有可预览的记录，菜单置灰）、**保护此会话**（受保护会话永久不可选、清理时被硬拒绝，可随时取消保护）。

清理确认框会先说明这一批里有哪些特殊情况（库内会话是否备份、整库清理、仍在使用中），再逐条列出明细；勾选很多时明细只列前 12 项并写明其余项数（全部列出会让确认框高过屏幕、按钮点不到）。

窗口的初始尺寸按屏幕可见区域夹取（13 寸 MacBook 默认缩放下主窗口不会再顶出屏幕），主窗口最小 720pt 宽；会话行的时间 / 体积列用相对约束排在右侧，窗口拖窄时先截断标题与路径，不会把这两列裁掉。

引擎调用在同一时刻只跑一个进程（其余排队，界面正在等的那次优先），设置保存与保护清单不会互相覆盖。清理 / 恢复 / 删除类命令不设超时；只读命令超时（默认 10 分钟）或被取消时按「已取消 / 超时」如实提示，不算失败。

## 3. 安全模型

1. 只操作登记过的安全根；根本身、根外路径、symlink 一律拒绝。
2. GUI 的「清理选中」有原生对话框二次确认；引擎 `clean` 必须带 `--selection --apply --yes`。
3. 文件会话默认进 `~/.agent-session-cleaner/quarantine/<批次>/`，可恢复。
4. 活跃会话默认排除：文件会话 1 小时内有 `.lock` 或最近 10 分钟有写入；库内会话最近 10 分钟有写入；整库清理来源（Trae / Doubao）的库文件最近 10 分钟有写入（说明对应应用正在运行）同样视为使用中。
5. 库内删除前默认**整库备份**（`VACUUM INTO`，失败回退文件复制），事务失败自动回滚；可在设置里关闭「删除前备份」（关闭后库内删除不可恢复，确认对话框会红色警示）。
6. 一次清理是原子的：动任何文件之前先对全部库与 Cline 索引库预检（可识别、可写、未占用、无运行中会话）；任何一步失败都整体撤销——已隔离的文件搬回原位、已提交的库内删除与索引删除从刚生成的备份补回，并在错误信息里如实列出未能撤销的部分。清理开始前引擎会重新扫描，不再满足筛选条件的文件会话一律拒绝。
7. 磁盘释放是显式的：在隔离区窗口「删除选中批次」才真正删除隔离副本。
8. 恢复是逐条进行的：一个条目恢复失败（原路径已被占用、隔离副本被外部删掉）不影响同批次其余会话与库内部分，失败项逐条带原因显示；一项都没恢复成时整体按失败报出。多批次恢复 / 删除逐批记错，已成功的批次如实计数。
9. 隔离区目录与备份目录不能相同或互相嵌套（裁剪旧备份时不能碰到隔离批次）；清理前若还有没落盘的设置（例如刚切换了「删除前备份」），会先写完再开始，确认框里承诺的和引擎实际读到的保持一致。设置保存失败时界面开关会回退到真实值并弹窗提示。

数据位置（默认在用户目录下，隔离区 / 备份 / 日志目录可在设置里迁移，已有数据一并搬过去）：

```text
~/.agent-session-cleaner/
  quarantine/<批次>/   # 文件会话隔离区 + manifest
  history/<批次>/      # 审计记录
  db-backups/<时间戳>/ # 库内删除前的整库备份
  index-backups/<时间戳>/ # 同步清理索引（Cline/Codex/Continue/OpenClaw/WorkBuddy）前的索引快照
  logs/activity-YYYY-MM.jsonl
  scan-cache.json     # 标题/cwd 解析缓存（只影响展示；写不进去只告警，不影响扫描与清理）
  settings.json       # 记录目录迁移历史，迁移后仍能按日志找到当年的备份与批次
```

## 4. 扫描路径

来源、布局、侧车索引与子代理过滤规则来自 dsh-chat-import 的 discovery registry，并在 Mac 端重写：

| 类型 | 来源 |
|---|---|
| 文件/目录 | Claude（含 fork 头尾校验）、Codex（需 `session_meta`，subagent rollout 归为子代理，`.jsonl.zst` 同样按内容校验；同一 thread 的分页 rollout 合并为一个会话，整链清理 / 恢复）、Cursor、Gemini、Antigravity（含 annotations）、Reasonix（桌面/CLI 双布局 + meta 侧车）、Grok Build（目录含 `summary.json` 即会话）、OpenClaw、Pi、oh-my-pi、jcode（`session_*.json` 快照，上游 0.26.8）、Hermes、Kimi（项目名经 `kimi.json` / `workspaces.json` 从 md5 目录名还原）、Qoder/Qoder-CN、WorkBuddy、Qwen（文件名主干须等于记录里的 sessionId；同会话的双 slug 副本合并，一起清理 / 恢复）、CodeBuddy（含 `.meta.json`）、Cherry Studio（Claude 形态双布局）、Continue（需 sessionId+history）、Cline（目录会话，伴生随目录移动）、DSH（V3/V4 代次标签；已知工作区兼容 0.4 的 `$DSH_HOME/storages/workspace.json`，上游 0.27.0）、Vibe、CodeArts（桶布局两层下钻，跳过子代理线程）、Copilot VS Code、Copilot CLI |
| 共享库（可库内清理） | ZCode、ZCode 任务台账（tasks-index，联动 CLI 会话）、opencode、MiMo Code、Kilo Code、TeleAgent（opencode-v1/v2；路径口径同上游 0.26.9：TELEAGENT_HOME > XDG_DATA_HOME/TeleAgent > ~/.local/share/TeleAgent）、Trae CN 新版 `ModularData/ai-agent/database.db`（上游 0.26.10；SQLCipher 加密库暂只报告，明文库支持库内删除/恢复）、Goose、Zed、Crush、Hermes、openCoWork/NextCoWork（双 schema） |
| 共享库（整库隔离，可恢复） | Trae（`state.vscdb` 整体键值存储，不做库内改写；含 `User/state.vscdb`、`workspaceStorage/state.vscdb`、各工作区与 `globalStorage` 下的库）、Doubao（Chromium LevelDB，不做库内改写） |
| 日志/缓存（可选） | ZCode log/rollout、Qoder logs、DSH cache 等 |

## 5. 架构

```text
dist/AgentSessionCleaner.app        唯一用户入口（AppKit 原生窗口）
  └─ macapp/Sources/                窗口、会话树、筛选、设置、日志、NSAlert 二次确认
  └─ macapp/Tools/                  测试工具（ContractSmoke / ViewModelSmoke，不进 .app）
      └─ Resources/engine.cjs       内嵌 Node 引擎（esbuild CJS bundle）
          └─ bin/engine.mjs → src/engine.mjs   内部 JSON 命令：
                inventory / clean / restore / restore-db / purge / doctor / settings / log
                ├─ src/registry.mjs    来源表（POSIX + 平台参数化）
                ├─ src/collect.mjs     有界头/尾读取 + 内容自拒校验
                ├─ src/scan.mjs        测量与候选筛选
                ├─ src/inventory.mjs   轻量标题/cwd/项目解析 → Agent → 项目 → 会话
                ├─ src/dbstore.mjs     共享库列举/备份/事务删除/恢复
                ├─ src/quarantine.mjs  隔离/恢复/purge
                ├─ src/prefs.mjs       设置（~/.agent-session-cleaner/settings.json）
                └─ src/journal.mjs     运行日志
```

GUI 与引擎之间只传 **id 清单**：每次执行前引擎会重新扫描、逐项校验（仍存在、仍可选、非只读/活跃），失败即拒绝执行。

## 6. 开发与打包

```bash
npm install          # 安装 esbuild（打包引擎用）
npm run build:app    # 重新打包 .app（esbuild + swiftc + codesign -）
npm test             # 全部回归（都在一次性 HOME 上跑，不碰真实数据）
```

| 回归 | 覆盖 |
|---|---|
| `npm run test:api` | 模块 API 冒烟：把 `src/*.mjs` 的**每一个导出函数**都在一次性 HOME 上真实调用一遍（各库家族的删除 / 恢复级联、索引改写、清单归一、日志读写…）；带"新增导出必须被覆盖"的守卫，并断言测试全程没有写进真实 HOME |
| `npm run test:probe` | 边界探针：同 id 多副本恢复、覆盖守卫、跨月日志删除、Codex 根目录索引、恢复与库内删除的关联（含旧格式日志 / 无日志回退）、目录迁移失败不留半迁移、迁移后的恢复、日志缺失时的按批恢复、没有隔离批次时的库内恢复、幽灵条目、隔离区 / 备份目录互斥、清单归一、日志写入失败告警、迁移同名冲突、应用数据目录只读 |
| `npm run test:e2e` | 端到端：inventory → clean → restore → purge → settings → doctor 全循环，含清理原子性（索引失败 / 只读库预检 / 事务中途失败的自动撤销）、整库"使用中"判定、`.jsonl.zst` 压缩归档、Codex 分页链 / Qwen 双副本的整链清理与恢复、库结构升级后的恢复、Antigravity / Kimi 新布局 / Cursor 分组 / WorkBuddy 索引同步、同名项目不并组 |
| `npm run test:contract` | 引擎每条命令的真实 JSON 输出，用 GUI **真实的** Codable 模型解码：驱动（`macapp/Tools/ContractSmoke/main.swift`）与 `macapp/Sources/EngineClient.swift` 一起编译，不再手抄副本；另把"可选字段全删掉"的旧输出也解一遍，并检查界面依赖的语义形状 |
| `npm run test:vm` | 界面冒烟（`macapp/Tools/ViewModelSmoke/main.swift`）：无界面驱动真实的视图模型与窗口控制器——启动是否真的会扫描并结束忙状态、操作结果留在状态行、搜索过滤下项目行勾选范围、确认框明细封顶、设置连续切换不丢更新 / 保存失败回退、引擎行与失败文案、取消只认前台调用、多批次逐批记错、窄窗口下行内时间 / 体积列不被裁掉、选中 Agent 只出现一行标题、扫描中打开的统计窗口会自行补数据、日志控制台上限、文件已消失时的右键菜单、Node 多版本选择、各子窗口布局与刷新 |
| `npm run test:storage` | 存储层边界（`scripts/probe-storage.mjs`）：库内删除 / 备份 / 恢复、索引改写、隔离区搬移与清理、设置与日志文件在异常输入下的行为 |
| `npm run test:inventory` | 清单层边界（`scripts/probe-inventory.mjs`）：各来源布局、异常文件（二进制 / 截断 / 非法 UTF-8 / 超长行）、标题与项目分组、扫描缓存（损坏 / 旧版本） |

## 7. 已知限制

- 库内删除要求 **Node ≥ 22.13**（`node:sqlite`）；版本过旧时 GUI 会提示。
- Trae / Doubao 的整库清理需要先关闭对应应用（库文件 10 分钟内有写入会判为使用中，勾选「包含活跃会话」才可选）；其备份是整库快照，不能按会话合并恢复。
- Doubao（LevelDB）只支持整库隔离，不做库内改写。
- 轻量解析标题：读头尾/索引/meta/SQLite 摘要，不还原完整对话；少数来源会回退首问或 session id。会话记录里没有工作目录时，项目名从目录布局回退，取法与上游一致：Claude / Qoder / Cursor / Reasonix / Cherry Studio 的 slug 按 `-`→`/` 解码后取最后一段（`my-project` → `project`；slug 本身无法区分 `/my/project` 与 `/my-project`；Claude / Cherry Studio 先尝试在 `~/.claude.json` 的已知项目里对上真实路径）；WorkBuddy / CodeBuddy 的目录名是 cwd 的不可逆编码（哈希 / projectKey），原样显示；Kimi 经 `state.json` / `kimi.json` / `workspaces.json` 还原，还原不了才显示 md5 目录名；DSH 只还原 `~XXXX` 转义；Codex 显示 `YYYY/MM`，OpenClaw 显示 agent 名，Antigravity 显示 `antigravity`。这类会话仍按各自的项目目录或 cwd 分组，不会与别的项目并成一组。
- 上游用于还原真实工作目录的那一层（Cursor 的 composer 登记册与 slug 贪心解码、Reasonix 按磁盘存在性解码 slug）没有移植——它服务于导入时选择落点工作区，本项目只拿 cwd 作项目名，所以 Cursor / Reasonix 的会话没有记录内 cwd 时显示 slug 末段。
- Codex 子代理 rollout（`thread_source=subagent` / `source.subagent`）与 Claude 的 `agent-*.jsonl` 同口径归为子代理：默认隐藏，勾选「包含子代理」后列出并可清理；清理主会话不会带上它的子代理 rollout。
- Codex 解不出内容的 `.jsonl.zst`（损坏 / 截断 / 首行超长）仍按 `rollout-` 文件名认领：上游是导入工具，读不出就跳过；清理工具得让它可见，否则这部分归档永远清不掉。
- 会话内容预览只针对文件会话；库内会话、整库条目、日志 / 缓存目录没有可预览的记录。
- 共享索引来源（Cline/Codex/Continue/OpenClaw/Reasonix）默认不进候选，需要勾选「包含共享索引来源」；清理时会同步移除对应的索引条目（Cline `sessions.db`、Codex `session_index.jsonl`、Continue/OpenClaw `sessions.json`、WorkBuddy `workbuddy.db`）。**恢复文件会话不会把索引条目加回**——Cline/Continue/OpenClaw/WorkBuddy 可能不再列出已恢复的会话，Codex 只是丢失自定义线程名。
- 「恢复最近清理」「恢复选中批次」靠运行日志把文件批次与库内删除关联起来；关闭运行日志或删掉对应日志记录后，只恢复文件并在窗口里明说（「恢复最近清理」另会尝试最新一份库备份），库内会话需在隔离区窗口用「恢复此备份」按份恢复。运行日志写不进去时清理照常完成，但会在日志控制台里留一条 ⚠。
- 长路径（>260 字符）与 OneDrive/iCloud 重定向目录未专门处理。

## 8. 许可

MIT。路径布局与发现思路改编自 [dsh-chat-import](https://github.com/Nwflower/dsh-chat-import)（MIT, Copyright (c) 2026 Nwflower / Scarlett），详见 `NOTICE.md`。
