// Swift↔engine JSON contract smoke test: decode real engine outputs with the
// exact Codable models the GUI uses. Compiled together with
// macapp/Sources/EngineClient.swift and executed by scripts/contract-check.mjs.
//
// 这里只有驱动代码；模型直接取自 macapp/Sources/EngineClient.swift——此前是把模型
// 手抄一份放进测试里，副本悄悄落后于正本（缺 backupsPruned / failed / logDir），
// 测试"通过"却什么都没证明。

import Foundation

let dir = CommandLine.arguments[1]
let decoder = JSONDecoder()
var failures: [String] = []

func load(_ name: String) -> Data? {
    let url = URL(fileURLWithPath: dir).appendingPathComponent(name + ".json")
    guard let data = try? Data(contentsOf: url) else {
        failures.append("\(name): 文件不存在")
        print("FAIL \(name): 文件不存在")
        return nil
    }
    return data
}

func decode<T: Decodable>(_ type: T.Type, _ label: String, data: Data) {
    do {
        _ = try decoder.decode(type, from: data)
        print("OK \(label)")
    } catch {
        failures.append("\(label): \(error)")
        print("FAIL \(label): \(error)")
    }
}

func decode<T: Decodable>(_ type: T.Type, _ name: String) {
    guard let data = load(name) else { return }
    decode(type, name, data: data)
}

/// 沿路径走到 JSON 里的某个对象，删掉一组键，再用同一模型解码——模拟"早期版本
/// 的引擎 / 旧日志少写了字段"的输出。模型把这类字段声明成可选，缺了它们不该让
/// 整个窗口解码失败。
func decodeStripped<T: Decodable>(_ type: T.Type, _ name: String, path: [Any] = [], keys: [String]) {
    guard let data = load(name) else { return }
    let label = "\(name) − [\(keys.joined(separator: ", "))]"
    guard let json = try? JSONSerialization.jsonObject(with: data, options: [.mutableContainers]) else {
        failures.append("\(label): 不是合法 JSON")
        print("FAIL \(label): 不是合法 JSON")
        return
    }
    var cursor: Any = json
    for step in path {
        if let index = step as? Int, let array = cursor as? NSArray, index < array.count {
            cursor = array[index]
        } else if let key = step as? String, let dict = cursor as? NSDictionary {
            cursor = dict[key] ?? NSNull()
        } else {
            cursor = NSNull()
        }
    }
    guard let target = cursor as? NSMutableDictionary else {
        failures.append("\(label): 路径上没有对象")
        print("FAIL \(label): 路径上没有对象")
        return
    }
    target.removeObjects(forKeys: keys)
    guard let stripped = try? JSONSerialization.data(withJSONObject: json) else {
        failures.append("\(label): 重新序列化失败")
        print("FAIL \(label): 重新序列化失败")
        return
    }
    decode(type, label, data: stripped)
}

func check(_ name: String, _ ok: Bool, _ detail: String = "") {
    if ok {
        print("OK \(name)")
    } else {
        failures.append("\(name)\(detail.isEmpty ? "" : " — " + detail)")
        print("FAIL \(name)\(detail.isEmpty ? "" : " — " + detail)")
    }
}

// ── 每条命令的真实输出都能解码 ───────────────────────────────────────────────

decode(Inventory.self, "inventory")
decode(CleanResult.self, "clean")
decode([QuarantineBatch].self, "batches")
decode(BackupList.self, "backups")
decode(RestoreResult.self, "restore")
decode(RestoreResult.self, "restore-partial")
decode(PurgeResult.self, "purge")
decode(DoctorResult.self, "doctor")
decode(PrefsResult.self, "settings")
decode(PrefsResult.self, "protect")
decode(PreviewResult.self, "preview")
decode(StatsResult.self, "stats")
decode(LogResult.self, "log")
decode(LogDeleteResult.self, "log-delete")
decode(LogClearResult.self, "log-clear")
decode(RestoreDbResult.self, "restore-db")
decode([QuarantineBatch].self, "batches-after")

// ── 字段演进：缺了"可选"字段的旧输出照样能解码 ─────────────────────────────

decodeStripped(RestoreResult.self, "restore", keys: ["failed", "dbRestored", "note", "batch"])
decodeStripped(CleanResult.self, "clean", keys: ["backupsPruned", "batchId"])
decodeStripped(PrefsResult.self, "settings", keys: ["backupKeep", "protectedIds", "purgeDays"])
decodeStripped(Inventory.self, "inventory", path: ["sources", 0, "projects", 0, "artifacts", 0],
               keys: ["note", "flags", "cwd", "root", "paths", "isDir", "role", "unsafe", "recentLock",
                      "active", "indexed", "readOnly", "wholeFile", "dbFile", "dbSessionId", "project",
                      "projectLabel", "generation", "sourceLabel", "sessionId"])

// 日志条目里的明细行：找到第一条带 items 的记录，把明细的字段全删掉。
if let logData = load("log"),
   let logJson = try? JSONSerialization.jsonObject(with: logData) as? [String: Any],
   let entries = logJson["entries"] as? [[String: Any]],
   let index = entries.firstIndex(where: { !(($0["items"] as? [Any]) ?? []).isEmpty }) {
    decodeStripped(LogResult.self, "log", path: ["entries", index, "items", 0],
                   keys: ["kind", "source", "title", "path", "sizeBytes"])
} else {
    check("log − 条目明细缺字段", false, "日志里没有带明细的记录")
}

// ── 语义检查：不只是"能解码"，还要是界面依赖的那个形状 ─────────────────────

if let data = load("inventory"), let inventory = try? decoder.decode(Inventory.self, from: data) {
    let bad = inventory.sources
        .flatMap { $0.projects.flatMap(\.artifacts) }
        .filter { $0.id.isEmpty || $0.primary.isEmpty || $0.title.isEmpty }
    check("inventory 每个条目都有 id / primary / title", bad.isEmpty, "\(bad.count) 个缺失")
    let brokenCounts = inventory.sources.filter { $0.count != $0.projects.reduce(0) { $0 + $1.artifacts.count } }
    check("inventory 来源的 count 等于其条目总数", brokenCounts.isEmpty,
          brokenCounts.map(\.id).joined(separator: ","))
}

if let data = load("restore"), let restore = try? decoder.decode(RestoreResult.self, from: data) {
    check("restore 的 items 数等于 restored", restore.items.count == restore.restored,
          "\(restore.items.count) vs \(restore.restored)")
}

if let data = load("restore-partial"), let partial = try? decoder.decode(RestoreResult.self, from: data) {
    check("部分失败的恢复带 failed 明细", partial.restored == 1 && partial.failed?.count == 1,
          "restored=\(partial.restored) failed=\(partial.failed?.count ?? -1)")
    check("failed 条目带原路径与原因",
          partial.failed?.allSatisfy { !$0.primary.isEmpty && !$0.error.isEmpty } ?? false)
}

if let data = load("batches"), let batches = try? decoder.decode([QuarantineBatch].self, from: data) {
    check("batches 的 createdAt 都能解析成时间", batches.allSatisfy { parseEngineDate($0.createdAt) != nil })
    check("batches 的 batchId / mode 非空", batches.allSatisfy { !$0.batchId.isEmpty && !$0.mode.isEmpty })
}

if let data = load("log"), let log = try? decoder.decode(LogResult.self, from: data) {
    check("log 的每条记录都有 time / action / id",
          log.entries.allSatisfy { !$0.time.isEmpty && !$0.action.isEmpty && $0.id != nil },
          "\(log.entries.count) 条")
}

print(failures.isEmpty ? "CONTRACT_OK" : "CONTRACT_FAILED \(failures.count)")
if !failures.isEmpty { exit(1) }
