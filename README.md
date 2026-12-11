# Agent Session Cleaner

![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D6?logo=windows11&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-22.13%2B-339933)
![License](https://img.shields.io/github/license/G57651/agent-session-cleaner)

把 [dsh-chat-import](https://github.com/Nwflower/dsh-chat-import) 的「本地会话发现层」抽出来，做成一个**独立、可安全清理 Windows 上 AI agent 会话数据**的图形界面工具。

- Windows：双击即用（已在本机实测）
- **零运行时依赖**：`AgentSessionCleaner.exe` 内置 Node.js 运行时，用户不需要安装 Node.js，也不需要命令行
- Windows 原生图形界面（WPF 窗口，无浏览器、无本地服务）：窗口内勾选，直接调用清理引擎
- 默认只扫描、不删除；清理默认进隔离区，可一键恢复

> 唯一的用户入口是 `dist\AgentSessionCleaner.exe`。没有 CMD 窗口、没有终端命令、没有交互菜单——引擎（`bin/engine.mjs`）只被 GUI 内部调用。

## 0. 发布物

从 [Releases](https://github.com/G57651/agent-session-cleaner/releases/latest) 下载最新 `AgentSessionCleaner.exe`，或用 `npm run build:exe` 从源码自行生成。

`dist\AgentSessionCleaner.exe`（约 38 MB）是完整发布物：

- 单文件、双击直接打开 GUI，不弹黑框；
- 内置 Node.js v26 运行时与全部应用代码，首次启动解压到 `%LOCALAPPDATA%\AgentSessionCleaner\runtime\<内容哈希>\`，之后直接复用（更新 EXE 才会重新解压）；
- 单实例：重复双击只会把已打开的窗口提到前台；
- 高 DPI 感知（PerMonitorV2），125% / 150% 缩放下界面不糊；
- 只依赖 Windows 自带的 .NET Framework 4.x 与 Windows PowerShell 5.1（Win10/11 默认就有）。

---

## 1. 快速开始（Windows）

双击 `dist\AgentSessionCleaner.exe`：

```text
→ Agent 展示方式二选一（「设置」里切换，默认分段标签栏）：
   · 分段标签栏——会话树上方的官方图标标签，选中项蓝字 + 下划线
   · 侧边图标栏——窗口左侧竖排官方图标（类似 VS Code 活动栏），悬停显示名称与数量
→ 点 Agent 只看该客户端的会话，「全部」恢复完整列表（选择跨扫描保留）
→ 窗口内勾选（文件会话 + ZCode 等共享库的库内会话）；支持一键全选：
   每个 Agent 标题行有「全选」复选框，勾选即选中该 Agent 下全部可选条目；
   「全部」视图顶部另有「全选（全部 Agent）」作用于所有 Agent
→ 点「清理选中」→ 窗口内 MessageBox 二次确认
→ 调用清理引擎：文件 → 隔离区；库内会话 → 先自动整库备份再事务删除
→ 备份文件放在「EXE 所在目录\db-backups\」，与 EXE 放在一起
→ 每次删除/恢复自动记入「EXE 所在目录\logs\」运行日志（可关，见「设置」）
→ 结果写回窗口底部日志，扫描列表自动刷新
```

窗口按钮：

| 按钮 | 作用 |
|---|---|
| 扫描 | 重新扫描全部来源，刷新会话树 |
| 清理选中 | 把勾选的会话移进隔离区 / 删除库内会话（二次确认） |
| 隔离库 | 独立窗口管理隔离条目：顶部 **Agent 分段式标签**（与主窗口同款样式，全部 / CodeBuddy / TRAE CN / WorkBuddy / ZCode…）+ 标题行（工具名 + 条目数 + **「全选」复选框**，勾选即当前视图全部条目），下方批次 → 条目树 + 勾选框；支持**逐条恢复 / 逐条永久删除**（含清空 30 天前的批次）；**只显示未恢复的条目**——已恢复的自动隐藏，条目全部恢复的批次一并隐藏 |
| 清空加密库 | ⚠ 整库清空加密会话库（如 TRAE 新版 database.db）——加密库无法按会话拆分，只能整库删除，需输入确认词 |
| 健康检查 | 来源根、隔离区可写性、磁盘剩余 |
| 查看日志 | 弹出独立窗口，**双栏视图**：左栏每条日志一行摘要（时间 + 动作 + 结果，最新在最上），右栏显示选中条目的完整明细（涉及条目、路径、备份位置）；支持刷新与打开日志目录 |
| 设置 | 设置对话框：运行日志开关、Agent 展示方式、**删除前备份**（默认开启），以及**四类存储位置**（数据库备份 / 运行日志 / 隔离区 / 设置文件）——四项都可自定义：「更改…」选新目录、「默认」恢复原路径、「打开」在资源管理器定位 |

**全选**：每个 Agent 标题行右侧有「全选」复选框——勾选/取消即联动该 Agent 下**全部可选条目**（含项目会话、TRAE 宝、日志/缓存；「只报告」「使用中」的条目没有复选框，不参与全选）；「全部」视图顶部另有「全选（全部 Agent）」作用于当前视图所有 Agent。两种全选都与逐条手工勾选走同一事件链，状态栏计数实时同步。

**打开目录**：在会话行或项目行上**右键** → 「在资源管理器中打开会话目录 / 项目目录」，库内会话还提供「在资源管理器中显示」直接定位 .db 文件。

所有按钮带官方系统图标（Segoe MDL2）、悬停/按压/禁用三态与完整悬停说明；「清空加密库」为红色危险样式；筛选复选框均有详细悬停说明（默认值 / 纳入范围 / 风险提示）；扫描期间锁定全部操作按钮，状态栏显示扫描耗时。

筛选复选框（勾选变化后自动重新扫描）：

| 复选框 | 默认 | 说明 |
|---|---|---|
| 忽略时间/大小限制 | 开 | 不按「90 天 / 10 MB」过滤，列出全部会话 |
| 包含子代理 | 关 | Claude `agent-*`、Qoder/CodeBuddy `subagents/` 等 |
| 包含日志/缓存 | 关 | 已知日志/缓存目录（ZCode log/rollout、Qoder logs、DSH cache…） |
| 包含共享索引来源 | 关 | Cline / Codex / Continue / OpenClaw 这类带共享索引的来源（索引不会同步更新，可能留下空条目） |
| 显示活跃会话 | 关 | **仅查看**：列出最近 1 小时内仍有 `.lock` 的会话（库内为 10 分钟内有写入）。一律不可清理，标「使用中·不可清理」 |

重新打包：

```bash
npm run build:exe
```

> 构建机需要 Windows + Node.js 22.13+ + .NET Framework 4.x（`csc.exe`，Win10/11 自带）。构建脚本会把 Node 运行时、引擎 bundle、WPF 脚本和图标一起压进 EXE。`npm run build:gui` 仍保留旧的 `.cmd` 开发产物，但**不再是对外发布方式**。

---

## 2. 数据库备份位置

库内会话（ZCode / Goose / Zed / Crush / Hermes / Trae 等）删除前会先做整库备份，位置跟随「当前终端文件」：

| 启动方式 | 备份位置 |
|---|---|
| 双击 `dist\AgentSessionCleaner.exe` | 该 EXE 所在目录下的 `db-backups\<时间戳>\` |
| EXE 位于只读目录（如 `Program Files`） | `%LOCALAPPDATA%\AgentSessionCleaner\data\db-backups\` |
| 直接运行引擎（测试/调试） | 引擎入口文件所在目录下的 `db-backups\` |
| 设置环境变量 `ASC_BACKUP_DIR` | 该目录（显式覆盖，优先级最高） |

- 恢复：GUI「恢复最近清理」按钮，按备份文件名自动匹配主库。
- 兼容：若新位置没有任何备份，恢复时会回退查旧布局 `~\.agent-session-cleaner\db-backups\`。
- EXE 启动器会把自身目录通过 `ASC_LAUNCH_DIR` 传给引擎；把 EXE 复制到哪里，备份就跟到哪里。

## 3. 删除前备份（设置）

默认**开启**。开启时，删除库内会话（ZCode / Trae / Goose 等共享库）前会先把整个数据库备份到「数据库备份」目录，可用「恢复最近清理」找回。
关闭后：库内会话直接删除、不生成备份，**删除后无法恢复**（设置页会显示红色警告，清理确认框和完成提示也会提示；文件会话仍进隔离区，可恢复）。

## 4. 自定义存储位置（设置）

数据库备份、运行日志、隔离区、设置文件**四项都能改到任意目录**：

| 项目 | 默认位置 | 修改方式 |
|---|---|---|
| 数据库备份 | `<EXE 所在目录>\db-backups\` | 设置 →「更改…」 |
| 运行日志 | `<EXE 所在目录>\logs\` | 同上 |
| 隔离区 | `~\.agent-session-cleaner\quarantine\` | 同上 |
| 设置文件 | `~\.agent-session-cleaner\settings.json` | 同上（选 .json；新位置由 `location.json` 指针记住） |

改完立即生效并写入设置，重启后保留；「默认」按钮可随时恢复原始路径。

**切换位置时会自动搬迁已有数据**：旧备份目录里的整库备份、旧日志目录里的 `activity-*.jsonl`、旧隔离区里的批次都会移动到新目录，旧设置文件在写入新位置后删除。目标目录已存在同名条目时**不覆盖**、跳过并在界面上提示；跨盘符也能搬（复制后删除）。每次迁移的行数与起止路径都会写入窗口日志。
清理、恢复、清空隔离区都会使用新位置（若新位置查不到备份或隔离批次，会回退到默认位置查找）。

## 5. 运行日志（设置）

软件默认开启「运行日志」：每次**删除**（隔离 / 库内会话删除 / 清空隔离区）和每次**恢复**（文件批次 / 库内会话）都会自动追加一条 JSONL 记录，按月分文件。

| 项目 | 说明 |
|---|---|
| 开关 | 仅「设置」对话框顶部（筛选行不再显示该开关） |
| 路径 | 设置对话框里直接展示日志保存路径 |
| 位置 | EXE 所在目录的 `logs\activity-YYYY-MM.jsonl`（与 db-backups 同级） |
| 查看 | 工具栏「查看日志」按钮（筛选行）；设置对话框里可「打开」日志目录 |
| 设置文件 | `~\.agent-session-cleaner\settings.json`（跟随用户，不跟随 EXE 位置） |
| 容错 | 日志写入失败只提示，绝不影响清理/恢复本身 |

每条记录包含时间、动作、模式、数量与字节、每个会话的来源/标题/路径/大小，库内删除还会记录整库备份路径。

---

## 6. 安全模型

这不是 `rm -rf ~/.claude` 之类的脚本。每一层都有约束：

1. **只操作登记过的安全根**
   目标必须严格位于来源根内部；根的本身、根外路径一律拒绝。
2. **拒绝符号链接**
   目标本身是 symlink 直接拒绝；真实路径经 symlink 逃逸出根也拒绝。
3. **默认不删除**
   GUI 的「清理选中」有 MessageBox 二次确认；引擎端 `clean` 必须带 `--selection --apply --yes` 才会执行。
4. **默认进隔离区**
   `~/.agent-session-cleaner/quarantine/<批次>/` 保存数据和 `manifest.json`，「恢复最近清理」可还原。
5. **活跃会话永不可清理**
   最近 1 小时内仍有 `.lock` 的文件会话、最近 10 分钟有写入的库内会话，一律不进入候选。勾选「显示活跃会话」只是把它们列出来供查看（标「使用中·不可清理」），不能勾选、不能删除；必须等它冷却（不再有写入）后才会变为可选。
6. **库内删除先备份**
   共享数据库按会话行删除；执行前自动 `VACUUM INTO` 整库备份到 `db-backups\`，库被占用时拒绝执行。
7. **失败隔离**
   单个根扫描失败只记录错误，不影响其他来源。
8. **磁盘释放是显式的**
   隔离区仍在同一磁盘；「清空30天前隔离」才会真正删除隔离副本。

隔离区与状态位置：

```text
~/.agent-session-cleaner/
  quarantine/<timestamp>/
    manifest.json
    data/<source>/<原相对路径>
  history/<timestamp>/manifest.json    # 审计记录
  settings.json                        # 运行日志开关等用户设置
```

---

## 7. 它扫哪些路径

路径知识来自 `dsh-chat-import` 的 source registry，并做了清理场景的简化。核心来源：

### 文件 / 会话目录

| 来源 | 默认根（Windows） | 清理单位 |
|---|---|---|
| Claude Code | `~/.claude/projects` | `*.jsonl`，`agent-*` 为子代理 |
| Codex | `~/.codex/{sessions,archived_sessions}` | `rollout-*.jsonl` 与 `rollout-*.jsonl.zst`（0.167+ 归档压缩，按 uuid 去重取较新） |
| Cursor | `~/.cursor/projects` | `agent-transcripts/<id>/<id>.jsonl` |
| Gemini CLI | `~/.gemini/history` | `session-*.json` |
| Antigravity | `~/.gemini/antigravity*` | `brain/<id>/` + `conversations/<id>.*` |
| Reasonix | `~/.reasonix/sessions`（Windows 加 `%APPDATA%\reasonix`） | `*.jsonl` |
| Grok Build | `${GROK_HOME:-~/.grok}/{sessions,archived_sessions}` | 会话目录 |
| OpenClaw | `~/.openclaw/agents` | `sessions/*.jsonl` |
| Pi | `~/.pi/agent/sessions` | `*.jsonl` |
| oh-my-pi | `~/.omp/agent/sessions` | `*.jsonl` |
| Hermes | `~/.hermes`（Windows 加 `%LOCALAPPDATA%\hermes`） | `state.db` + `*.jsonl` |
| Kimi | `~/.kimi/sessions`、`~/.kimi-code/sessions` | 含 `wire.jsonl` 的会话目录 |
| Qoder | `~/.qoder/projects`、`~/.qoder-cn/projects` | `*.jsonl` |
| WorkBuddy | `~/.workbuddy/projects`、`~/.workbuddy-ai/projects` | `*.jsonl` |
| Qwen Work CN | `~/.qwenworkcn/projects` | `*.jsonl` |
| CodeBuddy | `~/.codebuddy/projects` | `*.jsonl` + `.meta.json` |
| Continue | `~/.continue/sessions` | `*.json` |
| Cline | `~/.cline/data/sessions` + VS Code globalStorage | `<id>.messages.json` / `api_conversation_history.json` |
| DSH（DeepSeek Harness） | `${DSH_HOME:-~/.dsh}/sessions`（+ `%APPDATA%\dsh-desktop\harness\sessions`） | `<workspace>/<session-id>/session[.vN].jsonl[.zstd]`；V0–V3 标 `dsh`、V4+ 标 `dsh4`，压缩会话标题自动解压头部读取 |
| Vibe | `~/.vibe/logs/session`（+ `$VIBE_HOME`） | `messages.jsonl` + `meta.json` |
| CodeArts | `~/.codearts/kernel/sessions`（+ `$CODEARTS_HOME`） | `history.jsonl` + `meta.json` |
| Copilot VS Code | `Code*/User/workspaceStorage` | `chatSessions/*.json` |
| Copilot CLI | `~/.copilot/session-state` | `events.jsonl` |
| JCode | `~/.jcode/sessions` | `session_*.json`（完整 JSON 快照；`.bak` / `coord.json` / `req.json` 不扫） |
| Cherry Studio | `%APPDATA%\CherryStudio\Data\Agents\.claude\projects` | `<workspace>/<sessionId>.jsonl`（Claude 同构；`subagents/` 转录跳过） |

### 数据库（共享库）

| 来源 | 默认根 |
|---|---|
| opencode | `~/.local/share/opencode/opencode.db` |
| MiMo Code | `~/.local/share/mimocode/mimocode.db` |
| Kilo Code | `~/.local/share/kilo/kilo.db` |
| ZCode | `~/.zcode/cli/db/db.sqlite` + `<dataBaseDir>/.zcode/v2/tasks-index.sqlite`（v2 任务台账，会话 = `tasks` 表一行） |
| TeleAgent | `$TELEAGENT_HOME` / `$XDG_DATA_HOME/TeleAgent` / `~/.local/share/TeleAgent` → `users/<account>/teleagent.db`（三级解析，仅认绝对路径） |
| Goose | `sessions/sessions.db`（平台数据目录） |
| Zed | `threads/threads.db`（平台数据目录） |
| Crush | 用户级 `projects.json` → `<project>/.crush/crush.db` |
| openCoWork / NextCoWork | `~/.open-cowork/data.db`（旧）/ `~/.next-cowork/data/nextcowork.db`（新） |
| Trae | `Trae*/User/{workspaceStorage,globalStorage}/**/state.vscdb` + `ModularData/ai-agent/{database.db,snapshot,inbox}` |
| Doubao | `Doubao/User Data/<profile>/IndexedDB/chrome_doubao-chat*.indexeddb.leveldb` |

> Windows 的完整路径规则在 `src/registry.mjs`：`%APPDATA%`、`%LOCALAPPDATA%`、`%USERPROFILE%`、`Program Files` 之外的 VS Code 存储等都在 `vscodeUserRoots()` / `traeUserRoots()` / `gooseSessionsDir()` / `zedThreadsDir()` 等函数里。

---

## 8. 架构

```text
dist/AgentSessionCleaner.exe      唯一的用户入口（自包含 GUI，内置 Node 运行时 + WPF 脚本 + 引擎）
  ├─ launcher/Program.cs          EXE 启动器：单实例、解压载荷、校验 node:sqlite、拉起 GUI
  └─ scripts/agent-gui.ps1.tpl    WPF 窗口（扫描/勾选/清理/恢复/日志）
      └─ bin/engine.mjs           引擎入口（仅供 GUI 与测试调用）
          └─ src/engine.mjs       GUI 内部命令：inventory / clean / restore / restore-db / purge / doctor / settings / log
              ├─ src/registry.mjs     来源表：roots + collect（Windows 路径）
              │   └─ src/collect.mjs  walkFiles / walkDirs / db 工件
              ├─ src/scan.mjs         测量大小/文件数/mtime、筛选候选、汇总
              ├─ src/inventory.mjs    轻量标题/cwd/项目解析 → Agent → 项目 → 会话
              ├─ src/dbmeta.mjs       共享库会话列举 / 按会话删除 / 备份 / 恢复
              ├─ src/safety.mjs       根内校验、symlink 拒绝、realpath 校验
              ├─ src/quarantine.mjs   隔离、恢复、purge
              ├─ src/settings.mjs     用户设置（~\.agent-session-cleaner\settings.json）
              ├─ src/activitylog.mjs  运行日志（logs\activity-YYYY-MM.jsonl）
              └─ src/output.mjs       恢复结果的可读打印
```

引擎内部命令一览（GUI 专用，调试时可在终端手动调用）：

```text
node bin/engine.mjs inventory --json [--all] [--include-subagents] [--include-aux] [--include-indexed] [--force]
node bin/engine.mjs clean --selection <file> --json --apply --yes
node bin/engine.mjs restore --last
node bin/engine.mjs restore-db --last
node bin/engine.mjs purge --older-than 30 --apply --yes
node bin/engine.mjs doctor
node bin/engine.mjs settings
node bin/engine.mjs log --limit 20
```

与 dsh-chat-import 的关系：

- 来源路径、文件/目录布局、侧车索引、子代理过滤规则来自它的 discovery registry；
- 发现层同步到上游 **0.26.10**：TeleAgent 三级路径链（0.26.9）+ Trae CN 加密库
  `ModularData\ai-agent\database.db`（0.26.10，上游单列 `trae-cn` 来源；我们的
  `trae` 来源已按清理场景收成超集：库 + WAL 边车 + 快照/inbox 目录）；各版本的导入/转换层
  修复（豆包协议键、V8 反序列化、Codex 信封扫描、Cherry Studio 折叠器、Qoder 工作区分组）
  本软件为发现+清理层不涉及；库内会话列表走 `SELECT *` + 列探测，缺列天然容忍
- 去掉了 DSH 宿主依赖（`ctx.fs`、`dsh-tools`、面板/命令注册），换成 Node 原生 `fs`；
- 保留「只读发现 + 有界读取」的思想：界面只需要标题/项目，读头尾、索引文件和 SQLite 摘要，不解析完整消息正文；
- 会话标题优先读显式标题记录、`meta.json`、`session_index.jsonl`、`sessions.json`、`.titles.json`、`annotations/*.pbtxt`、SQLite `session.title`；实在没有才回退首条 user 文本或 session id；
- 项目层级优先使用记录里的 `cwd` / `directory` / `working_directory`，再用 `~/.claude.json`、`workspace.json`、DSH `profiles/*/storages/workspace.json` 反查，最后按目录 slug 解码；解析不出来的会话放「未分组」。

详见 [`NOTICE.md`](NOTICE.md)。

---

## 9. Windows 状态

已实现（本机实测）：

- `%APPDATA%` / `%LOCALAPPDATA%` / `%USERPROFILE%` 路径解析；
- VS Code / Trae（含 Trae CN）/ Goose / Zed / Doubao / Claude-3p 等 Windows 特有根；
- 隔离区移动/恢复（跨卷时自动 `cp + rm`）；
- WPF 图形界面（扫描、勾选、清理、恢复、运行日志）；
- 自包含 EXE：内置 Node 运行时、单实例、PerMonitorV2 DPI、无控制台窗口；
- 全部路径规则有 Windows 单元测试覆盖（`test/path-audit.test.mjs` 等）。

仍需留意的边界：

- 长路径（>260 字符）和 OneDrive 重定向目录；
- 文件被 agent 占用时的锁行为（隔离/删除会报错并跳过，不影响其他条目）。

---

## 10. 开发与测试

```bash
node --test        # 全部测试在临时目录里跑，不会碰真实 agent 数据
npm run icon       # 重新生成 assets\app.ico（仅改图标时需要）
npm run build:exe  # 重新打包 dist\AgentSessionCleaner.exe
npm run build:gui  # 旧的 .cmd 开发产物（不对外发布）
```

### 新增一个来源

在 `src/registry.mjs` 里加一个对象：

```js
{
  id: 'my-agent',
  label: 'My Agent',
  roots: [path.join(home, '.my-agent', 'sessions')],
  collect: (root) => collectFiles(root, {
    match: (_full, name) => name.endsWith('.jsonl'),
  }),
}
```

如果是会话目录：

```js
collect: (root) => collectDirs(root, {
  marker: (_dir, names) => names.has('history.jsonl'),
})
```

然后在 `src/registry.mjs` 的 `sources` 数组里注册即可，GUI 扫描与清理会自动识别。

---

## 11. 已知限制

### TRAE 宝（solo-lite）

TRAE 宝没有独立会话目录，它的数据分三处：

| 位置 | 内容 | 本工具 |
|---|---|---|
| `state.vscdb` 的 `solo-lite-mode-state-map-<userId>` | 会话元数据（标题 / id / 时间，明文 JSON） | 读出后显示为「TRAE 宝 · 我的助理」，**只报告** |
| `~/.trae-cn/work/.trae/toolcall-output/*.txt` | 工具调用输出缓存（纯文本） | **可勾选清理**，删除不影响会话 |
| `ModularData\ai-agent\database.db` | 对话正文（与普通 Trae 会话同一个加密库） | 只能整库删除，见下节 |

> 「清空加密库」会**同时清空 TRAE 宝的全部对话**，警告弹窗中已明确提示。

图标取自 Trae 客户端自带资源
`out/vs/platform/iCubeFloatingChat/electron-main/media/icons/status/assistant.svg`（官方 TRAE 宝形象），
已转 64px PNG 打包进 GUI。会话字段名兼容新旧两代：旧版 `chat_session_id` / `title` / `updated_at`，
新版 `sessionId` / `name` / `updateAt`。

### Trae 加密会话库（整库处理）

Trae 新版（本机 Trae CN）把会话正文迁到 `%APPDATA%\<Trae>\ModularData\ai-agent\database.db`，
该文件**已加密**（熵 ≈ 8.0 bits/byte，非 SQLite），外部无法解析出单个会话。
上游 dsh-chat-import 也尚未覆盖此处（其 Trae 读取器只认 `state.vscdb` 的 `ItemTable`）。

本工具对它的策略：

- **扫描并报告**：`database.db`（含 `-wal` / `-shm`）、`snapshot\<会话id>\`、`inbox\<会话id>\`、`~/.trae-cn/memory/` 全部纳入；
  界面分别标注「加密库·整库」/「快照」/「消息队列」/「记忆摘要」。
- **快照与消息队列可单独清理**（普通目录，不含对话正文）。
- **加密库只能整库删除**，入口为工具栏「清空加密库」，三重门控：
  1. 红色强警告弹窗（默认按钮为「否」）：列出将删的库、为什么只能整库、后果与建议；
  2. 必须手动输入确认词 `DELETE-ENCRYPTED-DB`；
  3. 受「删除前备份」开关控制：开启时先把库文件连同 `-wal`/`-shm` 备份到备份目录。
- 建议优先在 Trae 界面里删除单个会话。整库清空等于清空该客户端全部 AI 历史，
  **无法用「恢复最近清理」找回对话**（备份只是加密库文件本身，需手动替换还原）。

- **共享库库内清理**：ZCode / opencode / MiMo Code / Kilo Code / TeleAgent / Goose / Zed / Crush / Hermes / Trae 支持在图形界面里勾选库内会话（执行前自动 `VACUUM INTO` 整库备份到 EXE 旁的 `db-backups\` + 事务删除 + 库占用时拒绝执行）；Doubao（Chromium LevelDB）仍只报告大小。
- **ZCode v2 任务台账**：新版 ZCode 的会话列表来自 `<dataBaseDir>\.zcode\v2\tasks-index.sqlite`（`dataBaseDir` 记在 `~\.zcode\v2\setting.json`，声明了就以它为准，否则回落 `~\.zcode`）。会话是 `tasks` 表的一行，删除时连同引用它的 `task_group_members` / `task_group_admissions` / `session_creation_commands` / `automation_runs` 一起清；`projects` 与 `task_purge`（项目本体、应用自己的删除标记）不动。会话独占且只含 ZCode 标记文件的空草稿目录（`\.zcode\workspace\draft-<uuid>`）会顺手删掉，目录里有任何用户文件则保留。删除后需重启 ZCode，任务列表才会刷新（应用内存缓存）。
- **客户端索引同步**：清理文件型会话后，客户端自己的「会话列表」索引会**一并同步清理**，避免应用里留下点不开的空条目：

  | 来源 | 索引文件 | 同步方式 |
  |---|---|---|
  | Cline | `sessions.db`（SQLite） | 事务删行（先整库备份） |
  | WorkBuddy | `workbuddy.db`（SQLite） | 事务删 `sessions` + `session_usage` 行 |
  | Codex | `session_index.jsonl` | 只删目标行，其余行逐字节保留 |
  | Continue | `sessions.json`（数组） | 按 `sessionId` 过滤 |
  | OpenClaw | `sessions.json`（对象） | 按 `sessionId` 或键名过滤 |

  索引同步**先备份再原子写**（受「删除前备份」开关控制），失败只降级为警告、不中断清理（正文已成功隔离）。清理完成的弹窗与日志会列出哪些索引同步了多少条；未同步的会明确提示残留风险。同步后需**重启对应客户端**，其内存缓存才会刷新。
- 共享索引来源（Cline / Codex / Continue / OpenClaw）默认不进入候选，需勾选「包含共享索引来源」。这是刻意的保守默认值：这些来源的索引与正文分离，误清理影响面更大。
- **轻量解析标题，不还原完整对话**：界面只读头尾、索引、meta 和 SQLite 摘要；少数工具没有显式标题时会回退首问或 session id，标题不会像原插件导入那样 100% 精确。
- **不监听文件系统**：每次扫描实时遍历；没有常驻 watcher。
- **不清理应用本体/依赖**：只处理会话与已知日志；`~/.zcode/computer-use`、`~/.dsh/profiles` 等应用运行时目录不在范围内。
- **永久清空不做内容备份**：「清空30天前隔离」只写审计 manifest，不保留副本。

---

## 12. 许可

MIT。路径布局与来源发现思路改编自 [dsh-chat-import](https://github.com/Nwflower/dsh-chat-import)（MIT, Copyright (c) 2026 Nwflower / Scarlett），详见 `NOTICE.md`。
