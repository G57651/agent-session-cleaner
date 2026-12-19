import Foundation

// MARK: - Engine JSON models (mirror src/engine.mjs output)

struct Inventory: Codable {
    struct Source: Codable {
        let id: String
        let label: String
        let count: Int
        let bytes: Int
        let projects: [Project]
    }
    struct Project: Codable {
        let key: String
        let label: String
        let cwd: String?
        let bytes: Int
        var artifacts: [Item]
    }
    struct Item: Codable {
        let id: String
        let title: String
        let sessionId: String?
        let kind: String
        let source: String
        let sourceLabel: String?
        let root: String?
        let paths: [String]?
        let primary: String
        let isDir: Bool?
        let role: String?
        let unsafe: Bool?
        let recentLock: Bool?
        let active: Bool?
        let indexed: Bool?
        let sizeBytes: Int
        let ageDays: Double?
        let selectable: Bool
        let safe: Bool
        let readOnly: Bool?
        let wholeFile: Bool?
        let dbFile: String?
        let dbSessionId: String?
        let note: String?
        let flags: [String]?
        let project: String?
        let projectLabel: String?
        let cwd: String?
        let generation: String?
    }
    let generatedAt: String
    let platform: String
    let home: String
    let sources: [Source]
    let missingRoots: Int
    let errors: [EngineErrorRecord]
}

struct EngineErrorRecord: Codable {
    let source: String
    let root: String
    let error: String
}

struct CleanResult: Codable {
    let quarantined: Int
    let quarantinedBytes: Int
    let dbDeleted: Int
    let backups: [String]
    let backupsPruned: Int?
    let batchId: String?
}

struct QuarantineBatch: Codable {
    let batchId: String
    let createdAt: String
    let mode: String
    let items: [QuarantineBatchItem]
}

struct QuarantineBatchItem: Codable {
    let id: String
    let source: String
    let sourceLabel: String?
    let kind: String
    let sizeBytes: Int
    let primary: String
    let restoredAt: String?
    let paths: [QuarantineItemPath]?
}

struct QuarantineItemPath: Codable {
    let from: String?
    let to: String?
}

struct BackupList: Codable {
    let dir: String
    let backups: [BackupEntry]
}

struct BackupEntry: Codable {
    let file: String
    let mtimeMs: Double
    let sizeBytes: Int
    let family: String?
    let source: String?
    let sourceLabel: String?
    let liveDb: String?
}

struct RestoreResult: Codable {
    struct Failure: Codable {
        let id: String
        let primary: String
        let error: String
    }
    let restored: Int
    let skipped: Int
    let items: [RestoredItem]
    let batch: String?
    /// 这次恢复连同补回的库内会话数（引擎按活动日志把批次与库内删除精确关联）。
    let dbRestored: Int?
    /// 未能恢复的文件会话（原路径已被占用、隔离副本缺失等），逐条带原因。
    let failed: [Failure]?
    /// 未能恢复的部分（找不到备份、任务台账不自动恢复等），逐条说明。
    let note: String?
}

struct RestoredItem: Codable {
    let id: String
    let primary: String
    let sizeBytes: Int
}

struct RestoreDbResult: Codable {
    let restored: Int
    let backup: String?
    let liveDb: String?
    let message: String?
}

struct PurgeResult: Codable {
    let dryRun: Bool?
    let removed: Int?
    let removedItems: Int?
    let bytes: Int?
    let batches: [String]?
}

struct DoctorResult: Codable {
    let platform: String
    let node: String
    let home: String
    let roots: [RootEntry]
    let quarantineDir: String
    let backupDir: String
    let journalDir: String
    let settingsFile: String
    let sqliteAvailable: Bool
    let freeBytes: Int
    let errors: [String]
}

struct RootEntry: Codable {
    let source: String
    let root: String
    let exists: Bool
}

struct LogClearResult: Codable {
    let removed: Int
    let dir: String
}

struct LogDeleteResult: Codable {
    let removed: Int
    let files: [String]?
}

struct PrefsResult: Codable {
    let activityLog: Bool
    let agentView: String
    let backup: Bool
    let backupKeep: Int?
    let protectedIds: [String]?
    let purgeDays: Int?
    let settingsFile: String
    let journalDir: String
    let backupDir: String
    let quarantineDir: String
}

struct PreviewMessage: Codable {
    let role: String
    let text: String
}

struct PreviewResult: Codable {
    let id: String
    let source: String
    let sourceLabel: String?
    let primary: String
    let kind: String
    let title: String?
    let messages: [PreviewMessage]?
    let recordCount: Int?
    let truncated: Bool?
    let note: String?
}

struct StatsResult: Codable {
    struct Totals: Codable {
        let cleanRuns: Int
        let quarantined: Int
        let quarantinedBytes: Int
        let dbDeleted: Int
        let restoreRuns: Int
        let restored: Int
        let restoreDbRuns: Int
        let restoredDb: Int
        let purgeRuns: Int
        let purgedBatches: Int
        let purgedBytes: Int
    }
    struct SourceStat: Codable {
        let source: String
        let items: Int
        let bytes: Int
    }
    struct MonthStat: Codable {
        let month: String
        let runs: Int
        let bytes: Int
    }
    let generatedAt: String
    let journalDir: String
    let journalEntries: Int
    let totals: Totals
    let bySource: [SourceStat]
    let byMonth: [MonthStat]
}

struct LogResult: Codable {
    struct Entry: Codable {
        let time: String
        let action: String
        let mode: String?
        let quarantined: Int?
        let quarantinedBytes: Int?
        let dbDeleted: Int?
        let batch: String?
        let backups: [String]?
        let items: [LogItem]?
        let restored: Int?
        let skipped: Int?
        let dbRestored: Int?
        let failed: Int?
        let backup: String?
        let liveDb: String?
        let removed: Int?
        let bytes: Int?
        let batches: [String]?
        let file: String?
        let id: String?
    }
    /// 字段全部可选：日志条目是引擎按版本演进写出来的，早期版本的条目少了某个
    /// 字段时，不该让整个日志窗口解码失败。
    struct LogItem: Codable {
        let kind: String?
        let source: String?
        let title: String?
        let path: String?
        let sizeBytes: Int?
    }
    let dir: String
    let files: [String]
    let entries: [Entry]
}

// MARK: - Engine client

enum EngineFailure: LocalizedError {
    case nodeNotFound
    case nodeTooOld(String)
    case cancelled
    case engineFailed(String)

    /// 用户点了「取消」——不是失败，界面文案要分开。
    var isCancelled: Bool {
        if case .cancelled = self { return true }
        return false
    }

    var errorDescription: String? {
        switch self {
        case .nodeNotFound:
            return "未找到 Node.js。请安装 Node.js 22.13+ 后重试。"
        case .nodeTooOld(let found):
            return "Node.js 版本过旧：\(found)，需要 ≥ 22.13。请升级 Node.js；"
                + "机器上有多个版本时，可用环境变量 NODE_BIN 指定用哪一个。"
        case .cancelled:
            return "已取消"
        case .engineFailed(let message):
            return message
        }
    }
}

final class EngineClient {
    static let shared = EngineClient()
    // locateNode() can be reached concurrently (async, non-isolated); the
    // cache fields need a lock or concurrent runs race on them.
    private let lock = NSLock()
    private var cachedNode: String?

    // 引擎调用串行化：同一时刻只跑一个引擎进程，其余排队。
    // 此前是"单槽登记 + 各自并发运行"：两次并发的读-改-写（设置保存 vs
    // 保护会话，或两次设置保存）会互相覆盖丢更新；后启动的调用还会顶掉前一个
    // 的取消登记，「取消」按钮杀错进程或根本杀不掉。
    private let queueLock = NSLock()
    private var active: EngineRun?
    private var waiting: [EngineRun] = []

    // stderr 逐行回调（进度 PROGRESS i/n、✓ 步骤与 ⚠ 警告的实时透传）。
    // 管道线程在读、主线程在写：带锁读写，否则读到的可能是一个刚被释放的闭包。
    private let sinkLock = NSLock()
    private var stderrSink: ((String) -> Void)?
    var onStderrLine: ((String) -> Void)? {
        get {
            sinkLock.lock()
            defer { sinkLock.unlock() }
            return stderrSink
        }
        set {
            sinkLock.lock()
            stderrSink = newValue
            sinkLock.unlock()
        }
    }

    private static let nonCancellableCommands: Set<String> = [
        "clean", "restore", "purge", "restore-db", "log-delete", "log-clear", "settings",
    ]

    /// 一次引擎调用：命令行、取消标记与续体绑在一起，续体只恢复一次。
    private final class EngineRun: @unchecked Sendable {
        let node: String
        let arguments: [String]          // [engine.cjs, 命令名, …]
        let timeout: TimeInterval
        /// 界面正忙等的那次调用（扫描/清理/恢复…），区别于窗口刷新、设置保存这类
        /// 后台调用：「取消」只认前台调用。
        let foreground: Bool
        let cancelRequested = LockedFlag()
        private let lock = NSLock()
        private var continuation: CheckedContinuation<Data, Error>?
        // 由 EngineClient.queueLock 保护：进程启动与取消在同一段加锁里完成，
        // 不会对尚未 run() 的进程调 terminate()（那会抛 NSException）。
        var process: Process?

        init(node: String, arguments: [String], timeout: TimeInterval, foreground: Bool,
             continuation: CheckedContinuation<Data, Error>) {
            self.node = node
            self.arguments = arguments
            self.timeout = timeout
            self.foreground = foreground
            self.continuation = continuation
        }

        /// 破坏性命令（clean/restore/purge/…）不允许中途打断：强杀进程会跳过
        /// 引擎的原子性回滚，留下半完成状态。
        var cancellable: Bool {
            guard arguments.count > 1 else { return true }
            return !EngineClient.nonCancellableCommands.contains(arguments[1])
        }

        func takeContinuation() -> CheckedContinuation<Data, Error>? {
            lock.lock()
            let pending = continuation
            continuation = nil
            lock.unlock()
            return pending
        }
    }

    /// 取消界面的前台调用，返回是否真的发出了取消。
    ///
    /// 可取消判定、取消标记与进程在同一次加锁里取齐：分开读取的话，中间若换成了
    /// 下一个调用，会把"已取消"记到它头上。只认前台调用——它正排在窗口刷新、
    /// 设置保存这类后台调用后面时，撤掉排队中的它、不去动别人的后台调用（杀掉
    /// 一次刷新只会在窗口上留下一条过期的"加载失败：已取消"）。破坏性命令在跑时
    /// 什么都不动，由调用方提示"不可取消"。
    @discardableResult
    func cancelCurrent() -> Bool {
        queueLock.lock()
        if let running = active, running.foreground {
            guard running.cancellable else {
                queueLock.unlock()
                return false
            }
            running.cancelRequested.set()
            let process = running.process
            queueLock.unlock()
            // 进程还在启动途中（尚未登记）：launch 启动后会看到标记并立即终止它。
            if let process, process.isRunning { process.terminate() }
            return true
        }
        // 前台调用还在排队：记下取消，轮到它时不再启动进程。
        if let queued = waiting.first(where: { $0.foreground && $0.cancellable }) {
            queued.cancelRequested.set()
            queueLock.unlock()
            return true
        }
        queueLock.unlock()
        return false
    }

    /// 定位一个版本达标的 node，结果缓存。只认第一个找到的、发现太旧就报错的话，
    /// 机器上装过多个 Node（官方安装包的旧版还留在 /usr/local/bin，日常用的是
    /// nvm / Homebrew 的新版）时应用永远起不来——哪怕新版就在下一个候选里。
    func locateNode() throws -> String {
        lock.lock()
        let cached = cachedNode
        lock.unlock()
        if let cached { return cached }
        let node = try Self.pickNode(
            candidates: Self.nodeCandidates(env: ProcessInfo.processInfo.environment),
            probe: { try Self.probeNodeVersion($0) },
            shellLookup: { try Self.nodeFromLoginShell() })
        lock.lock()
        cachedNode = node
        lock.unlock()
        return node
    }

    /// 选中的 node 起不来（被卸载、升级后失效）：下次调用重新定位。
    func forgetNode() {
        lock.lock()
        cachedNode = nil
        lock.unlock()
    }

    /// 候选 node 路径，按优先级排列、去重。只列路径，不验证存在与版本。
    ///
    ///   1. NODE_BIN——用户显式指定的那一个
    ///   2. 继承到的 PATH 里的 node（从终端 / IDE 启动时带着用户版本管理器的选择）
    ///   3. Homebrew（Apple Silicon / Intel 两种前缀）与官方安装包的固定位置
    ///   4. 版本管理器的固定入口：volta、mise / asdf 的 shim
    ///   5. nvm 已安装的各个版本（从新到旧；nvm 没有"当前版本"的固定入口）
    static func nodeCandidates(env: [String: String]) -> [String] {
        var out: [String] = []
        func push(_ candidate: String?) {
            guard let candidate, !candidate.isEmpty, !out.contains(candidate) else { return }
            out.append(candidate)
        }
        push(env["NODE_BIN"])
        if let search = env["PATH"] {
            // 空项与相对项表示"当前目录"，不能拿来执行文件
            for dir in search.split(separator: ":") where dir.hasPrefix("/") {
                push(String(dir) + "/node")
            }
        }
        push("/opt/homebrew/bin/node")
        push("/usr/local/bin/node")
        if let home = env["HOME"], !home.isEmpty {
            push(home + "/.volta/bin/node")
            push(home + "/.local/bin/node")
            push(home + "/.local/share/mise/shims/node")
            push(home + "/.asdf/shims/node")
            let versions = home + "/.nvm/versions/node"
            if let names = try? FileManager.default.contentsOfDirectory(atPath: versions) {
                for name in names.sorted(by: Self.isNewerNvmVersion) {
                    push(versions + "/" + name + "/bin/node")
                }
            }
        }
        return out
    }

    /// nvm 的版本目录名（v24.21.0）按版本号从新到旧排；不是版本目录的排最后。
    static func isNewerNvmVersion(_ lhs: String, _ rhs: String) -> Bool {
        switch (nvmVersionNumbers(lhs), nvmVersionNumbers(rhs)) {
        case (nil, nil): return lhs < rhs
        case (nil, _): return false
        case (_, nil): return true
        case (let left?, let right?): return right.lexicographicallyPrecedes(left)
        }
    }

    private static func nvmVersionNumbers(_ name: String) -> [Int]? {
        guard name.hasPrefix("v") else { return nil }
        let numbers = name.dropFirst().split(separator: ".").compactMap { Int($0) }
        return numbers.count == 3 ? numbers : nil
    }

    /// 在候选里挑第一个版本达标的 node。
    ///
    /// - probe: 返回 `node -p process.versions.node` 的原始输出
    /// - shellLookup: 候选里没有可用的时才去问登录 shell（要读用户的初始化文件，慢）
    static func pickNode(candidates: [String],
                         probe: (String) throws -> String,
                         shellLookup: () throws -> String = { throw EngineFailure.nodeNotFound }) throws -> String {
        var found: [String] = []
        for candidate in candidates {
            guard let version = usableVersion(of: candidate, probe: probe) else { continue }
            if version.isSufficient { return candidate }
            found.append("\(candidate) 是 \(version.text)")
        }
        if let path = try? shellLookup(), let version = usableVersion(of: path, probe: probe) {
            if version.isSufficient { return path }
            found.append("\(path) 是 \(version.text)")
        }
        if !found.isEmpty { throw EngineFailure.nodeTooOld(found.joined(separator: "；")) }
        throw EngineFailure.nodeNotFound
    }

    /// 候选存在、能跑、输出是版本号才算"找到"；起不来或输出看不懂的换下一个。
    private static func usableVersion(of candidate: String, probe: (String) throws -> String) -> (isSufficient: Bool, text: String)? {
        guard FileManager.default.isExecutableFile(atPath: candidate) else { return nil }
        guard let output = try? probe(candidate), let numbers = parseNodeVersion(output) else { return nil }
        let sufficient = numbers[0] > minimumNode.major
            || (numbers[0] == minimumNode.major && numbers[1] >= minimumNode.minor)
        return (sufficient, "v\(numbers[0]).\(numbers[1]).\(numbers[2])")
    }

    /// 需要的最低 Node 版本：引擎的库内清理用 node:sqlite，22.13 起才不需要实验开关。
    static let minimumNode = (major: 22, minor: 13)

    /// `node -p process.versions.node` 的输出 → [主, 次, 修订]。只认最后一行非空输出
    /// （包装脚本、shell 初始化文件可能先打印别的东西）；不是版本号就返回 nil。
    static func parseNodeVersion(_ output: String) -> [Int]? {
        let lines = output.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        guard let line = lines.last else { return nil }
        let numbers = line.trimmingCharacters(in: CharacterSet(charactersIn: "v"))
            .split(separator: ".").compactMap { Int($0) }
        return numbers.count == 3 ? numbers : nil
    }

    static func probeNodeVersion(_ path: String) throws -> String {
        try runSync(path, arguments: ["-p", "process.versions.node"], timeout: 10)
    }

    /// 最后的兜底：问登录 shell（nvm / fnm 之类在初始化文件里配 PATH）。输出里可能
    /// 夹着初始化文件打印的内容，只认最后一行非空输出，且必须是绝对路径。
    static func nodeFromLoginShell() throws -> String {
        let output = try runSync("/bin/zsh", arguments: ["-lc", "command -v node"], timeout: 10)
        let lines = output.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        guard let line = lines.last, line.hasPrefix("/") else { throw EngineFailure.nodeNotFound }
        return line
    }

    func enginePath() throws -> String {
        guard let resourceURL = Bundle.main.resourceURL else {
            throw EngineFailure.engineFailed("应用缺少 Resources 目录")
        }
        let engine = resourceURL.appendingPathComponent("engine.cjs").path
        guard FileManager.default.fileExists(atPath: engine) else {
            throw EngineFailure.engineFailed("未找到内嵌引擎 engine.cjs")
        }
        return engine
    }

    /// 版本核对在 locateNode() 里做，结果一并缓存：探测要起进程，别每次调用都付一遍。
    func checkNode() throws -> String {
        try locateNode()
    }

    /// `foreground`：界面正忙等的那次调用（扫描/清理/恢复…）。「取消」只认前台调用。
    func run(_ args: [String], timeout: TimeInterval = 600, foreground: Bool = false) async throws -> Data {
        let node = try locateNode()
        let engine = try enginePath()
        var arguments = [engine] + args
        // Test hook: UI smoke harnesses set ASC_TEST_HOME to redirect every
        // engine call to a throwaway home. Unset (production) → identical.
        if let testHome = ProcessInfo.processInfo.environment["ASC_TEST_HOME"] {
            arguments += ["--home", testHome]
        }
        return try await enqueue(node: node, arguments: arguments, timeout: timeout, foreground: foreground)
    }

    private static func runSync(_ launchPath: String, arguments: [String], timeout: TimeInterval) throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: launchPath)
        process.arguments = arguments
        let outPipe = Pipe()
        let errPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = errPipe
        // Drain incrementally: waiting for exit before reading deadlocks once
        // the output exceeds the 64KB pipe buffer.
        let lock = NSLock()
        var stdout = Data()
        var stderr = Data()
        outPipe.fileHandleForReading.readabilityHandler = { handle in
            lock.lock(); stdout.append(handle.availableData); lock.unlock()
        }
        errPipe.fileHandleForReading.readabilityHandler = { handle in
            lock.lock(); stderr.append(handle.availableData); lock.unlock()
        }
        try process.run()
        let deadline = Date().addingTimeInterval(timeout)
        while process.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.02)
        }
        if process.isRunning {
            process.terminate()
            let hardDeadline = Date().addingTimeInterval(2)
            while process.isRunning && Date() < hardDeadline {
                Thread.sleep(forTimeInterval: 0.02)
            }
            if process.isRunning { process.interrupt() }
            throw EngineFailure.engineFailed("进程超时: \(launchPath)")
        }
        outPipe.fileHandleForReading.readabilityHandler = nil
        errPipe.fileHandleForReading.readabilityHandler = nil
        let tail = outPipe.fileHandleForReading.readDataToEndOfFile()
        lock.lock()
        stdout.append(tail)
        let output = String(data: stdout, encoding: .utf8) ?? ""
        lock.unlock()
        return output
    }

    /// 逐行缓冲：stderr 按行切分供实时回调（PROGRESS / ⚠ 警告）。按字节找
    /// 换行、整行再解码——按块 `String(data:encoding:)` 解码时，多字节字符恰好
    /// 跨块会让整块解码失败被丢弃（连同块内完整的行），中文进度/警告行会消失。
    private final class LineBuffer: @unchecked Sendable {
        private let lock = NSLock()
        private var pending = Data()
        func appendAndDrain(_ data: Data) -> [String] {
            lock.lock()
            pending.append(data)
            var lines: [String] = []
            while let newline = pending.firstIndex(of: 0x0A) {
                let lineData = pending.subdata(in: 0..<newline)
                pending.removeSubrange(0...newline)
                if let line = String(data: lineData, encoding: .utf8), !line.isEmpty {
                    lines.append(line.hasSuffix("\r") ? String(line.dropLast()) : line)
                }
            }
            lock.unlock()
            return lines
        }
        /// 流结束时把最后一行（无结尾换行）也交出去。
        func flushRemaining() -> [String] {
            lock.lock()
            defer { lock.unlock() }
            guard !pending.isEmpty else { return [] }
            let lineData = pending
            pending.removeAll()
            guard let line = String(data: lineData, encoding: .utf8), !line.isEmpty else { return [] }
            return [line.hasSuffix("\r") ? String(line.dropLast()) : line]
        }
    }

    /// A tiny locked box for Data accumulated from pipe handler threads.
    private final class LockedData: @unchecked Sendable {
        private let lock = NSLock()
        private var storage = Data()
        func append(_ data: Data) {
            lock.lock(); storage.append(data); lock.unlock()
        }
        var value: Data {
            lock.lock(); defer { lock.unlock() }
            return storage
        }
    }

    private final class LockedFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var storage = false
        func set() {
            lock.lock(); storage = true; lock.unlock()
        }
        var value: Bool {
            lock.lock(); defer { lock.unlock() }
            return storage
        }
    }

    private func enqueue(node: String, arguments: [String], timeout: TimeInterval, foreground: Bool) async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            let run = EngineRun(node: node, arguments: arguments, timeout: timeout, foreground: foreground,
                                continuation: continuation)
            queueLock.lock()
            let idle = active == nil
            waiting.append(run)
            queueLock.unlock()
            if idle { startNext() }
        }
    }

    /// 取队首调用启动；没有排队项或已有进程在跑时什么也不做。
    private func startNext() {
        queueLock.lock()
        guard active == nil, !waiting.isEmpty else {
            queueLock.unlock()
            return
        }
        // 前台调用优先：界面正等着它（扫描/清理的结果），别让它排在窗口刷新这类
        // 后台调用后面干等。后台调用之间保持先来后到。
        let index = waiting.firstIndex(where: { $0.foreground }) ?? 0
        let run = waiting.remove(at: index)
        active = run
        queueLock.unlock()
        // 排队期间被取消：不启动进程，直接以"已取消"收尾（finish 会接着调度下一个）。
        if run.cancelRequested.value {
            finish(run, .failure(EngineFailure.cancelled))
            return
        }
        launch(run)
    }

    /// 一次调用的收尾：续体只恢复一次，然后把队首让给下一个排队项。
    private func finish(_ run: EngineRun, _ result: Result<Data, Error>) {
        guard let continuation = run.takeContinuation() else { return }
        queueLock.lock()
        // 只清自己的登记：期间若已换成了别的调用，不能把别人的也清掉。
        if active === run { active = nil }
        queueLock.unlock()
        continuation.resume(with: result)
        startNext()
    }

    private func launch(_ run: EngineRun) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: run.node)
        process.arguments = run.arguments
        let outPipe = Pipe()
        let errPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = errPipe
        let stdout = LockedData()
        let stderr = LockedData()
        let timedOut = LockedFlag()
        let stderrLines = LineBuffer()

        outPipe.fileHandleForReading.readabilityHandler = { handle in
            stdout.append(handle.availableData)
        }
        errPipe.fileHandleForReading.readabilityHandler = { handle in
            let chunk = handle.availableData
            stderr.append(chunk)
            if let sink = self.onStderrLine {
                for line in stderrLines.appendAndDrain(chunk) { sink(line) }
            }
        }

        // 闭包强捕获 process 是必要的（保证 handler 执行期间存活）；
        // 执行后立即 process.terminationHandler = nil 打断引用环，避免每次
        // 引擎调用泄漏一个 Process + 两根 Pipe。
        process.terminationHandler = { [self, run, process, stdout, stderr] _ in
            outPipe.fileHandleForReading.readabilityHandler = nil
            errPipe.fileHandleForReading.readabilityHandler = nil
            stdout.append(outPipe.fileHandleForReading.readDataToEndOfFile())
            let stderrTail = errPipe.fileHandleForReading.readDataToEndOfFile()
            stderr.append(stderrTail)
            if let sink = self.onStderrLine {
                for line in stderrLines.appendAndDrain(stderrTail) + stderrLines.flushRemaining() { sink(line) }
            }
            let status = process.terminationStatus
            process.terminationHandler = nil   // 断开引用环
            let result: Result<Data, Error>
            if timedOut.value {
                result = .failure(EngineFailure.engineFailed("引擎执行超时"))
            } else if run.cancelRequested.value {
                result = .failure(EngineFailure.cancelled)
            } else if status == 0 {
                result = .success(stdout.value)
            } else {
                result = .failure(EngineFailure.engineFailed(
                    Self.failureMessage(stderr: stderr.value, stdout: stdout.value, status: status)))
            }
            self.finish(run, result)
        }

        // 登记与启动在同一段加锁里：cancelCurrent() 要么看到"尚未登记"（只置取消
        // 标记，不会去 terminate 一个没启动的进程——那会抛 NSException），要么看到
        // "已启动"（terminate 有效）。
        queueLock.lock()
        run.process = process
        do {
            try process.run()
            // 登记之前就被点了取消：进程一起来就收掉，按"已取消"收尾。
            if run.cancelRequested.value { process.terminate() }
        } catch {
            run.process = nil
            queueLock.unlock()
            // 可执行文件起不来（选中的 node 被卸载 / 升级后失效）：下次调用重新定位
            self.forgetNode()
            finish(run, .failure(error))
            return
        }
        queueLock.unlock()

        // 破坏性命令不设超时：到点强杀会跳过引擎的回滚（清理做到一半、目录迁移
        // 拷到一半），宁可让它跑完。只读/可取消命令保留超时，免得引擎卡死时
        // 界面永远停在"处理中…"。超时从进程真正启动时算起，排队时间不计。
        guard run.cancellable else { return }
        // 弱引用 process：强引用的话每次调用都要把这个 Process 对象多留到超时到期
        // （默认 10 分钟）才释放。
        DispatchQueue.global().asyncAfter(deadline: .now() + run.timeout) { [weak process] in
            guard let process, process.isRunning else { return }
            timedOut.set()
            process.terminate()   // 先礼后兵：SIGTERM 给引擎正常退出机会
            // 子进程若忽略/卡住 SIGTERM，2 秒后 SIGKILL 强杀，确保
            // terminationHandler 一定触发、continuation 不会永久挂起
            // （此前界面会永远停在"处理中…"、所有按钮禁用）。
            DispatchQueue.global().asyncAfter(deadline: .now() + 2) { [weak process] in
                if let process, process.isRunning { kill(process.processIdentifier, SIGKILL) }
            }
        }
    }

    /// 失败时给界面看的报错。stderr 里混着进度行（PROGRESS i/n）、已完成步骤
    /// （✓ …）和 Node 的实验特性警告——它们不是错误，混进来会把真正的报错
    /// （引擎写在最后的"错误: …"）挤出单行状态栏。⚠ 警告保留。
    static func failureMessage(stderr: Data, stdout: Data, status: Int32) -> String {
        var lines = meaningfulLines(stderr)
        if lines.isEmpty { lines = meaningfulLines(stdout) }
        return lines.isEmpty ? "引擎异常退出（exit \(status)）" : lines.joined(separator: "\n")
    }

    private static func meaningfulLines(_ data: Data) -> [String] {
        (String(data: data, encoding: .utf8) ?? "")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.hasSuffix("\r") ? String($0.dropLast()) : String($0) }
            .filter { line in
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                guard !trimmed.isEmpty else { return false }
                return !trimmed.hasPrefix("PROGRESS ")
                    && !trimmed.hasPrefix("✓")
                    && !trimmed.contains("ExperimentalWarning")
            }
    }
}
