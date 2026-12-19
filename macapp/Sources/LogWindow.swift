import AppKit

// Activity journal browser ("运行日志"), built like the quarantine window:
// entry list on the left (filterable by action), selected entry's detail on
// the right (header + item rows), open-folder/refresh in the button row, and
// auto-refresh whenever the engine runs.

final class LogWindowController: NSWindowController, NSTableViewDelegate, NSTableViewDataSource, NSMenuDelegate {
    weak var model: ScanViewModel?

    private var entries: [LogResult.Entry] = []
    private var dir: String?
    private var selectedEntryIndex = -1
    /// 浏览的条目按 id 记（新记录插在最前面，只记下标会串到别的记录上）。
    private var browsedEntryId: String?
    private var actionFilter: String? // nil = 全部
    /// Entry ids checked in the list (for 删除选中条目).
    private var selectedEntryIds = Set<String>()

    private var summaryLabel: NSTextField!
    private var filterPopup: NSPopUpButton!
    private var entryTable: NSTableView!
    private var detailHeader: NSTextField!
    private var itemTable: NSTableView!
    private var statusLabel: NSTextField!
    private var selectAllCheck: NSButton!
    private var deleteSelectedButton: NSButton!
    private var clearLogButton: NSButton!

    private let timeFormat: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "MM-dd HH:mm"
        return formatter
    }()
    private let fullTimeFormat: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return formatter
    }()

    /// Journal action → display label, mirroring src/journal.mjs.
    private static let actionLabels: [(key: String?, title: String)] = [
        (nil, "全部"),
        ("clean", "清理"),
        ("restore", "文件恢复"),
        ("restore-db", "库内恢复"),
        ("purge", "清空批次"),
    ]

    convenience init(model: ScanViewModel) {
        self.init(window: nil)
        self.model = model
        let win = NSWindow(
            contentRect: NSRect(origin: .zero, size: clampedWindowSize(width: 760, height: 520)),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false
        )
        win.title = "运行日志"
        win.contentMinSize = NSSize(width: 720, height: 480)
        win.center()
        self.window = win
        setupUI()
        model.onLogChanged = { [weak self] in self?.refreshAsync() }
        refreshAsync()
    }

    // 注意：onLogChanged 闭包是 [weak self]，控制器释放后回调自动变 no-op，
    // 不需要在 deinit 里手动摘除（deinit 无法触碰 @MainActor 属性）。

    private func setupUI() {
        guard let window else { return }
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 760, height: 520))
        window.contentView = content

        let summary = NSTextField(labelWithString: "加载中…")
        summary.font = NSFont.systemFont(ofSize: 11)
        summary.textColor = NSColor.secondaryLabelColor
        summary.lineBreakMode = .byTruncatingMiddle
        // 长路径在标签里截断，不把窗口撑宽（同隔离区窗口）。
        summary.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        summary.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(summary)
        summaryLabel = summary

        // ── 条目选择工具行（全选 / 批量删除）─────────────────────────────
        let selectAll = NSButton(checkboxWithTitle: "全选", target: self, action: #selector(selectAllChanged(_:)))
        selectAll.controlSize = .small
        selectAll.font = NSFont.systemFont(ofSize: 11)
        selectAll.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(selectAll)
        selectAllCheck = selectAll

        let deleteSelected = NSButton(title: "删除选中条目", target: self, action: #selector(deleteSelectedClicked(_:)))
        deleteSelected.bezelStyle = .rounded
        deleteSelected.controlSize = .small
        deleteSelected.image = NSImage(systemSymbolName: "trash", accessibilityDescription: nil)
        deleteSelected.imagePosition = .imageLeading
        deleteSelected.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(deleteSelected)
        deleteSelectedButton = deleteSelected

        // ── 日志条目（左）────────────────────────────────────────────────
        let entry = NSTableView()
        entry.headerView = nil
        entry.addTableColumn(NSTableColumn(identifier: NSUserInterfaceItemIdentifier("entry")))
        entry.delegate = self
        entry.dataSource = self
        entry.rowHeight = 40
        entry.style = .sourceList
        let entryScroll = NSScrollView()
        entryScroll.documentView = entry
        entryScroll.hasVerticalScroller = true
        entryScroll.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(entryScroll)
        entryTable = entry

        // ── 详情（右）：头部信息 + 条目明细 ──────────────────────────────
        let header = NSTextField(labelWithString: "选择一条日志查看详情")
        header.font = NSFont.systemFont(ofSize: 11)
        header.textColor = NSColor.secondaryLabelColor
        header.lineBreakMode = .byWordWrapping
        header.maximumNumberOfLines = 8
        // 长备份路径在标签里折行/截断，不把窗口撑宽。
        header.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        header.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(header)
        detailHeader = header

        let nameColumn = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("name"))
        nameColumn.title = "涉及条目"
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

        // ── 状态行 ───────────────────────────────────────────────────────
        let status = NSTextField(labelWithString: " ")
        status.font = NSFont.systemFont(ofSize: 11)
        status.textColor = NSColor.secondaryLabelColor
        status.lineBreakMode = .byTruncatingTail
        status.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        status.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(status)
        statusLabel = status

        // ── 按钮行 ───────────────────────────────────────────────────────
        let filterLabel = NSTextField(labelWithString: "动作：")
        filterLabel.font = NSFont.systemFont(ofSize: 11)
        filterLabel.textColor = NSColor.secondaryLabelColor
        filterLabel.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(filterLabel)

        let popup = NSPopUpButton()
        for (_, title) in Self.actionLabels {
            popup.addItem(withTitle: title)
        }
        popup.target = self
        popup.action = #selector(filterChanged(_:))
        popup.controlSize = .small
        popup.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(popup)
        filterPopup = popup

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
        let clearLog = makeButton("清空日志", #selector(clearLogClicked(_:)), tint: NSColor.systemRed)
        let open = makeButton("打开日志文件夹", #selector(openFolder(_:)), symbol: "folder")
        let refresh = makeButton("刷新", #selector(refreshClicked(_:)))
        let close = makeButton("关闭", #selector(closeWindow(_:)))
        close.keyEquivalent = "\r"
        clearLogButton = clearLog

        // 右键：删除此条目
        let entryMenu = NSMenu()
        entryMenu.delegate = self
        entry.menu = entryMenu

        NSLayoutConstraint.activate([
            summary.topAnchor.constraint(equalTo: content.topAnchor, constant: 12),
            summary.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            summary.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),

            selectAllCheck.topAnchor.constraint(equalTo: summary.bottomAnchor, constant: 8),
            selectAllCheck.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            deleteSelectedButton.leadingAnchor.constraint(equalTo: selectAllCheck.trailingAnchor, constant: 8),
            deleteSelectedButton.centerYAnchor.constraint(equalTo: selectAllCheck.centerYAnchor),
            entryScroll.topAnchor.constraint(equalTo: selectAllCheck.bottomAnchor, constant: 6),
            entryScroll.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            entryScroll.widthAnchor.constraint(equalToConstant: 260),
            entryScroll.bottomAnchor.constraint(equalTo: status.topAnchor, constant: -8),

            header.topAnchor.constraint(equalTo: summary.bottomAnchor, constant: 8),
            header.leadingAnchor.constraint(equalTo: entryScroll.trailingAnchor, constant: 10),
            header.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),

            itemScroll.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 8),
            itemScroll.leadingAnchor.constraint(equalTo: entryScroll.trailingAnchor, constant: 10),
            itemScroll.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            itemScroll.bottomAnchor.constraint(equalTo: status.topAnchor, constant: -8),

            status.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            status.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
        ])

        // 底部按钮行：NSStackView 统一排版，杜绝手写 centerY 链的错位
        let flexible = NSView()
        flexible.setContentHuggingPriority(.init(1), for: .horizontal)
        flexible.setContentCompressionResistancePriority(.init(1), for: .horizontal)
        let buttonRow = NSStackView(views: [filterLabel, popup, clearLogButton, flexible, open, refresh, close])
        buttonRow.orientation = .horizontal
        buttonRow.alignment = .centerY
        buttonRow.spacing = 8
        buttonRow.setCustomSpacing(10, after: clearLogButton)
        buttonRow.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(buttonRow)
        NSLayoutConstraint.activate([
            status.bottomAnchor.constraint(equalTo: buttonRow.topAnchor, constant: -6),
            buttonRow.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            buttonRow.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            buttonRow.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -12),
        ])
    }

    // MARK: - Refresh

    func refreshAsync() {
        Task { @MainActor in
            let result = await self.model?.fetchLog(limit: 100, action: self.actionFilter)
            self.entries = result?.entries ?? []
            self.dir = result?.dir
            // 数据可能已变化，丢弃过期的勾选
            self.selectedEntryIds = self.selectedEntryIds.filter { id in
                self.entries.contains { $0.id == id }
            }
            if let id = self.browsedEntryId, let found = self.entries.firstIndex(where: { $0.id == id }) {
                self.selectedEntryIndex = found
            } else if self.entries.isEmpty {
                self.selectedEntryIndex = -1
            } else {
                self.selectedEntryIndex = min(max(self.selectedEntryIndex, 0), self.entries.count - 1)
            }
            self.reloadAll()
            // 引擎报错时列表会是空的：说明是"加载失败"，而不是"还没有日志"。
            if let error = self.model?.listLoadError(for: "log") { self.setStatus("日志加载失败：\(error)") }
        }
    }

    private func reloadAll() {
        entryTable.reloadData()
        itemTable.reloadData()
        if selectedEntryIndex >= 0 {
            entryTable.selectRowIndexes(IndexSet(integer: selectedEntryIndex), byExtendingSelection: false)
        }
        let filterTitle = Self.actionLabels.first { $0.key == actionFilter }?.title ?? "全部"
        let dir = dir ?? model?.logDirResolved ?? "~/.agent-session-cleaner/logs"
        summaryLabel.stringValue = entries.isEmpty
            ? "还没有日志记录 · \(dir)"
            : "\(entries.count) 条记录（\(filterTitle)）· \(dir)"
        updateDetail()
        reloadButtons()
    }

    private func reloadButtons() {
        let busy = model?.busy ?? true
        clearLogButton.isEnabled = !busy
        reloadSelectionUI()
    }

    private func reloadSelectionUI() {
        let busy = model?.busy ?? true
        deleteSelectedButton.isEnabled = !selectedEntryIds.isEmpty && !busy
        if entries.isEmpty {
            selectAllCheck.isEnabled = false
            selectAllCheck.state = .off
        } else {
            selectAllCheck.isEnabled = !busy
            selectAllCheck.state = selectedEntryIds.count == entries.count ? .on : .off
        }
    }

    private func setStatus(_ text: String) {
        statusLabel.stringValue = text.isEmpty ? " " : text
    }

    private var selectedEntry: LogResult.Entry? {
        guard selectedEntryIndex >= 0, selectedEntryIndex < entries.count else { return nil }
        return entries[selectedEntryIndex]
    }

    // MARK: - Display helpers

    private func date(of entry: LogResult.Entry) -> Date {
        parseEngineDate(entry.time) ?? Date()
    }

    private func entryTitle(_ entry: LogResult.Entry) -> String {
        switch entry.action {
        case "clean":
            return "清理 · 文件 \(entry.quarantined ?? 0) 项 · 库内 \(entry.dbDeleted ?? 0) 项"
        case "restore":
            let skipped = entry.skipped ?? 0
            var title = skipped > 0
                ? "文件恢复 \(entry.restored ?? 0) 项（跳过 \(skipped)）"
                : "文件恢复 \(entry.restored ?? 0) 项"
            if let db = entry.dbRestored, db > 0 { title += " · 库内 \(db) 项" }
            return title
        case "restore-db":
            return "库内恢复 \(entry.restored ?? 0) 项"
        case "purge":
            return "清空批次 \(entry.removed ?? 0) 个 · 释放 \(formatBytes(entry.bytes ?? 0))"
        default:
            return entry.action
        }
    }

    private func detailText(_ entry: LogResult.Entry) -> String {
        var lines: [String] = []
        let actionTitle = Self.actionLabels.first { $0.key == entry.action }?.title ?? entry.action
        lines.append("\(actionTitle) · \(fullTimeFormat.string(from: date(of: entry)))")
        switch entry.action {
        case "clean":
            if let mode = entry.mode {
                let modeText = mode == "permanent" ? "永久删除" : mode == "trash" ? "系统回收站" : "隔离区"
                lines.append("模式：\(modeText)")
            }
            if let batch = entry.batch { lines.append("批次：\(batch)") }
            lines.append("文件会话 \(entry.quarantined ?? 0) 项（\(formatBytes(entry.quarantinedBytes ?? 0))）· 库内会话 \(entry.dbDeleted ?? 0) 项")
            for backup in entry.backups ?? [] {
                lines.append("备份：\(backup)")
            }
        case "restore":
            var line = "恢复 \(entry.restored ?? 0) 项 · 跳过 \(entry.skipped ?? 0) 项"
            if let db = entry.dbRestored, db > 0 { line += " · 库内 \(db) 项" }
            lines.append(line)
        case "restore-db":
            if let backup = entry.backup { lines.append("备份：\(backup)") }
            if let liveDb = entry.liveDb { lines.append("主库：\(liveDb)") }
        case "purge":
            for batch in entry.batches ?? [] {
                lines.append("批次：\(batch)")
            }
        default:
            break
        }
        return lines.joined(separator: "\n")
    }

    private func updateDetail() {
        guard let entry = selectedEntry else {
            detailHeader.stringValue = entries.isEmpty
                ? "暂无日志"
                : "选择左侧一条日志查看详情"
            itemTable.reloadData()
            return
        }
        detailHeader.stringValue = detailText(entry)
        itemTable.reloadData()
    }

    // MARK: - Actions

    @objc private func entryCheckChanged(_ sender: NSButton) {
        guard let id = sender.identifier?.rawValue else { return }
        if sender.state == .on {
            selectedEntryIds.insert(id)
        } else {
            selectedEntryIds.remove(id)
        }
        reloadSelectionUI()
    }

    @objc private func selectAllChanged(_ sender: NSButton) {
        // reloadData 会清空行选中，保留正在浏览的条目（detail 面板不跳变）。
        let browsed = selectedEntryIndex
        if sender.state == .on {
            for entry in entries {
                if let id = entry.id { selectedEntryIds.insert(id) }
            }
        } else {
            selectedEntryIds.removeAll()
        }
        entryTable.reloadData()
        if browsed >= 0 {
            entryTable.selectRowIndexes(IndexSet(integer: browsed), byExtendingSelection: false)
        }
        reloadSelectionUI()
    }

    @objc private func deleteSelectedClicked(_ sender: NSButton) {
        guard !selectedEntryIds.isEmpty, let model, !model.busy else { return }
        let selected = entries.filter { selectedEntryIds.contains($0.id ?? "") }
        guard confirm(
            question: "删除选中的 \(selected.count) 条日志记录？",
            detail: "仅从日志文件中移除这些记录，不影响已执行的操作。",
            destructive: false
        ) else { return }
        Task { @MainActor in
            do {
                self.setStatus(try await model.deleteLogEntries(selected))
            } catch {
                self.setStatus(error.localizedDescription)
            }
            self.selectedEntryIds.removeAll()
            self.refreshAsync()
        }
    }

    @objc private func filterChanged(_ sender: NSPopUpButton) {
        actionFilter = Self.actionLabels[sender.indexOfSelectedItem].key
        refreshAsync()
    }

    private func deleteEntryFlow(_ entry: LogResult.Entry) {
        guard let model, !model.busy else { return }
        guard confirm(
            question: "删除这条日志记录？（\(entry.action) · \(timeFormat.string(from: date(of: entry)))）",
            detail: "仅从日志文件中移除该条记录，不影响已执行的操作。",
            destructive: false
        ) else { return }
        Task { @MainActor in
            do {
                self.setStatus(try await model.deleteLogEntry(entry))
            } catch {
                self.setStatus(error.localizedDescription)
            }
            self.refreshAsync()
        }
    }

    @objc private func clearLogClicked(_ sender: NSButton) {
        guard let model, !model.busy else { return }
        guard confirm(
            question: "清空全部运行日志？",
            detail: "删除所有月度日志文件，不可恢复；此操作本身也不会留下日志。",
            destructive: true
        ) else { return }
        Task { @MainActor in
            do {
                self.setStatus(try await model.clearLog())
            } catch {
                self.setStatus(error.localizedDescription)
            }
            self.refreshAsync()
        }
    }

    // MARK: - Entry context menu (delete single record)

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        guard entryTable.clickedRow >= 0, entryTable.clickedRow < entries.count else { return }
        let item = NSMenuItem(title: "删除此条目", action: #selector(deleteEntryMenuClicked(_:)), keyEquivalent: "")
        item.target = self
        item.representedObject = entryTable.clickedRow
        menu.addItem(item)
    }

    @objc private func deleteEntryMenuClicked(_ sender: NSMenuItem) {
        guard let row = sender.representedObject as? Int, row >= 0, row < entries.count else { return }
        selectedEntryIndex = row
        entryTable.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        deleteEntryFlow(entries[row])
    }

    @objc private func openFolder(_ sender: NSButton) {
        // 同隔离区窗口：目录以引擎返回的为准，没拿到之前不猜默认位置。
        guard let path = dir ?? model?.logDirResolved else { return }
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
        if tableView === entryTable { return entries.count }
        return selectedEntry?.items?.count ?? 0
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        if tableView === entryTable {
            guard row < entries.count else { return nil }
            let entry = entries[row]
            return checkableTwoLineCell(
                id: entry.id ?? String(row),
                checked: selectedEntryIds.contains(entry.id ?? ""),
                title: entryTitle(entry),
                detail: fullTimeFormat.string(from: date(of: entry)),
                secondary: false
            )
        }
        guard let entry = selectedEntry, let items = entry.items,
              row < items.count, let column = tableColumn else { return nil }
        let item = items[row]
        if column.identifier.rawValue == "size" {
            return labeledCell(text: formatBytes(item.sizeBytes ?? 0), secondary: true, rightAligned: true)
        }
        // 字段都是可选的（早期版本的日志条目可能缺字段）：缺谁就用路径名顶上。
        let path = item.path ?? ""
        let name = item.title
            ?? ((path as NSString).lastPathComponent.isEmpty ? "（无标题）" : (path as NSString).lastPathComponent)
        return twoLineCell(title: "\(item.source ?? "unknown") · \(name)", detail: path, secondary: false)
    }

    private func checkableTwoLineCell(id: String, checked: Bool, title: String, detail: String, secondary: Bool) -> NSView {
        let cell = NSTableCellView()
        cell.wantsLayer = true
        let box = NSButton(checkboxWithTitle: "", target: self, action: #selector(entryCheckChanged(_:)))
        box.controlSize = .small
        box.identifier = NSUserInterfaceItemIdentifier(id)
        box.state = checked ? .on : .off
        box.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(box)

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
            box.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 4),
            box.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
            titleLabel.leadingAnchor.constraint(equalTo: box.trailingAnchor, constant: 2),
            titleLabel.topAnchor.constraint(equalTo: cell.topAnchor, constant: 4),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -6),
            detailLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 2),
            detailLabel.leadingAnchor.constraint(equalTo: titleLabel.leadingAnchor),
            detailLabel.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -6),
            detailLabel.bottomAnchor.constraint(lessThanOrEqualTo: cell.bottomAnchor, constant: -3),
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
        guard let table = notification.object as? NSTableView, table === entryTable else { return }
        selectedEntryIndex = table.selectedRow
        browsedEntryId = selectedEntry?.id
        updateDetail()
        reloadButtons()
    }
}
