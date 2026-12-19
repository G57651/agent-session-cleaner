import AppKit

// Application bootstrap (pure AppKit).

// 任何未捕获异常先写入 ~/.agent-session-cleaner/crash.log 再终止，
// 便于远程排查闪退（信号类崩溃由系统 .ips 报告覆盖，此处覆盖 NSException）。
NSSetUncaughtExceptionHandler { exception in
    let text = """
    ---- \(Date().description) ----
    \(exception.name.rawValue): \(exception.reason ?? "-")
    \(exception.callStackSymbols.joined(separator: "\n"))

    """
    let file = NSHomeDirectory() + "/.agent-session-cleaner/crash.log"
    if let handle = FileHandle(forWritingAtPath: file) {
        handle.seekToEndOfFile()
        handle.write(text.data(using: .utf8) ?? Data())
        try? handle.close()
    } else {
        try? FileManager.default.createDirectory(
            atPath: (file as NSString).deletingLastPathComponent,
            withIntermediateDirectories: true)
        try? text.write(toFile: file, atomically: true, encoding: .utf8)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
