import AppKit

// 会话内容预览窗（右键「预览会话内容」）：只读展示首尾若干条 (role, text) 消息，
// 用于删除前的确认——「这真的是我要删的那个会话吗」。

final class PreviewWindowController: NSWindowController {
    private let textView = NSTextView(frame: .zero)
    private let titleLabel = NSTextField(labelWithString: "加载中…")

    convenience init() {
        self.init(window: nil)
        let win = NSWindow(
            contentRect: NSRect(origin: .zero, size: clampedWindowSize(width: 520, height: 460)),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        win.title = "会话预览"
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 520, height: 460))
        win.contentView = content

        titleLabel.font = NSFont.boldSystemFont(ofSize: 12)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(titleLabel)

        textView.isEditable = false
        textView.font = NSFont.systemFont(ofSize: 12)
        textView.autoresizingMask = [.width]
        textView.isVerticallyResizable = true
        textView.textContainer?.widthTracksTextView = true
        let scroll = NSScrollView()
        scroll.documentView = textView
        scroll.hasVerticalScroller = true
        scroll.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(scroll)

        NSLayoutConstraint.activate([
            titleLabel.topAnchor.constraint(equalTo: content.topAnchor, constant: 12),
            titleLabel.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            titleLabel.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            scroll.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 8),
            scroll.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            scroll.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            scroll.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -12),
        ])
        self.window = win
    }

    func present(_ result: PreviewResult) {
        titleLabel.stringValue = result.title?.isEmpty == false
            ? result.title!
            : (result.primary as NSString).lastPathComponent
        let text: String
        if let note = result.note {
            text = note
        } else if let messages = result.messages, !messages.isEmpty {
            var lines: [String] = []
            for message in messages {
                let roleLabel = message.role == "user" ? "用户" : "助手"
                lines.append("【\(roleLabel)】\(message.text)")
                lines.append("")
            }
            if result.truncated == true {
                lines.append("……（仅显示首尾部分消息）")
            }
            text = lines.joined(separator: "\n")
        } else {
            text = "未解析到可显示的消息。"
        }
        textView.string = text
        textView.scrollRangeToVisible(NSRange(location: 0, length: 0))
    }
}
