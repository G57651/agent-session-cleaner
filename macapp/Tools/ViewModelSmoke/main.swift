// 无界面 GUI 冒烟：用真实的视图模型与窗口控制器跑一遍启动 / 勾选 / 恢复 /
// 各窗口刷新。由 scripts/vm-check.mjs 编译并执行（engine.cjs 放在可执行文件
// 旁边，ASC_TEST_HOME 指向一次性 HOME）。
//
// 端到端与契约测试只覆盖引擎和 JSON 解码；视图模型里的控制流（启动是否真的
// 会扫描、勾选范围、恢复文案、加载失败提示）此前没有任何自动化覆盖——启动
// 卡在"处理中…"的回归就是这样漏掉的。

import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

var failures = 0
var passed = 0
func check(_ name: String, _ ok: Bool, _ detail: String = "") {
    if ok { passed += 1; print("  ✓ \(name)") } else { failures += 1; print("  ✗ \(name)\(detail.isEmpty ? "" : " — " + detail)") }
}

@MainActor
func pump(_ done: @escaping @MainActor () -> Bool, timeout: TimeInterval) async -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if done() { return true }
        try? await Task.sleep(nanoseconds: 50_000_000)
    }
    return done()
}

func findViews<T: NSView>(_ view: NSView, of type: T.Type) -> [T] {
    var out: [T] = []
    if let match = view as? T { out.append(match) }
    for sub in view.subviews { out += findViews(sub, of: type) }
    return out
}

@MainActor
func artifactsOf(_ model: ScanViewModel) -> [Inventory.Item] {
    model.inventory?.sources.flatMap { $0.projects.flatMap { $0.artifacts } } ?? []
}

/// 会话树每一行的复选框（标识 = 会话 id 或 `agent|project`）。
func rowButtons(_ table: NSTableView) -> [(id: String, button: NSButton)] {
    var out: [(String, NSButton)] = []
    for row in 0..<table.numberOfRows {
        guard let cell = table.view(atColumn: 0, row: row, makeIfNecessary: true),
              let button = findViews(cell, of: NSButton.self).first,
              let id = button.identifier?.rawValue else { continue }
        out.append((id, button))
    }
    return out
}

@MainActor
func run() async {
    let enginePath = Bundle.main.resourceURL!.appendingPathComponent("engine.cjs").path

    // 1. 启动流程：读设置 → 自动扫描 → 结束忙状态。
    print("[1] 启动流程")
    let model = ScanViewModel()
    var updates = 0
    model.onUpdate = { updates += 1 }
    model.rescanThenLoadPrefs()
    let finished = await pump({ !model.busy }, timeout: 120)
    check("启动后自动扫描并结束忙状态", finished, model.statusText)
    var items = artifactsOf(model)
    check("启动扫描发现会话", items.count >= 3, "items=\(items.count)")
    check("启动后设置已回填", model.backupKeep != nil)
    check("启动后可选项非空", model.selectableItems.count >= 2, "selectable=\(model.selectableItems.count)")
    check("启动期间界面有刷新", updates > 0, "updates=\(updates)")
    check("扫描状态行含结果摘要", model.statusText.contains("已发现"), model.statusText)

    // 2. 项目行勾选只作用于传入的那一组，且不会带上不可选的会话。
    print("[2] 项目行勾选范围")
    let selectable = items.filter { $0.selectable }
    model.selectedIds.removeAll()
    if let first = selectable.first {
        model.toggleItems([first], on: true)
        check("只选中传入的会话", model.selectedIds == [first.id], "\(model.selectedIds.count) 个")
        model.toggleItems(selectable, on: true)
        check("全选后勾选数 = 可选数", model.selectedIds.count == model.selectableItems.count,
              "\(model.selectedIds.count) vs \(model.selectableItems.count)")
        model.toggleItems([first], on: false)
        check("取消勾选只移除指定会话",
              !model.selectedIds.contains(first.id) && model.selectedIds.count == model.selectableItems.count - 1)
        model.selectedIds.removeAll()
        model.toggleItems(items, on: true)
        check("混入的不可选会话不会被选中",
              model.selectedIds.allSatisfy { id in selectable.contains { $0.id == id } },
              "\(model.selectedIds.count) vs \(selectable.count)")
        model.selectedIds.removeAll()
    } else {
        check("存在可选会话", false)
    }

    // 3. 恢复流程：引擎按运行日志把批次与库内删除关联起来，视图模型写进文案。
    print("[3] 恢复流程")
    let batches = await model.fetchBatches()
    check("隔离批次列表可读", batches.count == 1 && model.listLoadError == nil,
          "batches=\(batches.count) err=\(model.listLoadError ?? "-")")
    do {
        let message = try await model.restoreLast()
        check("恢复最近清理的文案含文件与库内",
              message.contains("文件恢复 1 项") && message.contains("库内恢复 1 项"), message)
        // restoreFiles 收尾会触发一次重扫：等它跑完。
        let resettled = await pump({ !model.busy }, timeout: 120)
        check("恢复后的重扫结束忙状态", resettled, model.statusText)
        // finish() 之后紧跟重扫：操作结果必须留在状态行上，不能被"处理中…"
        // 和扫描摘要盖掉。
        check("恢复结果留在状态行上（后面跟着扫描摘要）",
              model.statusText.hasPrefix("文件恢复 1 项") && model.statusText.contains("已发现"),
              model.statusText)
        items = artifactsOf(model)
        check("恢复后会话回到列表",
              items.contains { $0.kind == "session" && $0.selectable } && items.contains { $0.kind == "db-session" },
              "items=\(items.count)")
    } catch {
        check("恢复最近清理成功", false, "\(error.localizedDescription)")
    }
    let log = await model.fetchLog(limit: 20)
    check("运行日志含恢复记录（带库内计数）",
          (log?.entries ?? []).contains { $0.action == "restore" && ($0.dbRestored ?? 0) == 1 },
          "\(log?.entries.count ?? -1) 条")

    // 4. 引擎不可用：列表加载失败必须留下原因（而不是显示成"空"）。
    print("[4] 加载失败提示")
    let moved = enginePath + ".hidden"
    try? FileManager.default.moveItem(atPath: enginePath, toPath: moved)
    let empty = await model.fetchBatches()
    check("引擎缺失时批次为空且记录失败原因",
          empty.isEmpty && !(model.listLoadError ?? "").isEmpty, model.listLoadError ?? "nil")
    // 各列表的失败原因分开记：批次没加载出来，不该把"日志"也标成失败。
    check("失败原因按列表分开记（批次失败不波及日志槽位）",
          !(model.listLoadError(for: "batches") ?? "").isEmpty && model.listLoadError(for: "log") == nil,
          "\(model.listLoadError(for: "batches") ?? "nil") / \(model.listLoadError(for: "log") ?? "nil")")
    let logAfter = await model.fetchLog(limit: 5)
    check("引擎缺失时日志为 nil 且记录失败原因",
          logAfter == nil && !(model.listLoadError ?? "").isEmpty, model.listLoadError ?? "nil")
    try? FileManager.default.moveItem(atPath: moved, toPath: enginePath)

    // 5. 主窗口：搜索过滤下，项目行复选框只看、只作用于当前显示的会话。
    print("[5] 主窗口：搜索过滤与项目行勾选")
    let controller = MainViewController()
    let rootView = controller.view   // 触发 loadView（启动扫描）
    let uiModel = controller.model
    let scanned = await pump({ !uiModel.busy }, timeout: 120)
    check("主窗口启动扫描完成", scanned, uiModel.statusText)
    guard let tree = findViews(rootView, of: NSTableView.self).first(where: { $0.rowHeight == 44 }) else {
        check("主窗口会话树存在", false)
        print("\n通过 \(passed) · 失败 \(failures)")
        exit(1)
    }
    let all = artifactsOf(uiModel)
    let itemIds = Set(all.map { $0.id })
    // 夹具里 claude 项目的 abc123（标题"帮我重构 claude 会话"）与 def456 同属一个项目
    let projectPrefix = "claude|"
    uiModel.searchText = "帮我重构"
    controller.refresh()
    let searched = rowButtons(tree)
    let shownSessions = searched.filter { itemIds.contains($0.id) }
    check("搜索后只显示匹配的会话", shownSessions.count == 1, "\(shownSessions.count) 行")
    guard let projectButton = searched.first(where: { $0.id.hasPrefix(projectPrefix) })?.button else {
        check("搜索后项目行存在", false)
        print("\n通过 \(passed) · 失败 \(failures)")
        exit(1)
    }
    check("搜索后项目行复选框可用", projectButton.isEnabled)
    projectButton.performClick(nil)
    let picked = uiModel.selectableItems.filter { uiModel.selectedIds.contains($0.id) }
    check("搜索下勾选项目行只选中显示中的会话（被隐藏的同项目会话不入选）",
          picked.count == 1 && picked.first?.primary.hasSuffix("abc123.jsonl") == true,
          picked.map { ($0.primary as NSString).lastPathComponent }.joined(separator: ","))
    uiModel.searchText = ""
    controller.refresh()
    let restored = rowButtons(tree).first(where: { $0.id.hasPrefix(projectPrefix) })?.button
    check("清空搜索后项目行复选框按全部显示会话计算（有未选会话 → 未勾选）", restored?.state == .off,
          "\(String(describing: restored?.state.rawValue))")

    // 窗口拖窄时，会话行的时间 / 体积列不能跑出单元格（此前是固定坐标，
    // 窗口窄于约 900pt 时右侧两列被裁掉，看不到时间与体积）。
    print("[5b] 主窗口窄宽度下的行内布局")
    if let window = controller.view.window ?? nil {
        window.setContentSize(NSSize(width: 720, height: 480))
    } else {
        // 控制器只在无窗口模式下加载视图：直接按 720 宽布局根视图。
        rootView.frame = NSRect(x: 0, y: 0, width: 720, height: 480)
        rootView.layoutSubtreeIfNeeded()
    }
    controller.refresh()
    var sessionCells = 0
    var overflowing: [String] = []
    var narrowestCell: CGFloat = .greatestFiniteMagnitude
    for row in 0..<tree.numberOfRows {
        guard let cell = tree.view(atColumn: 0, row: row, makeIfNecessary: true) else { continue }
        let labels = findViews(cell, of: NSTextField.self)
        guard labels.count >= 2 else { continue }
        sessionCells += 1
        cell.layoutSubtreeIfNeeded()
        narrowestCell = min(narrowestCell, cell.bounds.width)
        for label in labels where label.frame.maxX > cell.bounds.maxX + 1 {
            overflowing.append("\(label.stringValue.prefix(12)) → \(Int(label.frame.maxX)) > \(Int(cell.bounds.maxX))")
        }
    }
    check("窄窗口下有会话行参与布局", sessionCells >= 3, "cells=\(sessionCells)")
    // 断言必须真的在窄单元格上跑过：单元格宽度接近窗口宽度（720 减去边距）时
    // 才有意义，否则这条检查是空过的。
    check("窄窗口下单元格确实变窄（< 760pt）", narrowestCell < 760, "最窄单元格 \(Int(narrowestCell))pt")
    check("窄窗口下时间 / 体积列仍在单元格内", overflowing.isEmpty, overflowing.joined(separator: "；"))
    check("主窗口最小宽度不小于 720（再窄就放不下两列）",
          (MainViewController().view.window?.contentMinSize.width ?? 720) >= 720)

    // 6. 子窗口：隔离区 / 日志 / 统计的刷新与布局。
    print("[6] 隔离区 / 日志 / 统计窗口")
    let quarantine = QuarantineWindowController(model: uiModel)
    quarantine.refreshAsync()
    try? await Task.sleep(nanoseconds: 2_500_000_000)
    let quarantineTexts = findViews(quarantine.window!.contentView!, of: NSTextField.self).map { $0.stringValue }
    check("隔离区窗口摘要显示批次数", quarantineTexts.contains { $0.contains("隔离批次 1 个") },
          quarantineTexts.first ?? "")
    let logWindow = LogWindowController(model: uiModel)
    logWindow.refreshAsync()
    try? await Task.sleep(nanoseconds: 2_000_000_000)
    let logTexts = findViews(logWindow.window!.contentView!, of: NSTextField.self).map { $0.stringValue }
    check("日志窗口摘要显示记录数", logTexts.contains { $0.contains("条记录") }, logTexts.first ?? "")
    let stats = StatsWindowController(model: uiModel)
    stats.refreshAsync()
    try? await Task.sleep(nanoseconds: 2_500_000_000)
    // 窗口从未上屏时 Auto Layout 是惰性的：不主动布局的话所有 frame 都是 0，
    // "不重叠"的断言会空过。
    stats.window?.layoutIfNeeded()
    stats.window?.contentView?.layoutSubtreeIfNeeded()
    let scrolls = findViews(stats.window!.contentView!, of: NSScrollView.self)
    if scrolls.count >= 2 {
        check("统计窗口布局已计算（表格区域有高度）", scrolls.allSatisfy { $0.frame.height > 0 },
              scrolls.map { "\($0.frame)" }.joined(separator: " "))
        // AppKit 坐标 y 向上：minY 大的在上面。来源表只有两三行时，"按月"区块
        // 也必须排在来源表滚动区域的下方（两个滚动容器的 frame 上下不重叠）。
        let ordered = scrolls.sorted { $0.frame.minY > $1.frame.minY }
        check("统计窗口两个表格区域上下排布、不重叠",
              ordered[0].frame.minY >= ordered[1].frame.maxY - 0.5,
              "\(ordered[0].frame) vs \(ordered[1].frame)")
        // "按月"标题与关闭按钮必须挂在滚动区外面：此前约束挂在表格（文档视图）
        // 上，标题被顶进来源表格区域里看不见，来源一多下半区还会被挤出窗口。
        if let monthHeader = findViews(stats.window!.contentView!, of: NSTextField.self)
            .first(where: { $0.stringValue.hasPrefix("按月") }),
           let closeButton = findViews(stats.window!.contentView!, of: NSButton.self)
            .first(where: { $0.title == "关闭" }) {
            check("「按月」标题排在来源表下方、月份表上方",
                  monthHeader.frame.maxY <= ordered[0].frame.minY + 0.5
                    && monthHeader.frame.minY >= ordered[1].frame.maxY - 0.5,
                  "标题 \(monthHeader.frame) · 来源表 \(ordered[0].frame) · 月份表 \(ordered[1].frame)")
            check("关闭按钮排在月份表下方且在窗口内",
                  closeButton.frame.minY >= 0
                    && closeButton.frame.maxY <= ordered[1].frame.minY
                    && closeButton.frame.maxY <= stats.window!.contentView!.frame.height,
                  "按钮 \(closeButton.frame) · 月份表 \(ordered[1].frame)")
        } else {
            check("统计窗口有「按月」标题与关闭按钮", false)
        }
    } else {
        check("统计窗口有两个表格区域", false, "\(scrolls.count) 个")
    }

    // 6b. 统计窗口在扫描进行中打开：不能永久停在"加载中…"。
    // 此前 refreshAsync 见到 busy 就直接返回，之后没有任何重试——只有把窗口切走
    // 再切回来才会重新取数。
    print("[6b] 扫描中打开统计窗口")
    do {
        uiModel.filters.active.toggle()          // 换一个筛选条件，触发一次真实重扫
        uiModel.rescan()
        check("重扫已开始", uiModel.busy, uiModel.statusText)
        let busyStats = StatsWindowController(model: uiModel)
        busyStats.refreshAsync()                 // 扫描进行中打开
        _ = await pump({ !uiModel.busy }, timeout: 120)
        // 扫描结束后统计窗口必须自己补上数据（不等用户切窗口）。
        var summary = ""
        for _ in 0..<60 {
            busyStats.window?.contentView?.layoutSubtreeIfNeeded()
            summary = findViews(busyStats.window!.contentView!, of: NSTextField.self)
                .map { $0.stringValue }.first(where: { !$0.isEmpty }) ?? ""
            if !summary.hasPrefix("加载中") { break }
            try? await Task.sleep(nanoseconds: 200_000_000)
        }
        check("扫描结束后统计窗口自动补上数据（不卡在加载中）",
              !summary.isEmpty && !summary.hasPrefix("加载中"), summary)
    }

    // 6c. 选中某个 Agent 时，它的标题行只出现一次（不是每个项目一行）。
    print("[6c] Agent 标题行")
    if let home = ProcessInfo.processInfo.environment["ASC_TEST_HOME"] {
        // 造第二个项目：同一个 Agent 下有两个项目才能暴露"标题行按项目重复插入"。
        let dir = home + "/.claude/projects/secondproj"
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let file = dir + "/second1.jsonl"
        let line = #"{"type":"user","sessionId":"second1","cwd":"/tmp/work/secondproj","message":{"role":"user","content":"第二个项目的会话"}}"# + "\n"
        try? line.write(toFile: file, atomically: true, encoding: .utf8)
        let past = Date(timeIntervalSinceNow: -3 * 3600)
        try? FileManager.default.setAttributes([.modificationDate: past], ofItemAtPath: file)
        uiModel.rescan()
        _ = await pump({ !uiModel.busy }, timeout: 120)
    }
    if let firstAgent = uiModel.agents.first(where: { $0.projects.count >= 2 }) {
        uiModel.selectedAgentId = firstAgent.id
        controller.refresh()
        let count = controller.agentHeaderRowCounts[firstAgent.id] ?? 0
        check("选中的 Agent 只出现一行标题", count == 1,
              "\(firstAgent.label) 出现 \(count) 行（项目 \(firstAgent.projects.count) 个）")
        uiModel.selectedAgentId = nil
        controller.refresh()
        check("回到「全部」视图后没有 Agent 标题行", controller.agentHeaderRowCounts.isEmpty,
              "\(controller.agentHeaderRowCounts)")
    } else {
        check("夹具里有带两个以上项目的 Agent", false,
              uiModel.agents.map { "\($0.id):\($0.projects.count)" }.joined(separator: " "))
    }

    // 6d. 日志控制台必须有上限：每次扫描 / 每个 ⚠ 都会追加一行，无界增长时
    // 每次刷新都要把整段文本重新赋给 NSTextView，长时间使用会越来越卡。
    print("[6d] 日志控制台上限")
    do {
        let logModel = ScanViewModel()
        for i in 0..<5000 { logModel.handleEngineLine("⚠ 第 \(i) 条警告") }
        check("连续 5000 行警告后日志被截断", logModel.logLines.count <= 2000,
              "\(logModel.logLines.count) 行")
        check("截断保留的是最新的行", logModel.logLines.last?.contains("第 4999 条") == true,
              logModel.logLines.last ?? "nil")
    }

    // 6e. 会话文件已不存在时，右键菜单不能给出"点了没反应"的菜单项。
    print("[6e] 右键菜单")
    do {
        guard let victim = artifactsOf(uiModel).first(where: { $0.kind == "session" && $0.isDir != true }) else {
            check("存在可用的文件会话", false)
            exit(1)
        }
        // 找到该会话所在的会话行：会话行独有的菜单项是"预览会话内容"。
        func sessionRow(forPath path: String) -> Int? {
            (0..<controller.displayRowCount).first { index in
                let menu = NSMenu()
                controller.buildMenu(menu, forRow: index)
                guard menu.items.contains(where: { $0.title == "预览会话内容" }) else { return false }
                return menu.items.contains { ($0.representedObject as? [String: Any])?["path"] as? String == path }
            }
        }
        if let row = sessionRow(forPath: victim.primary) {
            let menu = NSMenu()
            controller.buildMenu(menu, forRow: row)
            check("文件还在时菜单给出「在访达中显示」",
                  menu.items.contains { $0.title == "在访达中显示" },
                  menu.items.map(\.title).joined(separator: " / "))
            check("会话行菜单含预览与保护",
                  menu.items.contains { $0.title == "预览会话内容" }
                    && menu.items.contains { $0.title.hasPrefix("保护此会话") },
                  menu.items.map(\.title).joined(separator: " / "))

            // 文件消失后：菜单必须明确说明，而不是给一个点了没反应的"在访达中显示"。
            // （临时改一下文件名再改回来，不破坏夹具。）
            let moved = victim.primary + ".asc-smoke-moved"
            try? FileManager.default.moveItem(atPath: victim.primary, toPath: moved)
            defer { try? FileManager.default.moveItem(atPath: moved, toPath: victim.primary) }
            let goneMenu = NSMenu()
            controller.buildMenu(goneMenu, forRow: row)
            check("文件已不存在时菜单不再给「在访达中显示」",
                  !goneMenu.items.contains { $0.title.hasPrefix("在访达中显示") },
                  goneMenu.items.map(\.title).joined(separator: " / "))
            check("文件已不存在时菜单给出说明且不可点",
                  goneMenu.items.contains { $0.title.contains("已不存在") && !$0.isEnabled },
                  goneMenu.items.map(\.title).joined(separator: " / "))
        } else {
            check("按路径找到目标会话行", false)
        }
    }

    // 7. 引擎输出行的去向与失败文案：✓ 步骤进日志，报错取"错误:"行，取消不是失败。
    print("[7] 引擎行与失败文案")
    let textModel = ScanViewModel()
    textModel.handleEngineLine("✓ 已按保留策略裁剪 2 个旧备份快照")
    textModel.handleEngineLine("⚠ Cline 索引同步失败（不影响已完成的清理）: x")
    check("✓ 步骤与 ⚠ 警告都进日志控制台",
          textModel.logLines.contains { $0.hasPrefix("✓ 已按保留策略") }
            && textModel.logLines.contains { $0.hasPrefix("⚠ Cline") },
          "\(textModel.logLines.count) 行")
    textModel.handleEngineLine("PROGRESS 2/5")
    check("PROGRESS 行只更新状态行、不进日志",
          textModel.statusText == "处理中… 2/5" && !textModel.logLines.contains { $0.hasPrefix("PROGRESS") },
          textModel.statusText)
    let (status, logLine) = textModel.failureText(
        EngineFailure.engineFailed("⚠ 运行日志写入失败，这次操作没有留下记录: disk\n错误: 条目当前不可清理（不满足当前筛选条件）：abc"),
        action: "清理")
    check("状态行取引擎的「错误:」行", status == "清理失败：条目当前不可清理（不满足当前筛选条件）：abc", status)
    check("日志保留完整报错（含前面的警告）",
          logLine.contains("⚠ 运行日志写入失败") && logLine.contains("条目当前不可清理"), logLine)
    let cancelled = textModel.failureText(EngineFailure.cancelled, action: "扫描")
    check("取消不写成失败", cancelled.status == "已取消扫描", cancelled.status)
    let noisy = EngineClient.failureMessage(
        stderr: Data("PROGRESS 1/3\n✓ 已隔离 2 个文件会话\n(node:1) ExperimentalWarning: SQLite is an experimental feature\n错误: 清理被拒绝\n".utf8),
        stdout: Data(), status: 1)
    check("失败信息剔除进度行、✓ 步骤行与 Node 实验特性警告", noisy == "错误: 清理被拒绝", noisy)
    let silent = EngineClient.failureMessage(stderr: Data(), stdout: Data(), status: 139)
    check("引擎没有任何输出时给出退出码", silent.contains("139"), silent)

    // 8. 设置写入：连续切换一个都不能丢；保存失败时界面开关必须回到真实值。
    print("[8] 设置写入")
    textModel.rescanThenLoadPrefs()
    _ = await pump({ !textModel.busy }, timeout: 120)
    check("设置已回填", textModel.backupEnabled && textModel.backupKeep != nil, textModel.statusText)
    textModel.setBackup(false)
    textModel.setAgentView("rail")
    textModel.setBackupKeep(7)
    try? await Task.sleep(nanoseconds: 350_000_000)
    // 第二波落在第一波的引擎调用前后之间：无论是否重叠，都不能互相覆盖。
    textModel.setActivityLog(false)
    textModel.setBackup(true)
    try? await Task.sleep(nanoseconds: 900_000_000)
    check("连续切换的设置全部落盘（无丢更新）",
          textModel.backupEnabled && textModel.agentView == "rail"
            && textModel.backupKeep == 7 && !textModel.activityLog,
          "backup=\(textModel.backupEnabled) view=\(textModel.agentView) keep=\(String(describing: textModel.backupKeep)) log=\(textModel.activityLog)")
    check("设置保存成功有日志", textModel.logLines.contains { $0.hasPrefix("✓ 设置已保存") })
    let settingsDir = (ProcessInfo.processInfo.environment["ASC_TEST_HOME"] ?? "") + "/.agent-session-cleaner"
    var settingsMode: Int = 0o755
    if let attrs = try? FileManager.default.attributesOfItem(atPath: settingsDir),
       let mode = attrs[.posixPermissions] as? Int {
        settingsMode = mode
    }
    try? FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: settingsDir)
    textModel.setBackup(false)      // 乐观更新：界面先显示"关"，落盘应当失败
    try? await Task.sleep(nanoseconds: 1_200_000_000)
    try? FileManager.default.setAttributes([.posixPermissions: settingsMode], ofItemAtPath: settingsDir)
    check("保存失败后开关回退到真实值（仍为开）", textModel.backupEnabled, "backup=\(textModel.backupEnabled)")
    check("保存失败写进日志", textModel.logLines.contains { $0.contains("设置保存失败") })
    let livePool = uiModel.selectableItems.filter { $0.kind == "db-session" }
    let reprompt = textModel.cleanPrompt(for: livePool)
    check("回退后确认框按真实设置提示（库内会话会先备份）",
          reprompt.detail.contains("自动整库备份"),
          String(reprompt.detail.split(separator: "\n").first ?? ""))

    // 9. 清理确认框：明细封顶；无界面进程里确认框一律视为"取消"。
    print("[9] 清理确认框")
    let pool = uiModel.selectableItems
    if pool.isEmpty {
        check("存在可选会话", false)
    } else {
        let many = (0..<60).map { pool[$0 % pool.count] }
        let prompt = uiModel.cleanPrompt(for: many)
        let lines = prompt.detail.split(separator: "\n", omittingEmptySubsequences: false)
        check("60 项的确认框不超过 16 行（明细封顶 12 行）", lines.count <= 16, "\(lines.count) 行")
        check("明细之外写明其余项数", prompt.detail.contains("以及其余 \(60 - 12) 项"))
        check("标题写明总项数", prompt.question.contains("将 60 项"), prompt.question)
        let dbPrompt = uiModel.cleanPrompt(for: pool.filter { $0.kind == "db-session" })
        check("含库内会话时提示会先备份", dbPrompt.detail.contains("自动整库备份"),
              String(dbPrompt.detail.split(separator: "\n").first ?? ""))
        uiModel.selectedIds = [pool[0].id]
        let batchBefore = (await uiModel.fetchBatches()).count
        uiModel.cleanSelected()
        check("确认框取消后不开始清理", !uiModel.busy, uiModel.statusText)
        let batchAfter = (await uiModel.fetchBatches()).count
        check("确认框取消后隔离批次不变", batchBefore == batchAfter, "\(batchBefore) → \(batchAfter)")
    }

    // 10. 引擎调用串行化：并发发起的调用全部返回（队列不死锁、续体不悬挂）。
    print("[10] 引擎调用串行")
    do {
        async let a = EngineClient.shared.run(["doctor", "--json"])
        async let b = EngineClient.shared.run(["stats", "--json"])
        async let c = EngineClient.shared.run(["batches", "--json"])
        let (da, db, dc) = try await (a, b, c)
        check("三个并发调用全部返回", !da.isEmpty && !db.isEmpty && !dc.isEmpty,
              "\(da.count)/\(db.count)/\(dc.count)")
    } catch {
        check("三个并发调用全部返回", false, "\(error.localizedDescription)")
    }
    check("没有引擎调用时「取消」如实返回未取消", EngineClient.shared.cancelCurrent() == false)

    // 11. 「取消」只认前台调用：它排在后台调用（窗口刷新、设置保存）后面时，撤掉的
    // 是排队中的它，不误杀别人的后台调用。
    print("[11] 取消只认前台调用")
    do {
        async let background = EngineClient.shared.run(["doctor", "--json"])
        let foreground = Task { @MainActor in
            try await EngineClient.shared.run(["stats", "--json"], foreground: true)
        }
        try? await Task.sleep(nanoseconds: 20_000_000)
        let cancelled = EngineClient.shared.cancelCurrent()
        let backgroundData = try await background
        var foregroundError: Error?
        do { _ = try await foreground.value } catch { foregroundError = error }
        check("排队中的前台调用可以被取消", cancelled)
        check("它前面的后台调用没有被误杀", !backgroundData.isEmpty)
        check("被取消的前台调用以「已取消」收场",
              (foregroundError as? EngineFailure)?.isCancelled == true, "\(foregroundError.map { "\($0)" } ?? "没有报错")")
    } catch {
        check("后台调用完成", false, "\(error.localizedDescription)")
    }
    do {
        async let only = EngineClient.shared.run(["doctor", "--json"])
        try? await Task.sleep(nanoseconds: 20_000_000)
        let hit = EngineClient.shared.cancelCurrent()
        check("只有后台调用在跑时「取消」什么都不杀", hit == false)
        let data = try await only
        check("后台调用完好完成", !data.isEmpty)
    } catch {
        check("后台调用完成", false, "\(error.localizedDescription)")
    }

    // 12. 多批次恢复 / 删除：逐批记错；操作结果前缀 + 忙碌期间的重扫请求不会把摘要拼两遍。
    print("[12] 多批次恢复 / 删除")
    do {
        guard let victim = uiModel.selectableItems.first(where: { $0.kind == "session" && $0.isDir != true }) else {
            check("存在可清理的文件会话", false)
            exit(1)
        }
        let selectionFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("asc-vm-sel-\(UUID().uuidString).json")
        let cleanOnce: () async throws -> Void = {
            try JSONSerialization.data(withJSONObject: ["ids": [victim.id]])
                .write(to: selectionFile, options: [.atomic])
            _ = try await EngineClient.shared.run([
                "clean", "--selection", selectionFile.path, "--json", "--apply", "--yes", "--all",
            ])
        }
        try await cleanOnce()
        guard let fresh = (await uiModel.fetchBatches()).first else {
            check("新批次已生成", false)
            exit(1)
        }
        // 真实批次 + 一个不存在的批次：不能把成功的那个也说成"恢复失败"。
        let mixed: String? = try? await uiModel.restoreBatches([fresh.batchId, "no-such-batch"])
        _ = await pump({ !uiModel.busy }, timeout: 120)
        check("部分批次失败时整体不算失败", mixed != nil, mixed ?? "nil")
        check("成功恢复的批次如实计数、失败批次逐个点名",
              mixed?.contains("恢复 1 项") == true && mixed?.contains("1 个批次未能处理") == true, mixed ?? "nil")
        check("恢复成功后文件回到原位", FileManager.default.fileExists(atPath: victim.primary))
        let allBad: String? = try? await uiModel.restoreBatches(["no-such-batch", "also-gone"])
        _ = await pump({ !uiModel.busy }, timeout: 120)
        check("所有批次都失败时按失败抛出", allBad == nil, allBad ?? "nil")
        let purgeMixed: String? = try? await uiModel.purgeBatches([fresh.batchId, "no-such-batch"])
        check("部分批次删除失败时成功的批次如实计数",
              purgeMixed?.hasPrefix("已删除 1 个批次") == true && purgeMixed?.contains("另有 1 个批次未能删除") == true,
              purgeMixed ?? "nil")

        // 操作结果前缀 + 忙碌期间的重扫请求：扫描自己收尾时带的是扫描摘要，
        // 不能把它也记成"操作结果"（否则状态行变成两段摘要）。
        try await cleanOnce()
        _ = try await uiModel.restoreLast()
        uiModel.filters.indexed = true      // 恢复后的重扫正在跑：忙时的重扫请求
        uiModel.rescan()
        let settled = await pump({ !uiModel.busy }, timeout: 120)
        check("带重扫请求的收尾后不再忙", settled, uiModel.statusText)
        check("重扫不会把扫描摘要拼两遍", uiModel.statusText.components(separatedBy: "已发现").count == 2, uiModel.statusText)
        try? FileManager.default.removeItem(at: selectionFile)
    } catch {
        check("多批次恢复 / 删除流程执行成功", false, "\(error.localizedDescription)")
    }

    // 13. Node 定位：候选按优先级逐个验版本，取第一个达标的。只认第一个找到的、
    // 太旧就报错的话，装过多个 Node 的机器（旧版留在 /usr/local/bin，新版在 nvm）
    // 永远起不来。
    print("[13] Node 定位")
    do {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent("asc-vm-node-\(UUID().uuidString)").path
        defer { try? FileManager.default.removeItem(atPath: home) }
        func makeNode(_ relative: String, _ script: String) throws -> String {
            let file = home + "/" + relative
            try FileManager.default.createDirectory(atPath: (file as NSString).deletingLastPathComponent,
                                                    withIntermediateDirectories: true)
            guard FileManager.default.createFile(atPath: file, contents: Data(("#!/bin/sh\n" + script).utf8)) else {
                throw NSError(domain: "vm-smoke", code: 1,
                              userInfo: [NSLocalizedDescriptionKey: "无法创建 \(file)"])
            }
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file)
            return file
        }
        for version in ["v24.1.0", "v22.14.0", "v18.20.4", "default"] {
            try FileManager.default.createDirectory(atPath: home + "/.nvm/versions/node/\(version)/bin",
                                                    withIntermediateDirectories: true)
        }

        let candidates = EngineClient.nodeCandidates(env: [
            "NODE_BIN": home + "/explicit/node",
            "PATH": home + "/path-bin::relative:" + home + "/path-bin",
            "HOME": home,
        ])
        let expected = [
            home + "/explicit/node", home + "/path-bin/node",
            "/opt/homebrew/bin/node", "/usr/local/bin/node",
            home + "/.volta/bin/node", home + "/.local/bin/node",
            home + "/.local/share/mise/shims/node", home + "/.asdf/shims/node",
            home + "/.nvm/versions/node/v24.1.0/bin/node",
            home + "/.nvm/versions/node/v22.14.0/bin/node",
            home + "/.nvm/versions/node/v18.20.4/bin/node",
            home + "/.nvm/versions/node/default/bin/node",
        ]
        check("候选顺序：NODE_BIN → PATH → Homebrew / 官方 → volta / mise / asdf → nvm 从新到旧",
              candidates == expected, candidates.joined(separator: " | "))
        check("PATH 的空项 / 相对项不进候选，重复项只留一个",
              !candidates.contains(where: { !$0.hasPrefix("/") }) && candidates.filter { $0.hasSuffix("path-bin/node") }.count == 1)
        check("没有任何环境变量时仍有固定位置的候选",
              EngineClient.nodeCandidates(env: [:]).contains("/opt/homebrew/bin/node"))

        // 假 node：都是真实存在的可执行脚本（候选必须存在），版本由下面的假探针给出
        let old = try makeNode("old/node", "echo 18.20.4\n")
        let good = try makeNode("good/node", "echo 24.21.0\n")
        let edge = try makeNode("edge/node", "echo 22.13.0\n")
        let junk = try makeNode("junk/node", "echo welcome\n")
        let boom = try makeNode("boom/node", "exit 1\n")
        var probed: [String] = []
        // 两个假候选路径（edge 复用为"恰好达标"与"差一个版本"两种探针结果）
        func fakeProbe(_ versions: [String: String]) -> (String) throws -> String {
            { path in
                probed.append(path)
                if path == boom { throw EngineFailure.engineFailed("起不来") }
                return versions[path] ?? ""
            }
        }
        func description(_ error: Error) -> String { (error as? EngineFailure)?.errorDescription ?? "\(error)" }

        check("排在前面的是旧版时用后面达标的那一个",
              (try? EngineClient.pickNode(candidates: [old, good], probe: fakeProbe([old: "18.20.4", good: "24.21.0"]))) == good)
        check("恰好 22.13 可用",
              (try? EngineClient.pickNode(candidates: [edge], probe: fakeProbe([edge: "22.13.0"]))) == edge)
        do {
            _ = try EngineClient.pickNode(candidates: [edge], probe: fakeProbe([edge: "22.12.9"]),
                                          shellLookup: { throw EngineFailure.nodeNotFound })
            check("22.12 不可用，且没有别的候选时按「太旧」报错", false)
        } catch EngineFailure.nodeTooOld(let found) {
            check("22.12 不可用，且没有别的候选时按「太旧」报错", found.contains("v22.12.9"), found)
        } catch {
            check("22.12 不可用，且没有别的候选时按「太旧」报错", false, description(error))
        }

        var shellCalls = 0
        func noShell() throws -> String { shellCalls += 1; throw EngineFailure.nodeNotFound }
        do {
            _ = try EngineClient.pickNode(candidates: [old, good], probe: fakeProbe([old: "18.20.4", good: "20.0.0"]),
                                          shellLookup: noShell)
            check("全部太旧时按「太旧」报错", false)
        } catch EngineFailure.nodeTooOld(let found) {
            check("全部太旧时按「太旧」报错，并点名找到的版本",
                  found.contains(old) && found.contains("v18.20.4") && found.contains("v20.0.0"), found)
        } catch {
            check("全部太旧时按「太旧」报错", false, description(error))
        }
        check("全部太旧时也问过登录 shell", shellCalls == 1, "shellCalls=\(shellCalls)")
        check("太旧报错的文案写明所需版本",
              EngineFailure.nodeTooOld("\(old) 是 v18.20.4").errorDescription?.contains("需要 ≥ 22.13") == true)
        check("候选都没有时由登录 shell 兜底",
              (try? EngineClient.pickNode(candidates: [], probe: fakeProbe([good: "24.21.0"]), shellLookup: { good })) == good)
        do {
            _ = try EngineClient.pickNode(candidates: [], probe: fakeProbe([:]), shellLookup: { "relative/node" })
            check("登录 shell 给的不是绝对路径时不采用", false)
        } catch EngineFailure.nodeNotFound {
            check("登录 shell 给的不是绝对路径时不采用", true)
        } catch {
            check("登录 shell 给的不是绝对路径时不采用", false, description(error))
        }
        probed = []
        _ = try? EngineClient.pickNode(candidates: [junk, boom, good], probe: fakeProbe([good: "v24.0.0"]),
                                       shellLookup: noShell)
        check("输出不是版本号 / 起不来的候选被跳过", probed == [junk, boom, good], probed.joined(separator: ","))

        // 真实探测：假 node 脚本 + 一个不是 node 的可执行文件
        let noisy = try makeNode("noisy/node", "echo 'banner line'\nif [ \"$1\" = -p ]; then echo v23.2.1; fi\n")
        check("真实探测只认最后一行非空输出", EngineClient.parseNodeVersion(try EngineClient.probeNodeVersion(noisy)) == [23, 2, 1])
        check("真实探测挑到达标的", (try? EngineClient.pickNode(candidates: [old, noisy], probe: { try EngineClient.probeNodeVersion($0) },
                                                                 shellLookup: noShell)) == noisy)
        check("不是 node 的可执行文件探测不出版本", EngineClient.parseNodeVersion(try EngineClient.probeNodeVersion("/usr/bin/true")) == nil)
    } catch {
        check("Node 定位流程执行成功", false, "\(error.localizedDescription)")
    }

    print("\n通过 \(passed) · 失败 \(failures)")
    exit(failures == 0 ? 0 : 1)
}

Task { @MainActor in await run() }
RunLoop.main.run()
