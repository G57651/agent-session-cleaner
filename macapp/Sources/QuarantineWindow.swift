import AppKit

// Restore center ("隔离区"): everything that was cleaned and can come back.
//
// ┌ 隔离批次 ☑全选 (left, checkbox multi-select) ┐  ┌ 批次明细 (browsed, read-only) ┐
// ┌ 库内备份 (整库快照，可按份恢复) ─────────────────────────────────────────────┐
// [↩恢复最近清理] [恢复选中批次] [删除选中批次] [恢复此备份]  [打开][刷新][关闭]
//
// 全选/勾选的目标是"批次"：勾选 N 个批次后，恢复/删除按钮作用于这 N 个批次；
// 未勾选任何批次时，作用于当前浏览的批次。

final class QuarantineWindowController: NSWindowController, NSTableViewDelegate, NSTableViewDataSource {
    weak var model: ScanViewModel?

    private var batches: [QuarantineBatch] = []
    private var backups: [BackupEntry] = []
    private var selectedBatchIndex = -1        // browsed batch (drives the detail pane)
    private var selectedBackupIndex = -1
    // 浏览位置按 id 记：列表按时间倒序，新批次插在最前面——只记下标的话，
    // 刷新一次下标就指到别的批次上，用户看着 A 的明细、点下去却作用在 B 上。
    private var browsedBatchId: String?
    private var browsedBackupFile: String?
    private var checkedBatchIds = Set<String>() // operation targets (checkboxes)

    private var summaryLabel: NSTextField!
    private var batchSelectAllCheck: NSButton!
    private var batchTable: NSTableView!
    private var itemTable: NSTableView!
    private var backupTable: NSTableView!
    private var statusLabel: NSTextField!
    private var restoreLastButton: NSButton!
    private var restoreBatchesButton: NSButton!
    private var deleteBatchesButton: NSButton!
    private var restoreBackupButton: NSButton!

    private let timeFormat: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "MM-dd HH:mm"
        return formatter
    }()

    convenience init(model: ScanViewModel) {
        self.init(window: nil)
        self.model = model
        let win = NSWindow(
            contentRect: NSRect(origin: .zero, size: clampedWindowSize(width: 760, height: 560)),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false
        )
        win.title = "隔离区与恢复"
        win.contentMinSize = NSSize(width: 720, height: 480)
        win.center()
        self.window = win
        setupUI()
        model.onQuarantineChanged = { [weak self] in self?.refreshAsync() }
        refreshAsync()
    }

    // onQuarantineChanged 闭包是 [weak self]，控制器释放后回调自动变 no-op。

    private func setupUI() {
        guard let window else { return }
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 760, height: 560))
        window.contentView = content

        let summary = NSTextField(labelWithString: "加载中…")
        summary.font = NSFont.systemFont(ofSize: 11)
        summary.textColor = NSColor.secondaryLabelColor
        summary.lineBreakMode = .byTruncatingMiddle
        // 标签默认的压缩抗性会让窗口跟着内容变宽：这里拼着完整的隔离区路径，
        // 路径一长窗口就被撑到比屏幕还宽。改为在标签里截断。
        summary.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        summary.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(summary)
        summaryLabel = summary

        // ── 左栏头：隔离批次 + 全选 ──────────────────────────────────────
        let batchHeaderLabel = NSTextField(labelWithString: "隔离批次")
        batchHeaderLabel.font = NSFont.boldSystemFont(ofSize: 11)
        batchHeaderLabel.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(batchHeaderLabel)

        let batchSelectAll = NSButton(checkboxWithTitle: "全选", target: self, action: #selector(batchSelectAllChanged(_:)))
        batchSelectAll.controlSize = .small
        batchSelectAll.font = NSFont.systemFont(ofSize: 11)
        batchSelectAll.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(batchSelectAll)
        batchSelectAllCheck = batchSelectAll

        // ── 批次列表（左，复选框多选）────────────────────────────────────
        let batch = NSTableView()
        batch.headerView = nil
        batch.addTableColumn(NSTableColumn(identifier: NSUserInterfaceItemIdentifier("batch")))
        batch.delegate = self
        batch.dataSource = self
        batch.rowHeight = 28
        batch.style = .sourceList
        let batchScroll = NSScrollView()
        batchScroll.documentView = batch
        batchScroll.hasVerticalScroller = true
        batchScroll.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(batchScroll)
        batchTable = batch

        // ── 批次明细（右，浏览用，只读）──────────────────────────────────
        let nameColumn = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("name"))
        nameColumn.title = "条目"
        nameColumn.width = 330
        let sizeColumn = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("size"))
        sizeColumn.title = "大小"
        sizeColumn.width = 68
        let items = NSTableView()
        items.addTableColumn(nameColumn)
        items.addTableColumn(sizeColumn)
        items.delegate = self
        items.dataSource = self
        items.rowHeight = 40
        items.usesAlternatingRowBackgroundColors = true
        let itemScroll = NSScrollView()
        itemScroll.documentView = items
        itemScroll.hasVerticalScroller = true
        itemScroll.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(itemScroll)
        itemTable = items

        // ── 库内备份 ─────────────────────────────────────────────────────
        let backupHeader = NSTextField(labelWithString: "库内备份（删除库内会话前的整库快照，可按份恢复）")
        backupHeader.font = NSFont.boldSystemFont(ofSize: 11)
        backupHeader.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(backupHeader)

        let backupTime = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("time"))
        backupTime.title = "备份时间"
        backupTime.width = 120
        let backupSource = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("source"))
        backupSource.title = "来源库"
        backupSource.width = 240
        let backupSize = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("size"))
        backupSize.title = "大小"
        backupSize.width = 70
        let backupsTable = NSTableView()
        backupsTable.addTableColumn(backupTime)
        backupsTable.addTableColumn(backupSource)
        backupsTable.addTableColumn(backupSize)
        backupsTable.delegate = self
        backupsTable.dataSource = self
        backupsTable.rowHeight = 26
        backupsTable.usesAlternatingRowBackgroundColors = true
        let backupScroll = NSScrollView()
        backupScroll.documentView = backupsTable
        backupScroll.hasVerticalScroller = true
        backupScroll.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(backupScroll)
        backupTable = backupsTable

        // ── 状态行 ───────────────────────────────────────────────────────
        // 恢复/删除的结果可能带多条提示（逐条未能恢复的会话、找不到备份…）：
        // 折行显示，而不是只留第一行、把原因截掉。
        let status = NSTextField(labelWithString: " ")
        status.font = NSFont.systemFont(ofSize: 11)
        status.textColor = NSColor.secondaryLabelColor
        status.lineBreakMode = .byWordWrapping
        status.maximumNumberOfLines = 4
        status.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        status.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(status)
        statusLabel = status

        // ── 按钮行 ───────────────────────────────────────────────────────
        func makeButton(_ title: String, _ action: Selector, tint: NSColor? = nil, symbol: String? = nil) -> NSButton {
            let button = NSButton(title: title, target: self, action: action)
            button.bezelStyle = .rounded
            button.controlSize = .small
            if let symbol {
                button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
                button.imagePosition = .imageLeading
            }
            button.contentTintColor = tint
            button.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(button)
            return button
        }
        let restoreLast = makeButton("恢复最近清理", #selector(restoreLastClicked(_:)),
                                     symbol: "arrow.uturn.backward")
        let restoreBatches = makeButton("恢复选中批次", #selector(restoreBatchesClicked(_:)))
        let deleteBatches = makeButton("删除选中批次", #selector(deleteBatchesClicked(_:)), tint: NSColor.systemRed)
        let restoreBackup = makeButton("恢复此备份", #selector(restoreBackupClicked(_:)))
        let open = makeButton("打开隔离区", #selector(openFolder(_:)))
        let refresh = makeButton("刷新", #selector(refreshClicked(_:)))
        let close = makeButton("关闭", #selector(closeWindow(_:)))
        close.keyEquivalent = "\r"
        restoreLastButton = restoreLast
        restoreBatchesButton = restoreBatches
        deleteBatchesButton = deleteBatches
        restoreBackupButton = restoreBackup

        NSLayoutConstraint.activate([
            summary.topAnchor.constraint(equalTo: content.topAnchor, constant: 12),
            summary.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            summary.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),

            batchHeaderLabel.topAnchor.constraint(equalTo: summary.bottomAnchor, constant: 8),
            batchHeaderLabel.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            batchSelectAll.leadingAnchor.constraint(equalTo: batchHeaderLabel.trailingAnchor, constant: 10),
            batchSelectAll.centerYAnchor.constraint(equalTo: batchHeaderLabel.centerYAnchor),

            batchScroll.topAnchor.constraint(equalTo: batchHeaderLabel.bottomAnchor, constant: 4),
            batchScroll.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            batchScroll.widthAnchor.constraint(equalToConstant: 264),
            batchScroll.bottomAnchor.constraint(equalTo: backupHeader.topAnchor, constant: -10),

            itemScroll.topAnchor.constraint(equalTo: summary.bottomAnchor, constant: 8),
            itemScroll.leadingAnchor.constraint(equalTo: batchScroll.trailingAnchor, constant: 10),
            itemScroll.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            itemScroll.bottomAnchor.constraint(equalTo: backupHeader.topAnchor, constant: -10),

            backupHeader.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            backupHeader.bottomAnchor.constraint(equalTo: backupScroll.topAnchor, constant: -4),

            backupScroll.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            backupScroll.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            backupScroll.heightAnchor.constraint(equalToConstant: 140),
            backupScroll.bottomAnchor.constraint(equalTo: status.topAnchor, constant: -8),

            status.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            status.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            status.bottomAnchor.constraint(equalTo: restoreLast.topAnchor, constant: -6),

            restoreLast.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            restoreLast.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -12),
            restoreBatches.leadingAnchor.constraint(equalTo: restoreLast.trailingAnchor, constant: 8),
            restoreBatches.centerYAnchor.constraint(equalTo: restoreLast.centerYAnchor),
            deleteBatches.leadingAnchor.constraint(equalTo: restoreBatches.trailingAnchor, constant: 8),
            deleteBatches.centerYAnchor.constraint(equalTo: restoreLast.centerYAnchor),
            restoreBackup.leadingAnchor.constraint(equalTo: deleteBatches.trailingAnchor, constant: 8),
            restoreBackup.centerYAnchor.constraint(equalTo: restoreLast.centerYAnchor),
            close.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            close.centerYAnchor.constraint(equalTo: restoreLast.centerYAnchor),
            refresh.trailingAnchor.constraint(equalTo: close.leadingAnchor, constant: -8),
            refresh.centerYAnchor.constraint(equalTo: restoreLast.centerYAnchor),
            open.trailingAnchor.constraint(equalTo: refresh.leadingAnchor, constant: -8),
            open.centerYAnchor.constraint(equalTo: restoreLast.centerYAnchor),
        ])
    }

    // MARK: - Selection accessors

    private var selectedBatch: QuarantineBatch? {
        guard selectedBatchIndex >= 0, selectedBatchIndex < batches.count else { return nil }
        return batches[selectedBatchIndex]
    }

    private var selectedBackup: BackupEntry? {
        guard selectedBackupIndex >= 0, selectedBackupIndex < backups.count else { return nil }
        return backups[selectedBackupIndex]
    }

    /// 恢复/删除按钮的作用对象：勾选的批次；一个都没勾时是当前浏览的批次。
    private var targetBatchIds: [String] {
        if !checkedBatchIds.isEmpty {
            return batches.filter { checkedBatchIds.contains($0.batchId) }.map(\.batchId)
        }
        if let batch = selectedBatch { return [batch.batchId] }
        return []
    }

    private func date(of batch: QuarantineBatch) -> Date {
        parseEngineDate(batch.createdAt) ?? Date()
    }

    // MARK: - Refresh

    func refreshAsync() {
        Task { @MainActor in
            async let fetchedBatches = self.model?.fetchBatches() ?? []
            async let fetchedBackups = self.model?.fetchBackups() ?? []
            self.batches = await fetchedBatches
            self.backups = await fetchedBackups
            // 数据可能已变化，丢弃过期的勾选
            self.checkedBatchIds = self.checkedBatchIds.filter { id in
                self.batches.contains { $0.batchId == id }
            }
            self.selectedBatchIndex = Self.resolveIndex(self.selectedBatchIndex, preferred: self.browsedBatchId,
                                                        in: self.batches.map(\.batchId))
            self.selectedBackupIndex = Self.resolveIndex(self.selectedBackupIndex, preferred: self.browsedBackupFile,
                                                         in: self.backups.map(\.file))
            self.reloadAll()
            // 引擎报错时上面两个列表都会是空的：必须说明是"加载失败"，而不是
            // 让人以为隔离区里什么都没有。
            if let error = self.model?.listLoadError(for: "batches") ?? self.model?.listLoadError(for: "backups") {
                self.setStatus("列表加载失败：\(error)")
            }
        }
    }

    /// 刷新后重新定位浏览位置：之前浏览的那一项还在就跟着它走，不在了才按下标收敛。
    private static func resolveIndex(_ index: Int, preferred id: String?, in ids: [String]) -> Int {
        if let id, let found = ids.firstIndex(of: id) { return found }
        return ids.isEmpty ? -1 : min(max(index, 0), ids.count - 1)
    }

    private func reloadAll() {
        batchTable.reloadData()
        itemTable.reloadData()
        backupTable.reloadData()
        if selectedBatchIndex >= 0 {
            batchTable.selectRowIndexes(IndexSet(integer: selectedBatchIndex), byExtendingSelection: false)
        }
        if selectedBackupIndex >= 0 {
            backupTable.selectRowIndexes(IndexSet(integer: selectedBackupIndex), byExtendingSelection: false)
        }
        // 已恢复的条目早已搬回原位，不再占隔离区的空间：占用只算还在隔离区里的。
        let liveItems = batches.flatMap { $0.items.filter { $0.restoredAt == nil } }
        let restoredCount = batches.reduce(0) { $0 + $1.items.count } - liveItems.count
        let totalBytes = liveItems.reduce(0) { $0 + $1.sizeBytes }
        let dir = model?.quarantineDirResolved ?? "~/.agent-session-cleaner/quarantine"
        let batchPart = batches.isEmpty
            ? "隔离批次 0 个"
            : "隔离批次 \(batches.count) 个 · 占用 \(liveItems.count) 项 · 累计 \(formatBytes(totalBytes))"
              + (restoredCount > 0 ? "（另有 \(restoredCount) 项已恢复）" : "")
        let backupPart = backups.isEmpty
            ? "库内备份 0 份"
            : "库内备份 \(backups.count) 份 · 累计 \(formatBytes(backups.reduce(0) { $0 + $1.sizeBytes }))"
        summaryLabel.stringValue = "\(batchPart) · \(backupPart) · \(dir)"
        reloadButtons()
    }

    private func reloadButtons() {
        let busy = model?.busy ?? true
        restoreLastButton.isEnabled = !busy
        restoreBackupButton.isEnabled = selectedBackup != nil && !busy

        let targets = targetBatchIds
        let checkedCount = checkedBatchIds.count
        if checkedCount > 0 {
            restoreBatchesButton.title = "恢复选中批次（\(checkedCount)）"
            deleteBatchesButton.title = "删除选中批次（\(checkedCount)）"
        } else {
            restoreBatchesButton.title = "恢复选中批次"
            deleteBatchesButton.title = "删除选中批次"
        }
        restoreBatchesButton.isEnabled = !targets.isEmpty && !busy
        deleteBatchesButton.isEnabled = !targets.isEmpty && !busy

        batchSelectAllCheck.isEnabled = !batches.isEmpty && !busy
        batchSelectAllCheck.state = (!batches.isEmpty && checkedBatchIds.count == batches.count) ? .on : .off
    }

    private func setStatus(_ text: String) {
        statusLabel.stringValue = text.isEmpty ? " " : text
    }

    // MARK: - Actions

    @objc private func restoreLastClicked(_ sender: NSButton) {
        guard let model, !model.busy else { return }
        Task { @MainActor in
            do {
                self.setStatus(try await model.restoreLast())
            } catch {
                self.setStatus(error.localizedDescription)
            }
            self.refreshAsync()
        }
    }

    @objc private func batchCheckChanged(_ sender: NSButton) {
        guard let id = sender.identifier?.rawValue else { return }
        if sender.state == .on {
            checkedBatchIds.insert(id)
        } else {
            checkedBatchIds.remove(id)
        }
        reloadButtons()
    }

    @objc private func batchSelectAllChanged(_ sender: NSButton) {
        // reloadData 会清空行选中，保留正在浏览的批次（detail 面板不跳变）。
        let browsed = selectedBatchIndex
        if sender.state == .on {
            for batch in batches { checkedBatchIds.insert(batch.batchId) }
        } else {
            checkedBatchIds.removeAll()
        }
        batchTable.reloadData()
        if browsed >= 0 {
            batchTable.selectRowIndexes(IndexSet(integer: browsed), byExtendingSelection: false)
        }
        reloadButtons()
    }

    @objc private func restoreBatchesClicked(_ sender: NSButton) {
        let ids = targetBatchIds
        guard !ids.isEmpty, let model, !model.busy else { return }
        Task { @MainActor in
            do {
                self.setStatus(try await model.restoreBatches(ids))
            } catch {
                self.setStatus(error.localizedDescription)
            }
            self.refreshAsync()
        }
    }

    @objc private func deleteBatchesClicked(_ sender: NSButton) {
        let ids = targetBatchIds
        guard !ids.isEmpty, let model, !model.busy else { return }
        let checked = !checkedBatchIds.isEmpty
        let scopeText = checked ? "勾选的 \(ids.count) 个批次" : "当前浏览的批次"
        // 把要删的批次点名写出来：这是不可恢复的操作，确认框必须让人核对得了对象。
        let targets = batches.filter { ids.contains($0.batchId) }
        let names = targets.prefix(3)
            .map { "\(timeFormat.string(from: date(of: $0)))（\($0.items.count) 项）" }
            .joined(separator: "、")
        let more = targets.count > 3 ? " 等 \(targets.count) 个" : ""
        // 一个条目都没勾、也没浏览到任何批次时 targetBatchIds 为空，按钮本身已
        // 禁用；这里再兜一层，避免出现"将删除："后面什么都没有的确认框。
        guard !targets.isEmpty else { return }
        guard confirm(
            question: "永久删除\(scopeText)（不可恢复）？",
            detail: "将删除：\(names)\(more)\n删除后这些隔离副本不可恢复，之后不能再从「隔离区」把它们找回。",
            destructive: true
        ) else { return }
        Task { @MainActor in
            do {
                self.setStatus(try await model.purgeBatches(ids))
            } catch {
                self.setStatus(error.localizedDescription)
            }
            self.checkedBatchIds.removeAll()
            self.refreshAsync()
        }
    }

    @objc private func restoreBackupClicked(_ sender: NSButton) {
        guard let backup = selectedBackup, let model, !model.busy else { return }
        // 这是直接写主库的操作（不是可撤销的隔离区搬移）：先让用户确认要恢复的是
        // 哪一份快照、什么时候生成的，再动手。
        let when = backup.mtimeMs > 0
            ? DateFormatter.localizedString(from: Date(timeIntervalSince1970: backup.mtimeMs / 1000),
                                            dateStyle: .short, timeStyle: .short)
            : "时间未知"
        let detail = "把这份快照里、主库中已经缺失的会话补回主库：\(backup.file)\n"
            + "快照时间：\(when)\n主库：\(backup.liveDb ?? "（引擎按文件名匹配）")\n"
            + "已存在的会话不会被覆盖。"
        guard confirm(question: "从这份备份恢复库内会话？", detail: detail) else { return }
        Task { @MainActor in
            do {
                self.setStatus(try await model.restoreDbBackup(backup.file))
            } catch {
                self.setStatus(error.localizedDescription)
            }
            self.refreshAsync()
        }
    }

    @objc private func openFolder(_ sender: NSButton) {
        // 目录以引擎返回的为准；还没拿到之前不猜默认位置（猜的话会落到登录用户
        // 的真实 home 里，凭空建出一个目录）。
        guard let path = model?.quarantineDirResolved else { return }
        try? FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
        NSWorkspace.shared.open(URL(fileURLWithPath: path))
    }

    @objc private func refreshClicked(_ sender: NSButton) {
        refreshAsync()
    }

    @objc private func closeWindow(_ sender: NSButton) {
        close()
    }

    // MARK: - NSTableView

    func numberOfRows(in tableView: NSTableView) -> Int {
        if tableView === batchTable { return batches.count }
        if tableView === backupTable { return backups.count }
        return selectedBatch?.items.count ?? 0
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        if tableView === batchTable {
            guard row < batches.count else { return nil }
            let batch = batches[row]
            // 大小只算还留在隔离区里的条目（已恢复的早已搬回原位）。
            let live = batch.items.filter { $0.restoredAt == nil }
            let allRestored = !batch.items.isEmpty && live.isEmpty
            let text = "\(timeFormat.string(from: date(of: batch))) · "
                + (allRestored
                    ? "\(batch.items.count) 项 · 已全部恢复"
                    : "\(live.count) 项 · \(formatBytes(live.reduce(0) { $0 + $1.sizeBytes }))"
                      + (live.count == batch.items.count ? "" : "（另 \(batch.items.count - live.count) 项已恢复）"))
            return checkableCell(id: batch.batchId, checked: checkedBatchIds.contains(batch.batchId), text: text)
        }
        if tableView === backupTable {
            guard row < backups.count else { return nil }
            let backup = backups[row]
            let date = Date(timeIntervalSince1970: backup.mtimeMs / 1000)
            switch tableColumn?.identifier.rawValue {
            case "time":
                return labeledCell(text: timeFormat.string(from: date), secondary: false)
            case "size":
                return labeledCell(text: formatBytes(backup.sizeBytes), secondary: true, rightAligned: true)
            default:
                let name = (backup.file as NSString).lastPathComponent
                let text = backup.sourceLabel != nil
                    ? "\(backup.sourceLabel!) · \(name)"
                    : "\(name)（未匹配当前库）"
                return labeledCell(text: text, secondary: backup.sourceLabel == nil)
            }
        }
        // 批次明细：双行单元格（名称 + 原路径），只读
        guard let batch = selectedBatch, row < batch.items.count, let column = tableColumn else { return nil }
        let item = batch.items[row]
        if column.identifier.rawValue == "size" {
            return labeledCell(text: formatBytes(item.sizeBytes), secondary: true, rightAligned: true)
        }
        let restored = item.restoredAt != nil
        let name = (item.primary as NSString).lastPathComponent
        let title = restored ? "\(item.sourceLabel ?? item.source) · \(name)　✓ 已恢复" : "\(item.sourceLabel ?? item.source) · \(name)"
        let originalPath = item.paths?.first?.from ?? item.primary
        return twoLineCell(title: title, detail: originalPath, secondary: restored)
    }

    private func checkableCell(id: String, checked: Bool, text: String) -> NSView {
        let cell = NSTableCellView()
        cell.wantsLayer = true
        let box = NSButton(checkboxWithTitle: "", target: self, action: #selector(batchCheckChanged(_:)))
        box.controlSize = .small
        box.identifier = NSUserInterfaceItemIdentifier(id)
        box.state = checked ? .on : .off
        box.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(box)

        let label = NSTextField(labelWithString: text)
        label.font = NSFont.systemFont(ofSize: 11)
        label.lineBreakMode = .byTruncatingTail
        label.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(label)
        NSLayoutConstraint.activate([
            box.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 4),
            box.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
            label.leadingAnchor.constraint(equalTo: box.trailingAnchor, constant: 2),
            label.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -6),
            label.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
        ])
        return cell
    }

    private func labeledCell(text: String, secondary: Bool, rightAligned: Bool = false) -> NSView {
        let cell = NSTableCellView()
        cell.wantsLayer = true
        let label = NSTextField(labelWithString: text)
        label.font = NSFont.systemFont(ofSize: 11)
        label.lineBreakMode = .byTruncatingTail
        label.textColor = secondary ? NSColor.secondaryLabelColor : NSColor.labelColor
        if rightAligned { label.alignment = .right }
        label.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 6),
            label.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -6),
            label.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
        ])
        return cell
    }

    private func twoLineCell(title: String, detail: String, secondary: Bool) -> NSView {
        let cell = NSTableCellView()
        cell.wantsLayer = true
        let titleLabel = NSTextField(labelWithString: title)
        titleLabel.font = NSFont.systemFont(ofSize: 11, weight: secondary ? .regular : .medium)
        titleLabel.textColor = secondary ? NSColor.secondaryLabelColor : NSColor.labelColor
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        let detailLabel = NSTextField(labelWithString: detail)
        detailLabel.font = NSFont.systemFont(ofSize: 9)
        detailLabel.textColor = NSColor.tertiaryLabelColor
        detailLabel.lineBreakMode = .byTruncatingHead
        detailLabel.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(titleLabel)
        cell.addSubview(detailLabel)
        NSLayoutConstraint.activate([
            titleLabel.topAnchor.constraint(equalTo: cell.topAnchor, constant: 4),
            titleLabel.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 6),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -6),
            detailLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 2),
            detailLabel.leadingAnchor.constraint(equalTo: titleLabel.leadingAnchor),
            detailLabel.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -6),
            detailLabel.bottomAnchor.constraint(lessThanOrEqualTo: cell.bottomAnchor, constant: -3),
        ])
        return cell
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        guard let table = notification.object as? NSTableView else { return }
        if table === batchTable {
            selectedBatchIndex = table.selectedRow
            browsedBatchId = selectedBatch?.batchId
            itemTable.reloadData()
        } else if table === backupTable {
            selectedBackupIndex = table.selectedRow
            browsedBackupFile = selectedBackup?.file
        }
        reloadButtons()
    }
}
