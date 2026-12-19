import Foundation
import AppKit

// MARK: - Formatting helpers

func formatBytes(_ bytes: Int) -> String {
    guard bytes > 0 else { return "0 B" }
    let units = ["B", "KB", "MB", "GB", "TB"]
    var value = Double(bytes)
    var unit = 0
    while value >= 1024 && unit < units.count - 1 {
        value /= 1024
        unit += 1
    }
    return String(format: value >= 10 ? "%.0f %@" : "%.1f %@", value, units[unit])
}

func formatAge(_ days: Double?) -> String {
    guard let days, days.isFinite, days >= 0 else { return "—" }
    if days < 1 { return "\(max(1, Int(days * 24)))h" }
    if days < 30 { return "\(Int(days.rounded()))d" }
    if days < 365 { return "\(Int((days / 30).rounded()))mo" }
    return String(format: "%.1fy", days / 365)
}

// MARK: - Engine timestamp parsing

// 引擎侧时间戳一律是 `new Date().toISOString()`（带毫秒，如
// 2026-11-18T18:25:01.957Z）。ISO8601DateFormatter 的默认选项
// （.withInternetDateTime）不接受小数秒，解析会返回 nil，导致列表里所有
// 时间都退化成"现在"——必须先用带 .withFractionalSeconds 的解析器。
private let engineDateParserMs: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
}()
private let engineDateParserPlain = ISO8601DateFormatter()

func parseEngineDate(_ value: String) -> Date? {
    engineDateParserMs.date(from: value) ?? engineDateParserPlain.date(from: value)
}

func agentSymbolName(_ id: String) -> String {
    // 必须是有效的 SF Symbol 名（此前用的 NSActionTemplate 等是旧式 AppKit
    // 图片名，NSImage(systemSymbolName:) 一律返回 nil → 无图标Agent显示空白）。
    switch id {
    case "claude": return "sparkles"
    case "codex": return "chevron.left.forwardslash.chevron.right"
    case "cursor": return "cursorarrow"
    case "zcode": return "chevron.left.forwardslash.chevron.right"
    case "dsh": return "bubble.left.and.bubble.right"
    case "kimi": return "moon.stars"
    case "trae": return "app"
    case "doubao": return "bubble.left"
    case "goose": return "bird"
    case "opencode", "mimocode", "kilocode": return "hammer"
    default: return "app.fill"
    }
}

// MARK: - Official agent logos (bundled from dsh-chat-import assets/agents/*.svg)

private final class AgentIconCache: @unchecked Sendable {
    static let shared = AgentIconCache()
    private var cache: [String: NSImage?] = [:]
    private let lock = NSLock()

    func get(_ key: String) -> NSImage?? {
        lock.lock(); defer { lock.unlock() }
        return cache[key]
    }

    func set(_ key: String, _ image: NSImage?) {
        lock.lock(); defer { lock.unlock() }
        cache[key] = image
    }
}

/// Official logo for a source id. Loads `icons/<id>.svg` from the app bundle
/// (files copied from dsh-chat-import assets/agents). Returns nil for aux
/// sources and unknown ids so callers can fall back to a system symbol.
func agentIconImage(_ id: String) -> NSImage? {
    guard !id.isEmpty, !id.hasPrefix("aux:") else { return nil }
    if let cached = AgentIconCache.shared.get(id) { return cached }

    // Alias map: several source ids share one upstream logo file.
    let name: String
    switch id {
    case "qoder-cn": name = "qoder"
    case "copilot-vscode", "copilot-cli": name = "copilot"
    case "dsh4": name = "dsh"
    default: name = id
    }

    var resolved: NSImage? = nil
    if let iconsURL = Bundle.main.resourceURL?.appendingPathComponent("icons") {
        // Prefer a real PNG brand icon (e.g. Trae) over the text-placeholder
        // SVGs shipped by the upstream repo.
        for ext in ["png", "svg"] {
            let fileURL = iconsURL.appendingPathComponent(name + "." + ext)
            guard FileManager.default.fileExists(atPath: fileURL.path),
                  let image = NSImage(contentsOf: fileURL) else { continue }
            image.size = NSSize(width: 16, height: 16)
            resolved = image
            break
        }
    }
    AgentIconCache.shared.set(id, resolved)
    return resolved
}

/// Icon for tabs/rail/headers: official logo when available, system symbol otherwise.
func agentIcon(_ id: String, fallbackSymbol: String, size: CGFloat = 16) -> NSImage? {
    if id == "all" {
        return NSImage(systemSymbolName: "square.grid.2x2", accessibilityDescription: nil)
    }
    if let logo = agentIconImage(id) {
        let sized = logo.copy() as? NSImage ?? logo
        sized.size = NSSize(width: size, height: size)
        return sized
    }
    return NSImage(systemSymbolName: NSImage.Name(agentSymbolName(id)),
                   accessibilityDescription: nil) ?? NSImage(systemSymbolName: fallbackSymbol,
                                                             accessibilityDescription: nil)
}

// MARK: - Window sizing

/// 新建窗口的初始内容尺寸：按屏幕可见区域夹取。
///
/// 主窗口按 1180×760 设计，13 寸 MacBook 的默认缩放（1280×800）扣掉菜单栏与
/// Dock 后可见高度只剩 700 多 pt——原样居中会把标题栏推到菜单栏底下、底部
/// 状态行压出屏幕外。这里只限制初始尺寸，窗口仍可自由缩放。
func clampedWindowSize(width: CGFloat, height: CGFloat) -> NSSize {
    let margin: CGFloat = 24
    guard let screen = NSScreen.main else { return NSSize(width: width, height: height) }
    let visible = screen.visibleFrame
    return NSSize(
        width: min(width, max(480, visible.width - margin)),
        height: min(height, max(320, visible.height - margin)))
}

func confirm(question: String, detail: String = "", destructive: Bool = false) -> Bool {
    // 无界面进程（冒烟测试的激活策略为 .prohibited）弹不出模态框：一律当作
    // "取消"，免得卡在 runModal 上等一次永远不会到来的点击。
    guard NSApp.activationPolicy() != .prohibited else { return false }
    let alert = NSAlert()
    alert.messageText = question
    alert.informativeText = detail
    alert.alertStyle = destructive ? .warning : .informational
    alert.addButton(withTitle: "继续")
    alert.addButton(withTitle: "取消")
    if destructive {
        alert.buttons.first?.hasDestructiveAction = true
    }
    return alert.runModal() == .alertFirstButtonReturn
}

/// 弹出期间留住 NSAlert：beginSheetModal 的完成回调到来前它必须存活。
@MainActor
private final class NoticeRetainer {
    static var live: [NSAlert] = []
}

/// 不阻塞的提示（附着到当前主窗口的.sheet）。给"不在状态行、只在日志里"的
/// 失败用——例如设置保存失败。
///
/// 无界面进程（冒烟测试的激活策略为 .prohibited）没有窗口可附，也不该卡在
/// 模态框上等一次永远不会到来的点击：直接跳过。
@MainActor
func presentNotice(title: String, text: String, style: NSAlert.Style = .informational) {
    guard NSApp.activationPolicy() != .prohibited else { return }
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = text
    alert.alertStyle = style
    // 必须自带关闭按钮：NSAlert 默认一个按钮都没有，附在窗口上的 sheet 会关不掉。
    alert.addButton(withTitle: "好")
    if let window = NSApp.mainWindow ?? NSApp.windows.first(where: { $0.isVisible && $0.canBecomeKey }) {
        NoticeRetainer.live.append(alert)
        alert.beginSheetModal(for: window) { _ in
            NoticeRetainer.live.removeAll { $0 === alert }
        }
    } else {
        alert.runModal()
    }
}
