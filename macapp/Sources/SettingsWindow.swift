import AppKit

// Settings window: user preferences + data directory management.
// A proper NSWindow (not an NSAlert accessory) because it has interactive
// controls for 4 directories, 2 toggles and 1 popup. Everything saves
// immediately on change — there is no save button.

final class SettingsWindowController: NSWindowController, NSTextFieldDelegate {
    weak var model: ScanViewModel?

    // Controls
    private var activityLogCheck: NSButton?
    private var backupCheck: NSButton?
    private var agentViewPopup: NSPopUpButton?
    private var backupKeepField: NSTextField?
    private var dirPathFields: [NSTextField] = []
    private let dirDefs: [(key: String, name: String, fallback: String, canChange: Bool)] = [
        ("quarantine", "隔离区",   "~/.agent-session-cleaner/quarantine",    true),
        ("db-backups", "备份",     "~/.agent-session-cleaner/db-backups",    true),
        ("logs",       "日志",     "~/.agent-session-cleaner/logs",          true),
        ("settings",   "设置文件", "~/.agent-session-cleaner/settings.json", false),
    ]

    convenience init(model: ScanViewModel) {
        self.init(window: nil)
        self.model = model
        let win = NSWindow(
            contentRect: NSRect(origin: .zero, size: clampedWindowSize(width: 520, height: 346)),
            styleMask: [.titled, .closable],
            backing: .buffered, defer: false
        )
        win.title = "设置"
        win.center()
        self.window = win
        setupUI()
        model.onPrefsChanged = { [weak self] in
            self?.refreshFields()
        }
        refreshFields()
    }

    private func setupUI() {
        guard let window else { return }
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 520, height: 346))
        window.contentView = content

        var y: CGFloat = 278

        // ── Toggles ─────────────────────────────────────────────────────
        let activityCheck = NSButton(checkboxWithTitle: "运行日志（每次删除/恢复写入 JSONL）",
                                     target: self, action: #selector(toggleActivityLog(_:)))
        activityCheck.frame = NSRect(x: 16, y: y, width: 480, height: 20)
        content.addSubview(activityCheck)
        activityLogCheck = activityCheck
        y -= 26

        let backupBox = NSButton(checkboxWithTitle: "删除前备份（关闭后库内删除不可恢复）",
                                 target: self, action: #selector(toggleBackup(_:)))
        backupBox.frame = NSRect(x: 16, y: y, width: 480, height: 20)
        content.addSubview(backupBox)
        backupCheck = backupBox
        y -= 30

        // ── Agent 展示方式 ──────────────────────────────────────────────
        let avLabel = NSTextField(labelWithString: "Agent 展示方式：")
        avLabel.frame = NSRect(x: 16, y: y - 4, width: 130, height: 18)
        content.addSubview(avLabel)

        let popup = NSPopUpButton(frame: NSRect(x: 150, y: y - 8, width: 200, height: 26))
        popup.addItems(withTitles: ["分段标签栏", "侧边图标栏"])
        popup.target = self
        popup.action = #selector(agentViewChanged(_:))
        content.addSubview(popup)
        agentViewPopup = popup
        y -= 38

        // ── 备份保留份数 ────────────────────────────────────────────────
        let keepLabel = NSTextField(labelWithString: "备份保留份数：")
        keepLabel.font = NSFont.systemFont(ofSize: 11)
        keepLabel.frame = NSRect(x: 16, y: y - 4, width: 130, height: 18)
        content.addSubview(keepLabel)

        let keepField = NSTextField(frame: NSRect(x: 150, y: y - 6, width: 80, height: 22))
        keepField.font = NSFont.systemFont(ofSize: 11)
        keepField.target = self
        keepField.action = #selector(backupKeepChanged(_:))
        // 输入框的 action 只在按回车时触发：改完数字直接点别处、或直接关窗口，
        // 不设 delegate 的话这次修改不会保存。
        keepField.delegate = self
        content.addSubview(keepField)
        backupKeepField = keepField

        let keepHint = NSTextField(labelWithString: "次（0 = 不限制）")
        keepHint.font = NSFont.systemFont(ofSize: 10)
        keepHint.textColor = NSColor.secondaryLabelColor
        keepHint.frame = NSRect(x: 236, y: y - 4, width: 200, height: 18)
        content.addSubview(keepHint)
        y -= 30

        // ── 数据位置（4 个目录）───────────────────────────────────────────
        let dirHeader = NSTextField(labelWithString: "数据位置")
        dirHeader.font = NSFont.boldSystemFont(ofSize: 12)
        dirHeader.frame = NSRect(x: 16, y: y, width: 200, height: 18)
        content.addSubview(dirHeader)
        y -= 24

        dirPathFields = []
        for (key, name, fallback, canChange) in dirDefs {
            let nameField = NSTextField(labelWithString: name + "：")
            nameField.font = NSFont.systemFont(ofSize: 11)
            nameField.frame = NSRect(x: 16, y: y, width: 60, height: 16)
            content.addSubview(nameField)

            let pathField = NSTextField(labelWithString: fallback)
            pathField.font = NSFont.monospacedSystemFont(ofSize: 10, weight: .regular)
            pathField.textColor = NSColor.secondaryLabelColor
            pathField.lineBreakMode = .byTruncatingMiddle
            pathField.frame = NSRect(x: 80, y: y, width: 230, height: 16)
            pathField.identifier = NSUserInterfaceItemIdentifier(key)
            content.addSubview(pathField)
            dirPathFields.append(pathField)

            let openBtn = NSButton(title: "打开", target: self, action: #selector(openDir(_:)))
            openBtn.bezelStyle = .rounded
            openBtn.controlSize = .small
            openBtn.frame = NSRect(x: 315, y: y - 2, width: 48, height: 20)
            openBtn.identifier = NSUserInterfaceItemIdentifier(key)
            content.addSubview(openBtn)

            if canChange {
                let changeBtn = NSButton(title: "变更", target: self, action: #selector(changeDir(_:)))
                changeBtn.bezelStyle = .rounded
                changeBtn.controlSize = .small
                changeBtn.frame = NSRect(x: 367, y: y - 2, width: 48, height: 20)
                changeBtn.identifier = NSUserInterfaceItemIdentifier(key)
                content.addSubview(changeBtn)
            }

            y -= 26
        }

        // ── Close ───────────────────────────────────────────────────────
        let closeBtn = NSButton(title: "关闭", target: self, action: #selector(closeWindow(_:)))
        closeBtn.bezelStyle = .rounded
        closeBtn.frame = NSRect(x: 424, y: 20, width: 80, height: 26)
        closeBtn.keyEquivalent = "\r"
        content.addSubview(closeBtn)
    }

    // MARK: - Path resolution (always honors overrides)

    private func targetPath(_ key: String) -> String {
        switch key {
        case "quarantine": return model?.quarantineDirResolved ?? expand(dirDefs[0].fallback)
        case "db-backups": return model?.backupDirResolved ?? expand(dirDefs[1].fallback)
        case "logs":       return model?.logDirResolved ?? expand(dirDefs[2].fallback)
        case "settings":   return model?.settingsFileResolved ?? expand(dirDefs[3].fallback)
        default:           return expand(dirDefs[0].fallback)
        }
    }

    private func expand(_ p: String) -> String {
        NSString(string: p).expandingTildeInPath
    }

    /// Re-pull every control from the model (called on prefs change / open).
    func refreshFields() {
        guard let model else { return }
        activityLogCheck?.state = model.activityLog ? .on : .off
        backupCheck?.state = model.backupEnabled ? .on : .off
        agentViewPopup?.selectItem(at: model.agentView == "rail" ? 1 : 0)
        // 正在编辑的输入框不回填：那会吃掉用户刚敲进去、还没提交的字符。
        if backupKeepField?.currentEditor() == nil {
            backupKeepField?.stringValue = String(model.backupKeep ?? 20)
        }
        for field in dirPathFields {
            guard let key = field.identifier?.rawValue else { continue }
            field.stringValue = targetPath(key)
        }
    }

    // MARK: - Actions

    @objc private func toggleActivityLog(_ sender: NSButton) {
        model?.setActivityLog(sender.state == .on)
    }

    @objc private func toggleBackup(_ sender: NSButton) {
        model?.setBackup(sender.state == .on)
    }

    @objc private func agentViewChanged(_ sender: NSPopUpButton) {
        model?.setAgentView(sender.indexOfSelectedItem == 1 ? "rail" : "tabs")
    }

    @objc private func backupKeepChanged(_ sender: NSTextField) {
        let n = Int(sender.stringValue.trimmingCharacters(in: .whitespaces))
        if let n, n >= 0 {
            model?.setBackupKeep(n)
        } else {
            sender.stringValue = String(model?.backupKeep ?? 20)
        }
    }

    // MARK: - NSTextFieldDelegate（备份保留份数输入框）

    /// 失焦（点去别处、切窗口、关窗口）时提交；输入不合法就还原成当前值。
    func controlTextDidEndEditing(_ obj: Notification) {
        guard let field = obj.object as? NSTextField, field === backupKeepField else { return }
        backupKeepChanged(field)
    }

    /// 输入过程中只要是合法数字就保存（模型侧有 150ms 合并窗口，连续敲几个
    /// 数字只写一次盘）：这样即使直接退出应用、没经过失焦，修改也不会丢。
    /// 不合法的输入不打扰，留给失焦时还原。
    func controlTextDidChange(_ obj: Notification) {
        guard let field = obj.object as? NSTextField, field === backupKeepField else { return }
        if let n = Int(field.stringValue.trimmingCharacters(in: .whitespaces)), n >= 0 {
            model?.setBackupKeep(n)
        }
    }

    @objc private func openDir(_ sender: NSButton) {
        guard let key = sender.identifier?.rawValue else { return }
        let path = targetPath(key)
        if key == "settings" {
            // Never mkdir the settings *file*; reveal it in its folder.
            NSWorkspace.shared.selectFile(path, inFileViewerRootedAtPath: (path as NSString).deletingLastPathComponent)
            return
        }
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: path, isDirectory: &isDir), !isDir.boolValue {
            NSWorkspace.shared.selectFile(path, inFileViewerRootedAtPath: (path as NSString).deletingLastPathComponent)
            return
        }
        try? FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
        NSWorkspace.shared.open(URL(fileURLWithPath: path))
    }

    @objc private func changeDir(_ sender: NSButton) {
        guard let key = sender.identifier?.rawValue else { return }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.prompt = "选择"
        panel.directoryURL = URL(fileURLWithPath: targetPath(key))
        guard panel.runModal() == .OK, let url = panel.url else { return }
        // Save the override path via engine settings; the model refreshes the
        // displayed paths through onPrefsChanged → refreshFields.
        let dirKey: String
        switch key {
        case "quarantine": dirKey = "quarantine-dir"
        case "db-backups": dirKey = "backup-dir"
        case "logs":       dirKey = "log-dir"
        default: return
        }
        model?.setDirOverride(dirKey, url.path)
    }

    @objc private func closeWindow(_ sender: NSButton) {
        close()
    }

    // onPrefsChanged 闭包是 [weak self]，控制器释放后回调自动变 no-op。
}
