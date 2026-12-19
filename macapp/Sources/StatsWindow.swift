import AppKit

// 统计窗口：聚合活动日志（清理/恢复/清空），展示总量、按 Agent 分布与按月趋势。
// 数据全部来自引擎 stats 命令（journal 聚合），窗口本身无状态。

final class StatsWindowController: NSWindowController, NSTableViewDelegate, NSTableViewDataSource {
    weak var model: ScanViewModel?

    private var stats: StatsResult?
    private var sourceRows: [StatsResult.SourceStat] = []
    private var monthRows: [StatsResult.MonthStat] = []
    /// 取数请求因界面忙碌被跳过：等忙碌结束（扫描/清理收尾）自动补取一次。
    /// 只记一个布尔值，不排多次调用——连续刷新只该补一次。
    private var refreshPending = false
    private var busyObserver: NSObjectProtocol?

    private var summaryLabel: NSTextField!
    private var sourceTable: NSTableView!
    private var monthTable: NSTableView!
    // 布局约束挂在这两个滚动区上。挂在表格（滚动区的文档视图）上的话，位置会
    // 随行数和滚动状态漂移：来源一多（≥ 10 行）整个下半区被挤出窗口、关闭按钮
    // 压在月份表上；来源少时"按月"标题被顶进来源表格区域里看不见。
    private var sourceScroll: NSScrollView!
    private var monthScroll: NSScrollView!

    private let timeFormat: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM"
        return formatter
    }()

    convenience init(model: ScanViewModel) {
        self.init(window: nil)
        self.model = model
        let win = NSWindow(
            contentRect: NSRect(origin: .zero, size: clampedWindowSize(width: 560, height: 520)),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        win.title = "清理统计"
        // 自上而下排满需要 442pt（摘要 → 来源表 170 → 月份表 140 → 关闭）。
        win.contentMinSize = NSSize(width: 520, height: 460)
        win.center()
        self.window = win
        setupUI()
        // 从别的窗口切回来时重新取数：统计只在打开窗口那一刻取过一次，
        // 期间做的清理/恢复不会反映进来。
        NotificationCenter.default.addObserver(
            self, selector: #selector(windowBecameKey(_:)),
            name: NSWindow.didBecomeKeyNotification, object: win)
    }

    @objc private func windowBecameKey(_ notification: Notification) {
        refreshAsync()
    }

    private func setupUI() {
        guard let window else { return }
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 560, height: 520))
        window.contentView = content

        let summary = NSTextField(labelWithString: "加载中…")
        summary.font = NSFont.systemFont(ofSize: 11)
        summary.textColor = NSColor.secondaryLabelColor
        summary.lineBreakMode = .byTruncatingTail
        // 长内容在标签里截断，而不是把窗口撑宽。
        summary.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        summary.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(summary)
        summaryLabel = summary

        /// `flexible`：表格区域吃掉窗口剩余高度（至少 height），窗口拉大时多出来
        /// 的空间都给它。
        func makeTable(_ columns: [(String, CGFloat)], height: CGFloat, top: NSView, flexible: Bool = false)
            -> (table: NSTableView, scroll: NSScrollView) {
            let table = NSTableView()
            for (title, width) in columns {
                let col = NSTableColumn(identifier: NSUserInterfaceItemIdentifier(title))
                col.title = title
                col.width = width
                table.addTableColumn(col)
            }
            table.delegate = self
            table.dataSource = self
            table.rowHeight = 24
            table.usesAlternatingRowBackgroundColors = true
            let scroll = NSScrollView()
            scroll.documentView = table
            scroll.hasVerticalScroller = true
            scroll.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(scroll)
            let heightConstraint = flexible
                ? scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: height)
                : scroll.heightAnchor.constraint(equalToConstant: height)
            NSLayoutConstraint.activate([
                scroll.topAnchor.constraint(equalTo: top.bottomAnchor, constant: 4),
                scroll.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
                scroll.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
                heightConstraint,
            ])
            return (table, scroll)
        }

        let sourceHeader = NSTextField(labelWithString: "按 Agent（清理条目 / 占用）")
        sourceHeader.font = NSFont.boldSystemFont(ofSize: 11)
        sourceHeader.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(sourceHeader)

        let monthHeader = NSTextField(labelWithString: "按月（次数 / 释放）")
        monthHeader.font = NSFont.boldSystemFont(ofSize: 11)
        monthHeader.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(monthHeader)

        (sourceTable, sourceScroll) = makeTable([("Agent", 160), ("条目", 80), ("占用", 120)], height: 170, top: sourceHeader)
        (monthTable, monthScroll) = makeTable([("月份", 160), ("次数", 80), ("释放", 120)], height: 140, top: monthHeader, flexible: true)

        let close = NSButton(title: "关闭", target: self, action: #selector(closeWindow(_:)))
        close.bezelStyle = .rounded
        close.keyEquivalent = "\r"
        close.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(close)

        NSLayoutConstraint.activate([
            summary.topAnchor.constraint(equalTo: content.topAnchor, constant: 12),
            summary.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            summary.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),

            sourceHeader.topAnchor.constraint(equalTo: summary.bottomAnchor, constant: 10),
            sourceHeader.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),

            monthHeader.topAnchor.constraint(equalTo: sourceScroll.bottomAnchor, constant: 12),
            monthHeader.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),

            close.topAnchor.constraint(equalTo: monthScroll.bottomAnchor, constant: 12),
            close.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            close.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -12),
        ])
    }

    func refreshAsync() {
        Task { @MainActor in
            guard let model else { return }
            // 忙碌时保持现有数据（避免首开即报"正在处理其他操作"）。但请求不能
            // 就这么丢掉：扫描进行中打开的统计窗口此前会永远停在"加载中…"，
            // 只有把窗口切走再切回来才补得上。记下来，忙碌结束后自动补取。
            if model.busy {
                refreshPending = true
                observeBusyEnd(model)
                return
            }
            refreshPending = false
            do {
                self.stats = try await model.fetchStats()
                self.sourceRows = self.stats?.bySource ?? []
                self.monthRows = self.stats?.byMonth ?? []
                self.reloadAll()
            } catch {
                self.summaryLabel.stringValue = "统计加载失败：\(error.localizedDescription)"
            }
        }
    }

    /// 等 busy 变回 false 后补一次取数。ViewModel 没有 busy 的观察通知，用轻量轮询：
    /// 只在"确实有一次被跳过的请求"期间运行，取到数据就停。
    private func observeBusyEnd(_ model: ScanViewModel) {
        guard busyObserver == nil else { return }
        busyObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didBecomeKeyNotification, object: window, queue: .main) { [weak self] _ in
                // 窗口重新获得焦点时无论如何都补一次（与原行为一致）。
                self?.refreshAsync()
            }
        Task { @MainActor in
            // 有上限：引擎若卡在一次长操作上（破坏性命令没有超时），轮询不能
            // 无限期把控制器连同窗口一起留住。10 分钟后放弃，等下次打开窗口。
            var attempts = 0
            while self.refreshPending && attempts < 2400 {
                if !model.busy {
                    self.refreshAsync()
                    break
                }
                attempts += 1
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
            if let observer = self.busyObserver {
                NotificationCenter.default.removeObserver(observer)
                self.busyObserver = nil
            }
        }
    }

    deinit {
        if let observer = busyObserver { NotificationCenter.default.removeObserver(observer) }
    }

    private func reloadAll() {
        guard let st = stats else { return }
        let t = st.totals
        summaryLabel.stringValue = "清理 \(t.cleanRuns) 次 · 文件会话 \(t.quarantined) 项（\(formatBytes(t.quarantinedBytes))）"
            + " · 库内 \(t.dbDeleted) 项 · 恢复 \(t.restored + t.restoredDb) 项"
            + " · 清空批次 \(t.purgedBatches) 个 · 日志 \(st.journalEntries) 条"
        sourceTable.reloadData()
        monthTable.reloadData()
    }

    // MARK: - NSTableView

    func numberOfRows(in tableView: NSTableView) -> Int {
        if tableView === sourceTable { return sourceRows.count }
        return monthRows.count
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let cell = NSTableCellView()
        cell.wantsLayer = true
        let label = NSTextField(labelWithString: "")
        label.font = NSFont.systemFont(ofSize: 11)
        label.lineBreakMode = .byTruncatingTail
        label.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 6),
            label.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
        ])
        if tableView === sourceTable, row < sourceRows.count {
            let r = sourceRows[row]
            switch tableColumn?.identifier.rawValue {
            case "Agent": label.stringValue = r.source
            case "条目": label.stringValue = String(r.items)
            default: label.stringValue = formatBytes(r.bytes)
            }
        } else if tableView === monthTable, row < monthRows.count {
            let r = monthRows[row]
            switch tableColumn?.identifier.rawValue {
            case "月份": label.stringValue = r.month
            case "次数": label.stringValue = String(r.runs)
            default: label.stringValue = formatBytes(r.bytes)
            }
        }
        return cell
    }

    @objc private func closeWindow(_ sender: NSButton) {
        close()
    }
}
