import AppKit

// Native AppKit window: agent filter (tabs or rail), session tree, toolbar,
// log console. No SwiftUI (CommandLineTools lacks the SwiftUI macro plugin).

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()
        let controller = MainViewController()
        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: clampedWindowSize(width: 1180, height: 760)),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false
        )
        window.title = "Agent Session Cleaner"
        window.contentViewController = controller
        // 主窗口按 1180×760 设计：再窄一点，会话行里的时间 / 体积列就没有
        // 空间了（行内约束要求 ≥ 标题 + 时间 + 体积的固定宽度）。
        window.contentMinSize = NSSize(width: 720, height: 480)
        window.center()
        window.makeKeyAndOrderFront(nil)
        self.window = window
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    /// Native menu bar: App menu (⌘Q quit), Edit menu (⌘C/⌘V in search
    /// fields and log view), Window menu. Without it, Cmd+Q does nothing
    /// because a hand-bootstrapped NSApplication has no main menu.
    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // ── App menu（Agent Session Cleaner）────────────────────────────
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenuItem.submenu = appMenu
        appMenu.addItem(NSMenuItem(title: "关于 Agent Session Cleaner",
                                   action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
                                   keyEquivalent: ""))
        appMenu.addItem(.separator())
        appMenu.addItem(NSMenuItem(title: "隐藏 Agent Session Cleaner",
                                   action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"))
        let hideOthers = NSMenuItem(title: "隐藏其他",
                                    action: #selector(NSApplication.hideOtherApplications(_:)),
                                    keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(hideOthers)
        appMenu.addItem(NSMenuItem(title: "全部显示",
                                   action: #selector(NSApplication.unhideAllApplications(_:)),
                                   keyEquivalent: ""))
        appMenu.addItem(.separator())
        appMenu.addItem(NSMenuItem(title: "退出 Agent Session Cleaner",
                                   action: #selector(NSApplication.terminate(_:)),
                                   keyEquivalent: "q"))

        // ── Window menu ─────────────────────────────────────────────────
        let windowMenuItem = NSMenuItem()
        mainMenu.addItem(windowMenuItem)
        let windowMenu = NSMenu(title: "窗口")
        windowMenuItem.submenu = windowMenu
        windowMenu.addItem(NSMenuItem(title: "最小化",
                                      action: #selector(NSWindow.performMiniaturize(_:)),
                                      keyEquivalent: "m"))
        windowMenu.addItem(NSMenuItem(title: "缩放",
                                      action: #selector(NSWindow.performZoom(_:)),
                                      keyEquivalent: ""))
        windowMenu.addItem(.separator())
        windowMenu.addItem(NSMenuItem(title: "前置全部窗口",
                                      action: #selector(NSApplication.arrangeInFront(_:)),
                                      keyEquivalent: ""))
        NSApp.windowsMenu = windowMenu

        // ── Edit menu（搜索框 / 日志框的复制粘贴）──────────────────────
        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "编辑")
        editMenuItem.submenu = editMenu
        editMenu.addItem(NSMenuItem(title: "剪切",
                                    action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "拷贝",
                                    action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "粘贴",
                                    action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "全选",
                                    action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))

        NSApp.mainMenu = mainMenu
    }
}

final class MainViewController: NSViewController {
    private(set) var model = ScanViewModel()

    private var tabStack: NSStackView?
    private var railTable: NSTableView?
    private var treeView: NSTableView?
    private var statusField: NSTextField!
    private var logView: NSTextView!

    // Constraint sets toggled between 'tabs' and 'rail' modes.
    private var tabsModeConstraints: [NSLayoutConstraint] = []
    private var railModeConstraints: [NSLayoutConstraint] = []
    private var currentLayoutMode = "tabs"

    private enum RowKind { case agent, project, session }
    private struct DisplayRow {
        let kind: RowKind
        let agent: Inventory.Source
        let project: Inventory.Project?
        let item: Inventory.Item?
    }
    private var rows: [DisplayRow] = []

    /// 每个 Agent 的标题行出现次数（agentId → 行数）。正常情况恒为 0 或 1；
    /// 供界面冒烟断言"选中的 Agent 只有一行标题"——这个回归真的发生过（标题行
    /// 写在项目循环里，有几个项目就插几行）。
    var agentHeaderRowCounts: [String: Int] {
        var counts: [String: Int] = [:]
        for row in rows where row.kind == .agent {
            counts[row.agent.id, default: 0] += 1
        }
        return counts
    }

    /// 当前表格的行数（界面冒烟用来定位某一行）。
    var displayRowCount: Int { rows.count }

    override func loadView() {
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 1180, height: 760))
        root.wantsLayer = true

        // ── Toolbar buttons ──────────────────────────────────────────────
        let toolbar = NSStackView(views: [])
        toolbar.orientation = .horizontal
        toolbar.spacing = 8
        toolbar.translatesAutoresizingMaskIntoConstraints = false
        let scanButton = makeButton("扫描", symbol: "arrow.clockwise") { [weak self] in self?.model.rescan() }
        let cleanButton = makeButton("清理选中", symbol: "trash") { [weak self] in self?.model.cleanSelected() }
        let quarantineButton = makeButton("隔离区", symbol: "archivebox") { [weak self] in self?.showQuarantine() }
        let doctorButton = makeButton("健康检查", symbol: "stethoscope") { [weak self] in self?.model.doctor() }
        let logButton = makeButton("查看日志", symbol: "doc.text.magnifyingglass") { [weak self] in self?.showLogWindow() }
        let statsButton = makeButton("统计", symbol: "chart.bar") { [weak self] in self?.showStats() }
        let cancelButton = makeButton("取消", symbol: "xmark.circle") { [weak self] in self?.model.cancelRunning() }
        let settingsButton = makeButton("设置", symbol: "gearshape") { [weak self] in self?.showSettings() }
        // 按使用频率排列：清理选中 → 隔离区 → 扫描 → 查看日志 → 统计 → 健康检查 → 取消 → 设置
        for button in [cleanButton, quarantineButton, scanButton, logButton, statsButton, doctorButton, cancelButton, settingsButton] {
            toolbar.addArrangedSubview(button)
        }

        // ── Filter checkboxes ────────────────────────────────────────────
        let filterStack = NSStackView(views: [])
        filterStack.orientation = .horizontal
        filterStack.spacing = 10
        filterStack.translatesAutoresizingMaskIntoConstraints = false
        filterStack.addArrangedSubview(makeLabel("筛选："))
        filterStack.addArrangedSubview(makeFilter("忽略时间/大小", \.filters.all))
        filterStack.addArrangedSubview(makeFilter("包含子代理", \.filters.subagents))
        filterStack.addArrangedSubview(makeFilter("包含日志/缓存", \.filters.aux))
        filterStack.addArrangedSubview(makeFilter("包含共享索引来源", \.filters.indexed))
        filterStack.addArrangedSubview(makeFilter("包含活跃会话", \.filters.active))

        // ── Agent switcher: top tabs (default) or left rail ─────────────
        let tabScroll = NSScrollView()
        let tabStackInner = NSStackView(views: [])
        tabStackInner.orientation = .horizontal
        tabStackInner.spacing = 6
        tabStackInner.edgeInsets = NSEdgeInsets(top: 0, left: 10, bottom: 0, right: 10)
        tabStackInner.translatesAutoresizingMaskIntoConstraints = false
        tabScroll.documentView = tabStackInner
        tabScroll.hasVerticalScroller = false
        tabScroll.hasHorizontalScroller = true
        tabScroll.autohidesScrollers = true
        tabScroll.drawsBackground = true
        tabScroll.backgroundColor = NSColor.windowBackgroundColor
        // Fixed strip: documentView is pinned to the clip view's height so the
        // tabs can never scroll vertically or bleed outside the 40pt bar.
        tabScroll.verticalScrollElasticity = .none
        tabScroll.horizontalScrollElasticity = .allowed
        NSLayoutConstraint.activate([
            tabStackInner.topAnchor.constraint(equalTo: tabScroll.contentView.topAnchor),
            tabStackInner.bottomAnchor.constraint(equalTo: tabScroll.contentView.bottomAnchor),
            tabStackInner.leadingAnchor.constraint(equalTo: tabScroll.contentView.leadingAnchor, constant: 10),
        ])
        tabScroll.translatesAutoresizingMaskIntoConstraints = false
        self.tabStack = tabStackInner

        let railScroll = NSScrollView()
        let rail = NSTableView()
        rail.headerView = nil
        rail.addTableColumn(NSTableColumn(identifier: NSUserInterfaceItemIdentifier("rail")))
        rail.delegate = self
        rail.dataSource = self
        rail.rowHeight = 30
        rail.style = .sourceList
        railScroll.documentView = rail
        railScroll.hasVerticalScroller = true
        railScroll.translatesAutoresizingMaskIntoConstraints = false
        self.railTable = rail

        // ── Search field ────────────────────────────────────────────────
        let search = NSSearchField()
        search.placeholderString = "搜索 Agent / 项目 / 会话名 / 路径…"
        search.translatesAutoresizingMaskIntoConstraints = false
        search.target = self
        search.action = #selector(searchChanged(_:))
        search.sendsSearchStringImmediately = true

        // ── Session tree ────────────────────────────────────────────────
        let treeScroll = NSScrollView()
        let tree = NSTableView()
        tree.headerView = nil
        tree.addTableColumn(NSTableColumn(identifier: NSUserInterfaceItemIdentifier("main")))
        tree.delegate = self
        tree.dataSource = self
        tree.rowHeight = 44
        tree.usesAlternatingRowBackgroundColors = true
        tree.allowsColumnResizing = false
        tree.focusRingType = .none
        tree.style = .plain
        treeScroll.documentView = tree
        treeScroll.hasVerticalScroller = true
        treeScroll.translatesAutoresizingMaskIntoConstraints = false
        self.treeView = tree

        // Right-click: reveal session file / project folder in Finder.
        let contextMenu = NSMenu()
        contextMenu.delegate = self
        tree.menu = contextMenu

        // ── Log console + status ────────────────────────────────────────
        let logScroll = NSScrollView()
        let logView = NSTextView(frame: .zero)
        logView.isEditable = false
        logView.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        logView.autoresizingMask = [.width]
        logView.isVerticallyResizable = true
        logView.textContainer?.widthTracksTextView = true
        logScroll.documentView = logView
        logScroll.hasVerticalScroller = true
        logScroll.translatesAutoresizingMaskIntoConstraints = false
        self.logView = logView

        let statusField = NSTextField(labelWithString: "就绪")
        statusField.font = NSFont.systemFont(ofSize: 11)
        statusField.textColor = NSColor.secondaryLabelColor
        statusField.translatesAutoresizingMaskIntoConstraints = false
        self.statusField = statusField

        // ── Subview order ───────────────────────────────────────────────
        root.addSubview(toolbar)
        root.addSubview(filterStack)
        root.addSubview(tabScroll)
        root.addSubview(railScroll)
        root.addSubview(search)
        root.addSubview(treeScroll)
        root.addSubview(logScroll)
        root.addSubview(statusField)

        // ── Shared constraints (both modes) ─────────────────────────────
        NSLayoutConstraint.activate([
            toolbar.topAnchor.constraint(equalTo: root.topAnchor, constant: 10),
            toolbar.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            filterStack.topAnchor.constraint(equalTo: toolbar.bottomAnchor, constant: 6),
            filterStack.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),

            logScroll.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            logScroll.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            logScroll.heightAnchor.constraint(equalToConstant: 130),
            logScroll.bottomAnchor.constraint(equalTo: statusField.topAnchor, constant: -6),
            statusField.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            statusField.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -8),
        ])

        // ── Tabs mode: strip below filters, search below strip ──────────
        tabsModeConstraints = [
            tabScroll.topAnchor.constraint(equalTo: filterStack.bottomAnchor, constant: 4),
            tabScroll.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            tabScroll.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            tabScroll.heightAnchor.constraint(equalToConstant: 40),

            search.topAnchor.constraint(equalTo: tabScroll.bottomAnchor, constant: 6),
            search.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            search.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),

            treeScroll.topAnchor.constraint(equalTo: search.bottomAnchor, constant: 4),
            treeScroll.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            treeScroll.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            treeScroll.bottomAnchor.constraint(equalTo: logScroll.topAnchor, constant: -6),
        ]

        // ── Rail mode: left sidebar, search+tree to the right ───────────
        railModeConstraints = [
            railScroll.topAnchor.constraint(equalTo: filterStack.bottomAnchor, constant: 6),
            railScroll.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            railScroll.widthAnchor.constraint(equalToConstant: 220),
            railScroll.bottomAnchor.constraint(equalTo: logScroll.topAnchor, constant: -6),

            search.topAnchor.constraint(equalTo: filterStack.bottomAnchor, constant: 6),
            search.leadingAnchor.constraint(equalTo: railScroll.trailingAnchor, constant: 12),
            search.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),

            treeScroll.topAnchor.constraint(equalTo: search.bottomAnchor, constant: 4),
            treeScroll.leadingAnchor.constraint(equalTo: railScroll.trailingAnchor, constant: 12),
            treeScroll.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            treeScroll.bottomAnchor.constraint(equalTo: logScroll.topAnchor, constant: -6),
        ]

        view = root
        model.onUpdate = { [weak self] in self?.refresh() }
        applyAgentView("tabs")
        // 启动只发一个引擎调用：loadPrefs 并入 rescan 完成后的回填。
        model.rescanThenLoadPrefs()
    }

    // MARK: - Control builders

    private var buttonActionMap: [String: () -> Void] = [:]

    private func makeButton(_ title: String, symbol: String, action: @escaping () -> Void) -> NSButton {
        let button = NSButton(title: title, target: nil, action: nil)
        button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
        button.imagePosition = .imageLeading
        button.bezelStyle = .rounded
        button.controlSize = .regular
        button.target = self
        button.action = #selector(buttonAction(_:))
        button.identifier = NSUserInterfaceItemIdentifier(title)
        buttonActionMap[title] = action
        toolbarButtons.append(button)
        return button
    }

    @objc private func buttonAction(_ sender: NSButton) {
        guard let id = sender.identifier?.rawValue, let action = buttonActionMap[id] else { return }
        action()
    }

    private func makeLabel(_ text: String) -> NSTextField {
        let label = NSTextField(labelWithString: text)
        label.font = NSFont.systemFont(ofSize: 11)
        label.textColor = NSColor.secondaryLabelColor
        return label
    }

    private var filterObservers: [NSButton: (Bool) -> Void] = [:]

    private func makeFilter(_ title: String, _ keyPath: WritableKeyPath<ScanViewModel, Bool>) -> NSButton {
        let box = NSButton(checkboxWithTitle: title, target: self, action: #selector(filterChanged(_:)))
        box.state = model[keyPath: keyPath] ? .on : .off
        filterObservers[box] = { [weak self] on in
            self?.model[keyPath: keyPath] = on
            self?.model.rescan()
        }
        return box
    }

    @objc private func filterChanged(_ sender: NSButton) {
        filterObservers[sender]?(sender.state == .on)
    }

    @objc private func searchChanged(_ sender: NSSearchField) {
        model.searchText = sender.stringValue
        refresh()
    }

    // MARK: - Agent view modes

    func applyAgentView(_ view: String) {
        let isRail = view == "rail"
        currentLayoutMode = view
        for constraint in tabsModeConstraints { constraint.isActive = false }
        for constraint in railModeConstraints { constraint.isActive = false }
        if isRail {
            for constraint in railModeConstraints { constraint.isActive = true }
        } else {
            for constraint in tabsModeConstraints { constraint.isActive = true }
        }
        if let tabScroll = tabStack?.superview as? NSScrollView {
            tabScroll.isHidden = isRail
        }
        if let railScroll = railTable?.enclosingScrollView {
            railScroll.isHidden = !isRail
        }
        rebuildAgentTabs()
        railTable?.reloadData()
        refresh()
    }

    private func rebuildAgentTabs() {
        guard let stack = tabStack else { return }
        stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        stack.addArrangedSubview(makeAgentTab(id: nil, label: "全部", count: model.selectableItems.count))
        for agent in model.agents {
            stack.addArrangedSubview(makeAgentTab(id: agent.id, label: agent.label, count: agent.count))
        }
    }

    private func makeAgentTab(id: String?, label: String, count: Int) -> NSButton {
        let isActive = (model.selectedAgentId ?? nil) == id
        let button = NSButton(title: "\(label) (\(count))", target: self, action: #selector(agentTabClicked(_:)))
        button.bezelStyle = .rounded
        button.setButtonType(.momentaryPushIn)
        button.image = agentIcon(id ?? "all", fallbackSymbol: "square.grid.2x2", size: 14)
        button.imagePosition = .imageLeading
        button.identifier = NSUserInterfaceItemIdentifier(id ?? "__all__")
        // Without wantsLayer the button has no backing layer and the
        // selection highlight below would silently no-op.
        button.wantsLayer = true
        button.layer?.backgroundColor = isActive
            ? NSColor.controlAccentColor.withAlphaComponent(0.2).cgColor : nil
        button.layer?.cornerRadius = 6
        button.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        button.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        return button
    }

    @objc private func agentTabClicked(_ sender: NSButton) {
        let id = sender.identifier?.rawValue
        model.selectedAgentId = (id == "__all__" || id == nil) ? nil : id
        rebuildAgentTabs()
        railTable?.reloadData()
        refresh()
    }

    // MARK: - Refresh

    func refresh() {
        // Settings may have changed the agent display mode — apply before redraw.
        if model.agentView != currentLayoutMode {
            applyAgentView(model.agentView)
            return
        }
        statusField.stringValue = model.statusText
        logView.string = model.logLines.joined(separator: "\n")
        // 只在日志有新增时滚到底：搜索、勾选之类的刷新不该把正在往上翻看
        // 警告信息的用户拽回底部。
        if model.logLines.count != lastLogLineCount {
            lastLogLineCount = model.logLines.count
            logScrollToEnd()
        }
        rebuildAgentTabs()
        railTable?.reloadData()
        rebuildRows()
        treeView?.reloadData()
        updateToolbarState()
    }

    private var lastLogLineCount = 0

    private var toolbarButtons: [NSButton] = []

    private func updateToolbarState() {
        // 只遍历工具栏按钮集合：此前递归整棵视图树会深入表格行视图，把
        // viewFor 里特意禁用的复选框（受保护/只报告/被过滤行）重新启用。
        for button in toolbarButtons {
            // 取消按钮语义相反：仅忙碌时可点；其余按钮忙碌时禁用。
            button.isEnabled = (button.identifier?.rawValue == "取消") ? model.busy : !model.busy
        }
    }

    private func logScrollToEnd() {
        guard let scroll = logView.enclosingScrollView else { return }
        logView.scrollRangeToVisible(NSRange(location: (logView.string as NSString).length, length: 0))
        scroll.reflectScrolledClipView(scroll.contentView)
    }

    /// 每个项目行"当前显示"的会话（受搜索过滤影响），键 = agentId|projectKey。
    /// 项目行复选框的状态与作用范围都以它为准，而不是项目的全部会话。
    private var visibleItemsByProject: [String: [Inventory.Item]] = [:]

    private func rebuildRows() {
        var out: [DisplayRow] = []
        var visible: [String: [Inventory.Item]] = [:]
        let text = model.searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        // 「全部」视图：不插 Agent 汇总行，直接平铺项目/会话。
        // 只有在标签/侧栏选中了某个具体 Agent 时，才显示该 Agent 的标题行。
        let showAgentHeaders = model.selectedAgentId != nil
        for agent in model.visibleAgents {
            // 先把这个 Agent 下"有内容"的项目收集起来，再决定标题行插不插、插一次。
            // 此前标题行写在项目循环里面：有几个项目就插几行同名 Agent 标题。
            var projectRows: [(project: Inventory.Project, items: [Inventory.Item])] = []
            for project in agent.projects {
                let items = project.artifacts.filter { item in
                    guard !text.isEmpty else { return true }
                    return [agent.label, project.label, project.cwd ?? "", item.title, item.primary]
                        .joined(separator: " ").lowercased().contains(text)
                }
                guard !items.isEmpty else { continue }
                visible[agent.id + "|" + project.key] = items
                projectRows.append((project, items))
            }
            if showAgentHeaders {
                // 搜索时一个项目都没命中也要显示标题行（与旧行为一致：让用户看到
                // 这个 Agent 还在、只是没有匹配项）。
                out.append(DisplayRow(kind: .agent, agent: agent, project: nil, item: nil))
            }
            for (project, items) in projectRows {
                out.append(DisplayRow(kind: .project, agent: agent, project: project, item: nil))
                for item in items {
                    out.append(DisplayRow(kind: .session, agent: agent, project: project, item: item))
                }
            }
        }
        rows = out
        visibleItemsByProject = visible
    }

    // MARK: - Settings dialog

    private var settingsWindowController: SettingsWindowController?

    func showSettings() {
        if settingsWindowController == nil {
            settingsWindowController = SettingsWindowController(model: model)
        }
        settingsWindowController?.showWindow(nil)
        settingsWindowController?.window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // MARK: - Quarantine window

    private var quarantineWindowController: QuarantineWindowController?

    func showQuarantine() {
        if quarantineWindowController == nil {
            quarantineWindowController = QuarantineWindowController(model: model)
        }
        quarantineWindowController?.showWindow(nil)
        quarantineWindowController?.window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        quarantineWindowController?.refreshAsync()
    }

    // MARK: - Stats window

    private var statsWindowController: StatsWindowController?

    func showStats() {
        if statsWindowController == nil {
            statsWindowController = StatsWindowController(model: model)
        }
        statsWindowController?.showWindow(nil)
        statsWindowController?.window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        statsWindowController?.refreshAsync()
    }

    // MARK: - Preview window

    private var previewWindowController: PreviewWindowController?

    func showPreview(for result: PreviewResult) {
        if previewWindowController == nil {
            previewWindowController = PreviewWindowController()
        }
        previewWindowController?.present(result)
        previewWindowController?.showWindow(nil)
        previewWindowController?.window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // MARK: - Log window

    private var logWindowController: LogWindowController?

    func showLogWindow() {
        if logWindowController == nil {
            logWindowController = LogWindowController(model: model)
        }
        logWindowController?.showWindow(nil)
        logWindowController?.window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        logWindowController?.refreshAsync()
    }

    // MARK: - Selection actions from table

    @objc private func sessionCheckboxChanged(_ sender: NSButton) {
        guard let id = sender.identifier?.rawValue else { return }
        model.toggle(id: id, on: sender.state == .on)
    }

    @objc private func projectCheckboxChanged(_ sender: NSButton) {
        guard let key = sender.identifier?.rawValue else { return }
        // 搜索过滤时项目行只作用于当前显示的会话：把被搜索隐藏的也选上，
        // 确认框里会多出一批用户没看到的待清理项。
        let shown = visibleItemsByProject[key] ?? []
        guard !shown.isEmpty else { return }
        model.toggleItems(shown, on: sender.state == .on)
    }
}

// MARK: - NSTableView data source/delegate (rail + session tree)

extension MainViewController: NSTableViewDataSource, NSTableViewDelegate, NSMenuDelegate {
    // MARK: - Right-click → Finder

    func menuNeedsUpdate(_ menu: NSMenu) {
        guard let table = treeView, table.clickedRow >= 0, table.clickedRow < rows.count else {
            menu.removeAllItems()
            return
        }
        buildMenu(menu, forRow: table.clickedRow)
    }

    /// 按某一行的内容生成右键菜单。拆出来是为了能在界面冒烟里直接驱动
    /// （NSTableView.clickedRow 是只读的，无界面下无法伪造右键位置）。
    func buildMenu(_ menu: NSMenu, forRow row: Int) {
        menu.removeAllItems()
        guard row >= 0, row < rows.count else { return }
        let display = rows[row]

        // Fallback chain so every project row has an openable folder:
        //   recorded cwd -> artifact directories -> artifact parents.
        // The recorded cwd is often a decoded slug or a stale path that no
        // longer exists; the artifacts always live somewhere on disk.
        func firstExisting(_ candidates: [String]) -> (path: String, isDir: Bool)? {
            for candidate in candidates where !candidate.isEmpty {
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: candidate, isDirectory: &isDir) {
                    return (candidate, isDir.boolValue)
                }
            }
            return nil
        }

        var target: String?
        var title: String
        var openFolder = false
        switch display.kind {
        case .session:
            guard let item = display.item else { return }
            // 列表可能比磁盘旧一帧（刚清理完、或用户在访达里删了文件）：
            // 目标不存在时不要给出一个点了没反应的菜单项。
            guard FileManager.default.fileExists(atPath: item.primary) else {
                let gone = NSMenuItem(title: "文件已不存在（可能已被清理或移动）", action: nil, keyEquivalent: "")
                gone.isEnabled = false
                menu.addItem(gone)
                return
            }
            target = item.primary
            title = "在访达中显示"
        case .project:
            guard let project = display.project else { return }
            var candidates: [String] = []
            if let cwd = project.cwd { candidates.append(cwd) }
            for item in project.artifacts {
                candidates.append(item.primary)
                candidates.append((item.primary as NSString).deletingLastPathComponent)
            }
            guard let found = firstExisting(candidates) else { return }
            target = found.path
            if found.isDir {
                title = "在访达中打开文件夹"
                openFolder = true
            } else {
                title = "在访达中显示所在文件夹"
            }
        case .agent:
            return
        }
        guard let target else { return }
        var isDir: ObjCBool = false
        FileManager.default.fileExists(atPath: target, isDirectory: &isDir)

        let item = NSMenuItem(title: title, action: #selector(revealInFinder(_:)), keyEquivalent: "")
        item.representedObject = ["path": target, "openFolder": openFolder || isDir.boolValue]
        menu.addItem(item)

        // 会话行专属：预览内容 + 保护清单
        if display.kind == .session, let sessionItem = display.item {
            menu.addItem(.separator())
            let previewItem = NSMenuItem(title: "预览会话内容", action: #selector(previewSession(_:)), keyEquivalent: "")
            previewItem.representedObject = sessionItem.id
            // 库内会话、整库条目没有可预览的会话记录：菜单置灰，而不是点了之后
            // 弹出一个只写着"该类型暂不支持预览"的窗口。
            previewItem.isEnabled = sessionItem.kind == "session" || sessionItem.kind == "subagent"
            menu.addItem(previewItem)
            let isProtected = sessionItem.flags?.contains("protected") ?? false
            let protectItem = NSMenuItem(
                title: isProtected ? "取消保护此会话" : "保护此会话（清理时永久跳过）",
                action: #selector(toggleProtectSession(_:)), keyEquivalent: "")
            // 动作与标题同源。此前这里按 model.protectedIds 重新推断开/关：它与
            // 标题依据的 flags 一旦不一致，点"保护此会话"实际执行的就是取消保护。
            protectItem.representedObject = ["id": sessionItem.id, "on": !isProtected]
            menu.addItem(protectItem)
        }
    }

    @objc private func previewSession(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, !model.busy else { return }
        Task { @MainActor in
            do {
                let result = try await model.fetchPreview(id)
                self.showPreview(for: result)
            } catch {
                // 与其他提示走同一个入口：无界面进程里不会卡在 runModal 上，
                // 也不会弹出一个没有按钮的裸 NSAlert。
                presentNotice(title: "预览失败", text: error.localizedDescription, style: .warning)
            }
        }
    }

    @objc private func toggleProtectSession(_ sender: NSMenuItem) {
        guard let info = sender.representedObject as? [String: Any],
              let id = info["id"] as? String, !model.busy else { return }
        let turnOn = info["on"] as? Bool ?? !model.protectedIds.contains(id)
        if turnOn {
            guard confirm(question: "保护此会话？", detail: "受保护的会话在扫描中永久不可选，清理时被硬拒绝。可随时在右键菜单取消保护。") else { return }
        }
        model.setProtected(id, on: turnOn)
    }

    @objc private func revealInFinder(_ sender: NSMenuItem) {
        guard let info = sender.representedObject as? [String: Any],
              let target = info["path"] as? String else { return }
        let url = URL(fileURLWithPath: target)
        if info["openFolder"] as? Bool == true {
            NSWorkspace.shared.open(url)
        } else {
            NSWorkspace.shared.activateFileViewerSelecting([url])
        }
    }

    func numberOfRows(in tableView: NSTableView) -> Int {
        if tableView === railTable { return model.agents.count + 1 } // + "全部"
        return rows.count
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        if tableView === railTable {
            let isActive = (model.selectedAgentId ?? nil) == nil && row == 0
            let cell = NSTableCellView()
            cell.wantsLayer = true
            let stack = NSStackView(views: [])
            stack.orientation = .horizontal
            stack.spacing = 6
            stack.translatesAutoresizingMaskIntoConstraints = false
            let image = NSImageView()
            let label: NSTextField
            if row == 0 {
                image.image = NSImage(systemSymbolName: "square.grid.2x2",
                                      accessibilityDescription: "全部")
                label = NSTextField(labelWithString: "全部 (\(model.selectableItems.count))")
            } else {
                let agent = model.agents[row - 1]
                image.image = agentIcon(agent.id, fallbackSymbol: agentSymbolName(agent.id), size: 16)
                label = NSTextField(labelWithString: "\(agent.label) (\(agent.count))")
            }
            label.lineBreakMode = NSLineBreakMode.byTruncatingTail
            stack.addArrangedSubview(image)
            stack.addArrangedSubview(label)
            cell.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 8),
                stack.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
            ])
            if isActive {
                cell.layer?.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.15).cgColor
            }
            return cell
        }

        guard row < rows.count else { return nil }
        let display = rows[row]
        let cell = NSView(frame: NSRect(x: 0, y: 0, width: 900, height: 44))
        cell.wantsLayer = true

        switch display.kind {
        case .agent:
            let agent = display.agent
            let stack = NSStackView(views: [])
            stack.orientation = .horizontal
            stack.spacing = 8
            stack.translatesAutoresizingMaskIntoConstraints = false
            let image = NSImageView()
            image.image = agentIcon(agent.id, fallbackSymbol: agentSymbolName(agent.id), size: 18)
            let title = NSTextField(labelWithString: agent.label)
            title.font = NSFont.boldSystemFont(ofSize: 13)
            let meta = NSTextField(labelWithString: "\(agent.count) 个 · \(formatBytes(agent.bytes))"
                + (agent.count == 0 ? " · 暂无会话数据" : ""))
            meta.font = NSFont.systemFont(ofSize: 11)
            meta.textColor = NSColor.secondaryLabelColor
            stack.addArrangedSubview(image)
            stack.addArrangedSubview(title)
            stack.addArrangedSubview(meta)
            cell.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 8),
                stack.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
            ])

        case .project:
            let agent = display.agent
            guard let project = display.project else { return cell }
            // 复选框对应"当前显示"的可选会话（搜索过滤下是项目的子集）。
            let shownItems = (visibleItemsByProject[agent.id + "|" + project.key] ?? []).filter { $0.selectable }
            let box = NSButton(checkboxWithTitle: "", target: self, action: #selector(projectCheckboxChanged(_:)))
            box.identifier = NSUserInterfaceItemIdentifier(agent.id + "|" + project.key)
            box.setAccessibilityLabel("选择项目：\(project.label)（\(agent.label)）")
            // 没有可选项的项目行：显示未勾选 + 禁用，绝不预勾选。
            box.allowsMixedState = false
            if shownItems.isEmpty {
                box.state = .off
                box.isEnabled = false
            } else {
                box.state = shownItems.allSatisfy { model.selectedIds.contains($0.id) } ? .on : .off
                box.isEnabled = !model.busy
            }
            box.frame = NSRect(x: 8, y: 9, width: 18, height: 18)
            cell.addSubview(box)

            // Project rows are parent items of their client category. Show
            // the client's official logo (e.g. ZCode on both log directories),
            // falling back to a folder only for truly unknown clients.
            let icon = NSImageView()
            icon.image = agentIcon(agent.id, fallbackSymbol: "folder", size: 16)
            icon.frame = NSRect(x: 30, y: 10, width: 16, height: 16)
            icon.contentTintColor = NSColor.secondaryLabelColor
            cell.addSubview(icon)

            let title = NSTextField(labelWithString: project.label)
            title.font = NSFont.systemFont(ofSize: 12, weight: .medium)
            title.lineBreakMode = NSLineBreakMode.byTruncatingTail
            title.translatesAutoresizingMaskIntoConstraints = false
            title.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
            cell.addSubview(title)

            let path = NSTextField(labelWithString: project.cwd ?? "仅按目录推断")
            path.font = NSFont.systemFont(ofSize: 10)
            path.textColor = NSColor.secondaryLabelColor
            path.lineBreakMode = NSLineBreakMode.byTruncatingHead
            path.translatesAutoresizingMaskIntoConstraints = false
            // 路径是可伸缩的那一列：窗口变窄时先截断路径，别把右侧计数挤出去。
            path.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            cell.addSubview(path)

            let meta = NSTextField(labelWithString: "\(project.artifacts.count) 个 · \(formatBytes(project.bytes))")
            meta.font = NSFont.systemFont(ofSize: 10)
            meta.textColor = NSColor.secondaryLabelColor
            meta.alignment = NSTextAlignment.right
            meta.translatesAutoresizingMaskIntoConstraints = false
            meta.setContentCompressionResistancePriority(.required, for: .horizontal)
            cell.addSubview(meta)

            // 行内布局改成相对约束：此前项目名 / 路径 / 计数都是固定 x 坐标
            // （52 / 390 / 820），窗口窄于 ~960pt 时右侧计数直接被裁掉。
            NSLayoutConstraint.activate([
                title.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 52),
                title.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
                title.widthAnchor.constraint(lessThanOrEqualTo: cell.widthAnchor, multiplier: 0.42),
                path.leadingAnchor.constraint(equalTo: title.trailingAnchor, constant: 10),
                path.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
                meta.leadingAnchor.constraint(equalTo: path.trailingAnchor, constant: 10),
                meta.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -8),
                meta.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
                meta.widthAnchor.constraint(greaterThanOrEqualToConstant: 90),
            ])

        case .session:
            guard let item = display.item else { return cell }
            let box = NSButton(checkboxWithTitle: "", target: self, action: #selector(sessionCheckboxChanged(_:)))
            box.identifier = NSUserInterfaceItemIdentifier(item.id)
            box.state = model.selectedIds.contains(item.id) ? .on : .off
            box.isEnabled = item.selectable && !model.busy
            box.setAccessibilityLabel("选择会话：\(item.title)（\(item.sourceLabel ?? item.source)）")
            box.setAccessibilityValue(model.selectedIds.contains(item.id))
            box.frame = NSRect(x: 28, y: 13, width: 18, height: 18)
            cell.addSubview(box)

            let title = NSTextField(labelWithString: item.title)
            title.font = NSFont.systemFont(ofSize: 12)
            title.lineBreakMode = NSLineBreakMode.byTruncatingTail
            title.translatesAutoresizingMaskIntoConstraints = false
            // 标题与路径是可压缩的：窗口变窄时先截断文字，别让约束冲突或把
            // 右侧的时间 / 体积挤出可视区。
            title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            cell.addSubview(title)

            let path = NSTextField(labelWithString: item.primary)
            path.font = NSFont.systemFont(ofSize: 10)
            path.textColor = NSColor.secondaryLabelColor
            path.lineBreakMode = NSLineBreakMode.byTruncatingHead
            path.translatesAutoresizingMaskIntoConstraints = false
            path.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            cell.addSubview(path)

            var tags: [String] = []
            if item.readOnly == true { tags.append("只报告") }
            if item.wholeFile == true { tags.append("整库清理") }
            if item.active == true { tags.append("使用中") }
            if item.indexed == true { tags.append("indexed") }
            if let generation = item.generation { tags.append(generation) }
            var tagLabel: NSTextField?
            if !tags.isEmpty {
                let tag = NSTextField(labelWithString: tags.joined(separator: " · "))
                tag.font = NSFont.systemFont(ofSize: 10)
                tag.textColor = NSColor.systemOrange
                tag.lineBreakMode = NSLineBreakMode.byTruncatingTail
                tag.translatesAutoresizingMaskIntoConstraints = false
                tag.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
                cell.addSubview(tag)
                tagLabel = tag
            }

            let age = NSTextField(labelWithString: formatAge(item.ageDays))
            age.font = NSFont.systemFont(ofSize: 11)
            age.textColor = NSColor.secondaryLabelColor
            age.alignment = NSTextAlignment.right
            age.translatesAutoresizingMaskIntoConstraints = false
            age.setContentCompressionResistancePriority(.required, for: .horizontal)
            cell.addSubview(age)

            let size = NSTextField(labelWithString: formatBytes(item.sizeBytes))
            size.font = NSFont.systemFont(ofSize: 11)
            size.textColor = NSColor.secondaryLabelColor
            size.alignment = NSTextAlignment.right
            size.translatesAutoresizingMaskIntoConstraints = false
            size.setContentCompressionResistancePriority(.required, for: .horizontal)
            cell.addSubview(size)

            // 固定坐标（标题 420 宽、时间在 700、体积在 780）在窗口窄于约
            // 900pt 时会把时间和体积裁出可视区。改成相对约束：时间 / 体积
            // 靠右固定宽度，标题与标签分剩余的横向空间，路径占满整行下沿。
            var constraints: [NSLayoutConstraint] = [
                title.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 50),
                title.topAnchor.constraint(equalTo: cell.topAnchor, constant: 3),
                size.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -8),
                size.centerYAnchor.constraint(equalTo: title.centerYAnchor),
                size.widthAnchor.constraint(greaterThanOrEqualToConstant: 64),
                age.trailingAnchor.constraint(equalTo: size.leadingAnchor, constant: -12),
                age.centerYAnchor.constraint(equalTo: title.centerYAnchor),
                age.widthAnchor.constraint(greaterThanOrEqualToConstant: 54),
                path.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 50),
                path.topAnchor.constraint(equalTo: cell.topAnchor, constant: 22),
                path.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -8),
            ]
            if let tagLabel {
                constraints += [
                    tagLabel.leadingAnchor.constraint(greaterThanOrEqualTo: title.trailingAnchor, constant: 10),
                    tagLabel.trailingAnchor.constraint(lessThanOrEqualTo: age.leadingAnchor, constant: -10),
                    tagLabel.centerYAnchor.constraint(equalTo: title.centerYAnchor),
                    tagLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 160),
                ]
            } else {
                constraints.append(title.trailingAnchor.constraint(lessThanOrEqualTo: age.leadingAnchor, constant: -12))
            }
            NSLayoutConstraint.activate(constraints)
        }
        return cell
    }

    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
        if tableView === railTable { return 30 }
        guard row < rows.count else { return 44 }
        return rows[row].kind == .session ? 44 : 32
    }

    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool {
        if tableView === railTable {
            if row == 0 {
                model.selectedAgentId = nil
            } else {
                let agents = model.agents
                guard row - 1 < agents.count else { return false }
                model.selectedAgentId = agents[row - 1].id
            }
            rebuildAgentTabs()
            refresh()
            return true
        }
        if row < rows.count, rows[row].kind == .agent {
            return false
        }
        return true
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        guard let table = notification.object as? NSTableView, table === treeView else { return }
        table.deselectRow(table.selectedRow)
    }
}
