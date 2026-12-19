import Foundation
import AppKit

// MARK: - View model (no SwiftUI: plain callbacks drive AppKit reloads)
//
// @MainActor is load-bearing: every begin/finish/log call drives AppKit UI
// (onUpdate / onQuarantineChanged / onLogChanged). Without it, the async
// methods resume on the global executor and update UI off the main thread,
// which crashes the app.

@MainActor
final class ScanViewModel: NSObject {
    struct Filters {
        var all = true
        var subagents = false
        var aux = false
        var indexed = false
        var active = false
    }

    enum Row {
        case agent(Inventory.Source)
        case project(Inventory.Source, Inventory.Project)
        case session(Inventory.Source, Inventory.Project, Inventory.Item)
    }

    private(set) var inventory: Inventory?
    private(set) var busy = false
    var statusText = "就绪"
    var logLines: [String] = []
    /// 日志控制台保留的行数上限。每次扫描、每个 ⚠ 都会追加一行；无界增长时
    /// 每次刷新都要把整段文本重新赋给 NSTextView（越用越卡），内存也一直涨。
    /// 日志文件本身是完整的（运行日志窗口按需读取），这里只是界面缓存。
    static let maxLogLines = 2000
    private(set) var agentView = "tabs"
    private(set) var activityLog = true
    private(set) var backupEnabled = true
    private(set) var backupKeep: Int?
    private(set) var quarantineDirResolved: String?
    private(set) var backupDirResolved: String?
    private(set) var logDirResolved: String?
    /// 设置文件位置。数据目录一律以引擎返回的为准，界面不用 `~` 自己展开：
    /// 展开结果取的是登录用户的 home，引擎实际使用的目录未必是它。
    private(set) var settingsFileResolved: String?
    private(set) var protectedIds: Set<String> = []
    var selectedAgentId: String?
    var selectedIds = Set<String>()
    var filters = Filters()
    var searchText = ""

    var onUpdate: (() -> Void)?
    /// Extra observers (the settings window) notified whenever prefs change.
    var onPrefsChanged: (() -> Void)?
    /// Quarantine window: notified after any engine run so the batch list stays fresh.
    var onQuarantineChanged: (() -> Void)?
    /// Log window: notified after any engine run so the journal list stays fresh.
    var onLogChanged: (() -> Void)?

    /// A filter toggle landed while an engine run was in flight; rescan when done.
    private var pendingRescan = false
    /// 刚完成的操作结果：随后的重扫完成后拼在状态行最前面。finish() 之后紧跟
    /// 重扫，状态行立刻变成"处理中…"——不留下的话"清理完成：文件 N · 库内 M"
    /// 一帧都看不到，用户只能去日志控制台里找结果。
    private var pendingResultText: String?

    // MARK: - Settings persistence

    /// 设置写入合并：快速连续切换设置会起多个引擎进程并发"读-改-写"
    /// settings.json，互相覆盖（丢失更新）。把待写项合并进一次 settings 调用；
    /// 引擎调用期间保持"已排程"，期间的新变更留到下一轮。
    private var pendingSettings: [String: String] = [:]
    private var settingsFlushScheduled = false
    /// 已经交给引擎、但还没返回的设置写入。破坏性操作必须等它结束，不能因为
    /// pending 队列为空就误以为设置已经落盘。
    private var settingsTail: (token: UUID, task: Task<Bool, Never>)?
    /// 当前内存里的设置是否来自一次成功的读取/写入；初始读取失败时保持 false。
    private var prefsLoaded = false

    private static let settingLabels = [
        "backup": "删除前备份", "activity-log": "运行日志", "agent-view": "展示方式",
        "log-dir": "日志目录", "backup-dir": "备份目录", "quarantine-dir": "隔离区目录",
        "backup-keep": "备份保留份数",
    ]

    private func settingNames(_ patch: [String: String]) -> String {
        patch.keys.sorted().map { Self.settingLabels[$0] ?? $0 }.joined(separator: "、")
    }

    private func queueSetting(_ flag: String, _ value: String) {
        pendingSettings[flag] = value
        guard !settingsFlushScheduled else { return }
        settingsFlushScheduled = true
        Task { @MainActor in
            // 150ms 合并窗口：吞掉同一波动的后续变更，一次写盘。
            try? await Task.sleep(nanoseconds: 150_000_000)
            while true {
                let patch = pendingSettings
                pendingSettings.removeAll()
                guard !patch.isEmpty else { break }
                _ = await enqueueSettingsWrite(patch)
            }
            settingsFlushScheduled = false
        }
    }

    /// 立即写入还没落盘的设置（不等合并窗口）。破坏性操作开始前调用：确认框里
    /// "库内会话删除前会自动备份"依据的是界面上的开关，引擎读到的必须一致。
    /// 已在途中的写入排在引擎调用队列前面，本操作自然排在它后面。
    private func flushSettingsNow() async -> Bool {
        var allOK = true
        // 先等所有已经发出的 settings 写入；然后反复把 pending 队列清空，
        // 直到没有新写入/新待写项。旧实现只看 pending，写入已在途时会误判成功。
        while true {
            while let tail = settingsTail {
                let ok = await tail.task.value
                allOK = allOK && ok
                if settingsTail?.token == tail.token { settingsTail = nil }
            }
            let patch = pendingSettings
            pendingSettings.removeAll()
            if patch.isEmpty { break }
            let ok = await enqueueSettingsWrite(patch)
            allOK = allOK && ok
        }
        if !allOK { return false }
        return prefsLoaded
    }

    /// 串行化 settings 写入。并发发起两个 settings 会互相覆盖 `protectedIds`，所以
    /// 后一个写入必须等前一个完成。
    private func enqueueSettingsWrite(_ patch: [String: String]) async -> Bool {
        let previous = settingsTail?.task
        let token = UUID()
        let task = Task { @MainActor [weak self] in
            _ = await previous?.value
            guard let self else { return false }
            let ok = await self.saveSettings(patch)
            if self.settingsTail?.token == token { self.settingsTail = nil }
            return ok
        }
        settingsTail = (token, task)
        return await task.value
    }

    /// 返回 false 表示没保存成：这里已经回读设置、弹过提示，调用方只需放弃
    /// 后续的破坏性操作。
    @discardableResult
    private func saveSettings(_ patch: [String: String]) async -> Bool {
        var args = ["settings", "--json"]
        for (flag, value) in patch.sorted(by: { $0.key < $1.key }) { args += ["--" + flag, value] }
        do {
            let data = try await EngineClient.shared.run(args)
            let prefs = try JSONDecoder().decode(PrefsResult.self, from: data)
            applyPrefs(prefs)
            log("✓ 设置已保存：\(settingNames(patch))")
            return true
        } catch {
            // 开关是乐观更新的（界面先行、落盘在后）：写盘失败必须回读设置让界面
            // 回到真实值——否则界面显示"删除前备份：开"、引擎实际是关的，用户
            // 以为有备份，库内会话却被直接删掉了。
            log("设置保存失败：\(error.localizedDescription)")
            let reloaded = await loadPrefsIntoModel()
            var text = error.localizedDescription
            if !reloaded { text += "\n（设置回读失败：界面上的开关可能不准，请重启应用后确认。）" }
            presentNotice(title: "设置未能保存：\(settingNames(patch))", text: text, style: .critical)
            return false
        }
    }

    var agents: [Inventory.Source] { inventory?.sources ?? [] }

    var visibleAgents: [Inventory.Source] {
        guard let agentId = selectedAgentId else { return agents }
        return agents.filter { $0.id == agentId }
    }

    var selectableItems: [Inventory.Item] {
        agents.flatMap { $0.projects.flatMap { $0.artifacts.filter(\.selectable) } }
    }

    var selectedItems: [Inventory.Item] {
        selectableItems.filter { selectedIds.contains($0.id) }
    }

    func toggle(id: String, on: Bool) {
        if on { selectedIds.insert(id) } else { selectedIds.remove(id) }
        onUpdate?()
    }

    /// 勾选/取消一组会话（项目行的复选框）。调用方传入"当前显示"的那一组：
    /// 搜索过滤时项目行只应作用于匹配搜索词的会话，把被隐藏的也选上会让
    /// 确认框里多出一批用户没看到的待清理项。
    func toggleItems(_ items: [Inventory.Item], on: Bool) {
        for item in items where item.selectable {
            if on { selectedIds.insert(item.id) } else { selectedIds.remove(item.id) }
        }
        onUpdate?()
    }

    private func begin() {
        busy = true
        statusText = "处理中…"
        onUpdate?()
        EngineClient.shared.onStderrLine = { [weak self] line in
            Task { @MainActor in self?.handleEngineLine(line) }
        }
    }

    /// 追加一行日志并按上限截断（只丢最旧的，最新的永远保留）。
    private func appendLog(_ line: String) {
        logLines.append(line)
        let overflow = logLines.count - Self.maxLogLines
        if overflow > 0 { logLines.removeFirst(overflow) }
    }

    /// 引擎 stderr 实时行：⚠ 警告与 ✓ 步骤（索引同步、按保留策略裁掉了几个旧
    /// 备份、目录迁移结果……）进日志控制台，PROGRESS 更新状态行。
    func handleEngineLine(_ line: String) {
        if line.hasPrefix("⚠") || line.hasPrefix("✓") {
            appendLog(line)
            onUpdate?()
        } else if line.hasPrefix("PROGRESS ") {
            let parts = line.dropFirst("PROGRESS ".count).split(separator: "/")
            if parts.count == 2 {
                statusText = "处理中… \(parts[0])/\(parts[1])"
                onUpdate?()
            }
        }
    }

    /// 忙碌操作（扫描/清理/恢复…）用的引擎调用：标记为前台，「取消」只认它——
    /// 它排在窗口刷新、设置保存这类后台调用后面时，取消不会误杀别人的调用。
    private func runForeground(_ args: [String]) async throws -> Data {
        try await EngineClient.shared.run(args, foreground: true)
    }

    /// 取消当前引擎调用（破坏性命令在 EngineClient 侧被拒绝）。
    func cancelRunning() {
        guard busy else { return }
        if EngineClient.shared.cancelCurrent() {
            statusText = "正在取消…"
        } else {
            // 清理/恢复/删除做到一半被打断会跳过引擎的回滚，所以不接受取消。
            statusText = "现在取消不了：清理 / 恢复 / 删除类操作必须等它跑完；刚发起的扫描请稍后再点一次「取消」"
        }
        onUpdate?()
    }

    /// 一次操作的收尾。`rescanAfter`：调用方要重扫（清理/恢复/保护之后列表变了）；
    /// 与忙碌期间累积的重扫请求合并成一次。
    private func finish(_ message: String, rescanAfter: Bool = false) {
        busy = false
        statusText = message
        onUpdate?()
        onQuarantineChanged?()
        onLogChanged?()
        if rescanAfter || pendingRescan {
            pendingRescan = false
            // 只有"操作结果"才当重扫后的前缀。扫描自己收尾时带的是扫描摘要：
            // 把它也记下来，下一次扫描的状态行就成了两段摘要拼在一起。
            if rescanAfter { pendingResultText = message }
            rescan()
        }
    }

    private func log(_ line: String) {
        appendLog(line)
        onUpdate?()
    }

    /// 引擎失败 → 状态行文案与日志全文。取消不是失败；报错正文可能多行（前面
    /// 夹着 ⚠ 警告），状态栏只有一行，取引擎的"错误:"那一行（没有就取最后一行）。
    func failureText(_ error: Error, action: String) -> (status: String, log: String) {
        if (error as? EngineFailure)?.isCancelled == true {
            return ("已取消\(action)", "已取消\(action)")
        }
        // 解码失败是界面与引擎的契约出了问题：系统给的英文原因放进日志，
        // 状态行用一句人说的话。
        if error is DecodingError {
            return ("\(action)失败：引擎返回的数据无法解析（界面与引擎版本可能不一致）",
                    "\(action)失败：引擎返回的数据无法解析 — \(error.localizedDescription)")
        }
        let message = error.localizedDescription
        let lines = message
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        var head = lines.first { $0.hasPrefix("错误:") } ?? lines.last ?? message
        if head.hasPrefix("错误:") {
            head = head.dropFirst("错误:".count).trimmingCharacters(in: .whitespaces)
        }
        return ("\(action)失败：\(head)", "\(action)失败：\(message)")
    }

    func scanArguments() -> [String] {
        var args = ["inventory", "--json"]
        if filters.all { args.append("--all") }
        if filters.subagents { args.append("--include-subagents") }
        if filters.aux { args.append("--include-aux") }
        if filters.indexed { args.append("--include-indexed") }
        if filters.active { args.append("--force") }
        return args
    }

    /// 启动入口：读设置 + 首次扫描，全程占用同一个 busy 会话。
    ///
    /// 这里不能再调 `rescan()`：`begin()` 之后 busy 已为真，`rescan()` 会把它当成
    /// "忙时的重扫请求"，只记下 pendingRescan 就返回——启动扫描永远不会发生，
    /// 也没有谁来调 finish()，界面永远停在"处理中…"、按钮全部禁用。
    func rescanThenLoadPrefs() {
        guard !busy else {
            pendingRescan = true
            return
        }
        begin()
        Task { @MainActor in
            await loadPrefsIntoModel()
            await runScan()
        }
    }

    func rescan() {
        guard !busy else {
            pendingRescan = true
            return
        }
        begin()
        Task { @MainActor in await runScan() }
    }

    /// 一次扫描的主体（调用方已经 begin()），无论成败都以 finish() 收尾。
    private func runScan() async {
        let started = Date()
        do {
            _ = try EngineClient.shared.checkNode()
            let args = scanArguments()
            let data = try await runForeground(args)
            let decoded = try JSONDecoder().decode(Inventory.self, from: data)
            self.inventory = decoded
            let selectable = Set(self.selectableItems.map(\.id))
            self.selectedIds = self.selectedIds.intersection(selectable)
            let elapsed = Int(-started.timeIntervalSinceNow * 1000)
            let summary = "已发现 \(decoded.sources.count) 个 Agent · 可清理 \(self.selectableItems.count) 项 · 扫描耗时 \(elapsed) ms"
            self.statusText = self.pendingResultText.map { "\($0) · \(summary)" } ?? summary
            self.pendingResultText = nil
            for error in decoded.errors {
                self.log("⚠ \(error.source): \(error.error)")
            }
        } catch {
            self.pendingResultText = nil
            let (status, logLine) = failureText(error, action: "扫描")
            self.statusText = status
            self.log(logLine)
        }
        self.finish(self.statusText)
    }

    /// 清理确认框的文案：先说清"这一批里哪些会怎样"（库内是否备份、整库清理、
    /// 仍在使用中），再列明细。
    func cleanPrompt(for items: [Inventory.Item]) -> (question: String, detail: String, destructive: Bool) {
        let total = formatBytes(items.reduce(0) { $0 + $1.sizeBytes })
        let hasDbItems = items.contains { $0.kind == "db-session" }
        let wholeFileCount = items.filter { $0.wholeFile == true }.count
        let activeCount = items.filter { $0.active == true }.count
        var warnings: [String] = []
        if hasDbItems {
            warnings.append(backupEnabled
                ? "库内会话删除前会自动整库备份。"
                : "⚠ 已关闭「删除前备份」：库内会话将被直接删除，不可恢复。")
        } else {
            warnings.append("文件会话可从隔离区恢复。")
        }
        if wholeFileCount > 0 {
            warnings.append("⚠ 其中 \(wholeFileCount) 项是「整库清理」：整个数据库文件会被移走，库里的全部会话都会消失，不只是列表里看到的这几条。")
        }
        if activeCount > 0 {
            warnings.append("⚠ 其中 \(activeCount) 项仍在使用中：对应的 Agent 若正在运行，清理后可能出错，建议先退出它再清理。")
        }
        // 明细最多列 12 行。全部列出的话，勾选几十项时确认框会比屏幕还高
        // （50 项 ≈ 935pt），「继续 / 取消」被顶出屏幕，用户只能按回车盲确认。
        let maxLines = 12
        var detailLines = items.prefix(maxLines).map { item -> String in
            var tags: [String] = []
            if item.kind == "db-session" { tags.append("库内") }
            if item.wholeFile == true { tags.append("整库") }
            if item.active == true { tags.append("使用中") }
            let tagText = tags.isEmpty ? "" : "［\(tags.joined(separator: " · "))］"
            return "  \(item.sourceLabel ?? item.source) · \(item.title)\(tagText) · \(formatBytes(item.sizeBytes))"
        }
        if items.count > maxLines {
            detailLines.append("  … 以及其余 \(items.count - maxLines) 项（就是列表里勾选的那些）")
        }
        return (
            "将 \(items.count) 项（\(total)）移到隔离区 / 删除库内会话？",
            (warnings + detailLines).joined(separator: "\n"),
            (hasDbItems && !backupEnabled) || activeCount > 0
        )
    }

    func cleanSelected() {
        guard !busy else { return }
        let items = selectedItems
        guard !items.isEmpty else {
            statusText = "请先勾选要清理的会话。"
            onUpdate?()
            return
        }
        let expectedBackupEnabled = backupEnabled
        let prompt = cleanPrompt(for: items)
        guard confirm(question: prompt.question, detail: prompt.detail, destructive: prompt.destructive) else { return }
        // 确认框是模态的：期间别的入口可能已经起了一个操作。
        guard !busy else { return }

        begin()
        Task { @MainActor in
            do {
                // 确认框里"删除前会自动备份"依据的是界面上的开关：先把还没落盘的
                // 设置写完再清理，引擎读到的必须与用户刚确认过的一致。
                guard await flushSettingsNow() else {
                    self.log("⚠ 清理未执行：设置没有保存成功，或无法从引擎确认当前设置。")
                    self.finish("清理未执行：设置状态未确认")
                    return
                }
                guard self.backupEnabled == expectedBackupEnabled else {
                    self.log("⚠ 清理未执行：备份设置刚发生变化，请重新确认清理范围。")
                    self.finish("清理未执行：备份设置已变化")
                    return
                }

                let selectionFile = FileManager.default.temporaryDirectory
                    .appendingPathComponent("asc-selection-\(UUID().uuidString).json")
                let payload: [String: [String]] = ["ids": items.map(\.id)]
                try JSONSerialization.data(withJSONObject: payload)
                    .write(to: selectionFile, options: [.atomic])
                defer { try? FileManager.default.removeItem(at: selectionFile) }

                // Pass the same filter flags as the inventory scan, otherwise the
                // engine's fresh re-scan would apply its own defaults and reject
                // every recently-modified session as "filtered".
                var cleanArgs = [
                    "clean", "--selection", selectionFile.path, "--json", "--apply", "--yes",
                ]
                if filters.all { cleanArgs.append("--all") }
                if filters.subagents { cleanArgs.append("--include-subagents") }
                if filters.aux { cleanArgs.append("--include-aux") }
                if filters.indexed { cleanArgs.append("--include-indexed") }
                if filters.active { cleanArgs.append("--force") }
                let data = try await runForeground(cleanArgs)
                let result = try JSONDecoder().decode(CleanResult.self, from: data)
                self.log("✓ 清理完成：文件会话 \(result.quarantined) 项（\(formatBytes(result.quarantinedBytes))）· 库内会话 \(result.dbDeleted) 项")
                for backup in result.backups {
                    self.log("  备份: \(backup)")
                }
                let summary = "清理完成：文件 \(result.quarantined) · 库内 \(result.dbDeleted)"
                self.selectedIds.removeAll()
                self.finish(summary, rescanAfter: true)
            } catch {
                // 失败也重扫：清理可能做到一半后才失败（没能搬回原位的条目已留在
                // 隔离区），列表必须反映磁盘上的真实状态。
                let (status, logLine) = failureText(error, action: "清理")
                self.log(logLine)
                self.finish(status, rescanAfter: true)
            }
        }
    }

    // MARK: - Restore

    /// 各列表（隔离批次 / 库内备份 / 运行日志）自己的加载失败原因。引擎报错时
    /// 那些列表会显示为空，必须让用户分辨"加载失败"与"确实没有数据"；按列表
    /// 分开记——共用一个槽位的话，两个窗口同时刷新会互相冲掉对方的原因。
    private var loadErrors: [String: String] = [:]

    /// 最近一次失败的任意列表的失败原因。
    var listLoadError: String? { loadErrors.values.first }

    func listLoadError(for list: String) -> String? { loadErrors[list] }

    private func fetchList<T>(_ list: String, _ body: () async throws -> T) async -> T? {
        loadErrors[list] = nil
        do {
            return try await body()
        } catch {
            loadErrors[list] = error.localizedDescription
            return nil
        }
    }

    func fetchBatches() async -> [QuarantineBatch] {
        await fetchList("batches") {
            try JSONDecoder().decode([QuarantineBatch].self,
                                     from: try await EngineClient.shared.run(["batches", "--json"]))
        } ?? []
    }

    func fetchBackups() async -> [BackupEntry] {
        await fetchList("backups") {
            try JSONDecoder().decode(BackupList.self,
                                     from: try await EngineClient.shared.run(["backups", "--json"])).backups
        } ?? []
    }

    /// 恢复结果里需要用户知道的提示（逐条未能恢复的会话、找不到备份等），带 ⚠。
    private func restoreNotes(_ result: RestoreResult) -> [String] {
        var notes: [String] = []
        for failure in result.failed ?? [] {
            notes.append("⚠ 未能恢复 \((failure.primary as NSString).lastPathComponent)：\(failure.error)")
        }
        // 引擎的 note 按行给出，其中一行是失败摘要——与上面的逐条明细重复，跳过。
        for line in (result.note ?? "").split(separator: "\n") where !line.isEmpty {
            if line.contains("项文件会话未能恢复") { continue }
            notes.append("⚠ \(line)")
        }
        return notes
    }

    /// Awaitable "恢复最近清理" — lives inside the quarantine window now.
    func restoreLast() async throws -> String {
        try await restoreFiles(arguments: ["restore", "--last", "--json"], label: "最近一次清理")
    }

    /// Awaitable multi-batch restore (quarantine window's 恢复选中批次).
    func restoreBatches(_ batchIds: [String]) async throws -> String {
        guard !batchIds.isEmpty else { throw EngineFailure.engineFailed("未选择任何隔离批次") }
        guard !busy else { throw EngineFailure.engineFailed("正在处理其他操作，请稍后再试") }
        begin()
        var restored = 0
        var skipped = 0
        var dbRestored = 0
        var failed = 0
        var notes: [String] = []
        var errors: [String] = []
        var firstError: Error?
        // 逐批执行、逐批记错：勾选的批次里有一个出问题（比如刚被删掉、或整个批次
        // 的副本都已不在），不能把前面已经恢复成功的批次也说成"恢复失败"。
        // 恢复一个批次 = 撤销那一次 clean：引擎按活动日志把该批次关联的库内会话
        // （只限那次删掉的）从它自己的备份精确补回。这里不再另行执行
        // restore-db --last——最新备份可能来自另一次清理，含有用户之后才删除的
        // 会话，盲目恢复会违背用户意图。
        for batchId in batchIds {
            do {
                let data = try await runForeground(["restore", "--batch", batchId, "--json"])
                let result = try JSONDecoder().decode(RestoreResult.self, from: data)
                restored += result.restored
                skipped += result.skipped
                dbRestored += result.dbRestored ?? 0
                failed += result.failed?.count ?? 0
                notes += restoreNotes(result)
            } catch {
                let (status, logLine) = failureText(error, action: "批次 \(batchId) 的恢复")
                self.log(logLine)
                errors.append("⚠ \(status)")
                firstError = firstError ?? error
            }
        }
        if restored == 0 && dbRestored == 0, let firstError {
            // 一项都没恢复成：按失败报出第一个原因（逐批原因已在上面的日志里）。
            let (status, _) = failureText(firstError, action: "恢复")
            self.finish(status, rescanAfter: true)
            throw firstError
        }
        var message = "恢复 \(restored) 项"
        if skipped > 0 { message += "（跳过 \(skipped)）" }
        if failed > 0 { message += " · 未能恢复 \(failed) 项" }
        if dbRestored > 0 { message += " · 库内恢复 \(dbRestored) 项" }
        if !errors.isEmpty { message += " · \(errors.count) 个批次未能处理" }
        self.log("✓ \(message)（\(batchIds.count) 个批次）")
        let extras = notes + errors
        for note in extras { self.log(note) }
        self.finish(message, rescanAfter: true)
        // 提示逐条附在返回文案后面：隔离区窗口的状态行把它们完整显示出来，
        // 不用再去日志控制台里找"为什么这一项没恢复"。
        return extras.isEmpty ? message : message + "\n" + extras.joined(separator: "\n")
    }

    /// Awaitable multi-batch purge (quarantine window's 删除选中批次).
    func purgeBatches(_ batchIds: [String]) async throws -> String {
        guard !batchIds.isEmpty else { throw EngineFailure.engineFailed("未选择任何隔离批次") }
        guard !busy else { throw EngineFailure.engineFailed("正在处理其他操作，请稍后再试") }
        begin()
        var purged = 0
        var bytes = 0
        var items = 0
        var errors: [String] = []
        var firstError: Error?
        // 同 restoreBatches：逐批执行、逐批记错，已经删掉的批次要如实报数。
        for batchId in batchIds {
            do {
                let data = try await runForeground([
                    "purge", "--batch", batchId, "--apply", "--yes", "--json",
                ])
                let result = try JSONDecoder().decode(PurgeResult.self, from: data)
                purged += 1
                bytes += result.bytes ?? 0
                items += result.removedItems ?? 0
            } catch {
                let (status, logLine) = failureText(error, action: "批次 \(batchId) 的删除")
                self.log(logLine)
                errors.append("⚠ \(status)")
                firstError = firstError ?? error
            }
        }
        if purged == 0, let firstError {
            let (status, _) = failureText(firstError, action: "删除批次")
            self.finish(status)
            throw firstError
        }
        var message = "已删除 \(purged) 个批次（\(items) 项），释放 \(formatBytes(bytes))"
        if !errors.isEmpty { message += "；另有 \(errors.count) 个批次未能删除" }
        self.log("✓ \(message)")
        for error in errors { self.log(error) }
        self.finish(message)
        return errors.isEmpty ? message : message + "\n" + errors.joined(separator: "\n")
    }

    /// Awaitable restore of one specific whole-database backup.
    func restoreDbBackup(_ backupFile: String) async throws -> String {
        guard !busy else { throw EngineFailure.engineFailed("正在处理其他操作，请稍后再试") }
        begin()
        do {
            let data = try await runForeground(["restore-db", "--file", backupFile, "--json"])
            let result = try JSONDecoder().decode(RestoreDbResult.self, from: data)
            let message = result.message ?? "库内恢复 \(result.restored) 项"
            self.log("✓ \(message)（备份 \(backupFile)）")
            self.finish(message, rescanAfter: true)
            return message
        } catch {
            let (status, logLine) = failureText(error, action: "备份恢复")
            self.log(logLine)
            self.finish(status)
            throw error
        }
    }

    private func restoreFiles(arguments: [String], label: String) async throws -> String {
        guard !busy else { throw EngineFailure.engineFailed("正在处理其他操作，请稍后再试") }
        begin()
        do {
            let fileData = try await runForeground(arguments)
            let fileResult = try JSONDecoder().decode(RestoreResult.self, from: fileData)
            // 库内部分由引擎在同一条 restore 命令里完成（只补回那一次清理删掉的
            // 会话）；此前这里再发一次 restore-db --last，会把更早某次清理的库内
            // 会话也一并恢复。
            var message = "文件恢复 \(fileResult.restored) 项"
            if fileResult.skipped > 0 { message += " · 跳过 \(fileResult.skipped) 项" }
            if let failed = fileResult.failed, !failed.isEmpty { message += " · 未能恢复 \(failed.count) 项" }
            if (fileResult.dbRestored ?? 0) > 0 { message += " · 库内恢复 \(fileResult.dbRestored ?? 0) 项" }
            self.log("✓ \(message)（\(label)）")
            let notes = restoreNotes(fileResult)
            for note in notes { self.log(note) }
            self.finish(message, rescanAfter: true)
            return notes.isEmpty ? message : message + "\n" + notes.joined(separator: "\n")
        } catch {
            let (status, logLine) = failureText(error, action: "恢复")
            self.log(logLine)
            self.finish(status)
            throw error
        }
    }

    // MARK: - Doctor / log

    func doctor() {
        guard !busy else { return }
        begin()
        Task { @MainActor in
            do {
                let data = try await runForeground(["doctor", "--json"])
                let result = try JSONDecoder().decode(DoctorResult.self, from: data)
                let found = result.roots.filter(\.exists).count
                self.log("— 健康检查 —")
                for root in result.roots where root.exists {
                    self.log("  ✓ \(root.source): \(root.root)")
                }
                for error in result.errors {
                    self.log("  ⚠ \(error)")
                }
                self.finish("健康检查：\(found)/\(result.roots.count) 根 · 磁盘可用 \(formatBytes(result.freeBytes)) · SQLite \(result.sqliteAvailable ? "可用" : "不可用")")
            } catch {
                let (status, logLine) = failureText(error, action: "健康检查")
                self.log(logLine)
                self.finish(status)
            }
        }
    }

    /// Structured journal fetch for the log window (newest first).
    func fetchLog(limit: Int = 100, action: String? = nil) async -> LogResult? {
        var args = ["log", "--limit", String(limit), "--json"]
        if let action { args += ["--action", action] }
        return await fetchList("log") {
            try JSONDecoder().decode(LogResult.self, from: try await EngineClient.shared.run(args))
        }
    }

    /// Awaitable journal deletion for one or more records (log window).
    func deleteLogEntries(_ entries: [LogResult.Entry]) async throws -> String {
        guard !entries.isEmpty else { throw EngineFailure.engineFailed("未选择任何日志记录") }
        let ids = entries.compactMap(\.id)
        guard !ids.isEmpty else { throw EngineFailure.engineFailed("该日志记录缺少删除标识") }
        guard !busy else { throw EngineFailure.engineFailed("正在处理其他操作，请稍后再试") }
        begin()
        do {
            let data = try await runForeground(["log-delete", "--ids", ids.joined(separator: ","), "--json"])
            let result = try JSONDecoder().decode(LogDeleteResult.self, from: data)
            let message = "已删除 \(result.removed) 条日志记录"
            self.log("✓ \(message)")
            self.finish(message)
            return message
        } catch {
            let (status, logLine) = failureText(error, action: "日志删除")
            self.log(logLine)
            self.finish(status)
            throw error
        }
    }

    func deleteLogEntry(_ entry: LogResult.Entry) async throws -> String {
        try await deleteLogEntries([entry])
    }

    /// Awaitable journal wipe (log window's 清空日志).
    func clearLog() async throws -> String {
        guard !busy else { throw EngineFailure.engineFailed("正在处理其他操作，请稍后再试") }
        begin()
        do {
            let data = try await runForeground(["log-clear", "--yes", "--json"])
            let result = try JSONDecoder().decode(LogClearResult.self, from: data)
            let message = "已清空 \(result.removed) 个月度日志文件"
            self.log("✓ \(message)")
            self.finish(message)
            return message
        } catch {
            let (status, logLine) = failureText(error, action: "清空日志")
            self.log(logLine)
            self.finish(status)
            throw error
        }
    }

    // MARK: - Preferences

    private func applyPrefs(_ prefs: PrefsResult) {
        agentView = prefs.agentView
        activityLog = prefs.activityLog
        backupEnabled = prefs.backup
        backupKeep = prefs.backupKeep
        protectedIds = Set(prefs.protectedIds ?? [])
        quarantineDirResolved = prefs.quarantineDir
        backupDirResolved = prefs.backupDir
        logDirResolved = prefs.journalDir
        settingsFileResolved = prefs.settingsFile
        prefsLoaded = true
        onUpdate?()
        onPrefsChanged?()
    }

    /// 读取设置并回填模型；失败只记日志（设置读不到不应阻断扫描）。
    @discardableResult
    private func loadPrefsIntoModel() async -> Bool {
        do {
            let data = try await EngineClient.shared.run(["settings", "--json"])
            let prefs = try JSONDecoder().decode(PrefsResult.self, from: data)
            self.applyPrefs(prefs)
            return true
        } catch {
            self.log("读取设置失败：\(error.localizedDescription)")
            self.prefsLoaded = false
            return false
        }
    }

    func setAgentView(_ view: String) {
        agentView = view
        onUpdate?()
        queueSetting("agent-view", view)
    }

    func setDirOverride(_ engineKey: String, _ value: String) {
        queueSetting(engineKey, value)
    }

    func setBackup(_ enabled: Bool) {
        backupEnabled = enabled
        onUpdate?()
        queueSetting("backup", enabled ? "on" : "off")
    }

    func setActivityLog(_ enabled: Bool) {
        activityLog = enabled
        onUpdate?()
        queueSetting("activity-log", enabled ? "on" : "off")
    }

    func setBackupKeep(_ n: Int) {
        backupKeep = n
        onUpdate?()
        queueSetting("backup-keep", String(n))
    }

    /// 保护/取消保护会话（右键菜单入口）。引擎侧 prefs 持久化，随后重扫。
    func setProtected(_ id: String, on: Bool) {
        guard !busy else {
            log("⚠ 正在处理其他操作，保护设置没有更改，请稍后再试。")
            return
        }
        begin()
        Task { @MainActor in
            do {
                var args = ["protect", "--ids", id, "--json"]
                if !on { args.append("--off") }
                _ = try await runForeground(args)
                if on {
                    self.protectedIds.insert(id)
                    self.log("🔒 已保护该会话：清理时将被永久跳过")
                } else {
                    self.protectedIds.remove(id)
                    self.log("🔓 已取消保护")
                }
                self.finish(on ? "已保护" : "已取消保护", rescanAfter: true)
            } catch {
                let (status, logLine) = failureText(error, action: "保护操作")
                self.log(logLine)
                self.finish(status)
            }
        }
    }

    /// 会话内容预览（右键菜单入口）。文件会话返回首尾消息。
    func fetchPreview(_ id: String) async throws -> PreviewResult {
        // 预览会整库重扫一次，不与正在进行的扫描/清理抢进度行与取消登记。
        guard !busy else { throw EngineFailure.engineFailed("正在处理其他操作，请稍后再试") }
        let data = try await EngineClient.shared.run(["preview", "--id", id, "--json"])
        return try JSONDecoder().decode(PreviewResult.self, from: data)
    }

    /// 统计聚合（journal 全量）。
    func fetchStats() async throws -> StatsResult {
        guard !busy else { throw EngineFailure.engineFailed("正在处理其他操作，请稍后再试") }
        let data = try await EngineClient.shared.run(["stats", "--json"])
        return try JSONDecoder().decode(StatsResult.self, from: data)
    }
}
