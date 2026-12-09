// Декларативная конфигурация профилей (config/profiles.json) и общие утилиты.

import AppKit

struct ActionConfig: Decodable {
    let action: String        // launchApp | openURL | refreshQuota | switchProfile
    let app: String?          // путь к .app или имя приложения
    let url: String?
    let profile: String?
}

struct ItemConfig: Decodable {
    let type: String?         // text (по умолчанию) | appIcon | quota
    let text: String?
    let color: String?        // "R,G,B" 0–255
    let width: Double?
    let app: String?          // для appIcon: путь к .app
    let provider: String?     // для quota: codex | claude
    let label: String?        // для value: подпись
    let source: String?       // для value: ключ в monitor.json (btcUsd, usdRub, usdThb, tempC)
    let format: String?       // для value: btc | rate | temp
    let period: String?       // for cliproxy: 1h | 5h | 24h | today | 7d | 30d | month | all
    let groupBy: String?      // for cliproxy: total | account | model | provider | key
    let match: String?        // for cliproxy: keep only rows whose name contains this text
    let limit: Int?           // for cliproxy: at most this many rows (default 3)
    let show: [String]?       // for cliproxy: tokens | cost | requests (default tokens, cost)
    let onTap: ActionConfig?
    let onLongPress: ActionConfig?
}

struct ProfileConfig: Decodable {
    let id: String
    let name: String
    let native: Bool?
    let systemMode: String?   // для native: режим штатного Touch Bar (app | fullControlStrip)
    let items: [ItemConfig]?
}

struct Config: Decodable {
    let defaultProfile: String
    let profiles: [ProfileConfig]
}

enum Paths {
    static let home = FileManager.default.homeDirectoryForCurrentUser
    static let support = home.appendingPathComponent("Library/Application Support/touchbar-layers", isDirectory: true)
    static let state = support.appendingPathComponent("state.json")
    static let quotaDir = home.appendingPathComponent("Library/Caches/touchbar-layers", isDirectory: true)
    static let quota = quotaDir.appendingPathComponent("quota.json")
    static var config: URL {
        if let p = ProcessInfo.processInfo.environment["TBL_CONFIG"] { return URL(fileURLWithPath: p) }
        return support.appendingPathComponent("profiles.json")
    }
}

func color(_ s: String?) -> NSColor {
    guard let s else { return .white }
    let c = s.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard c.count >= 3 else { return .white }
    return NSColor(srgbRed: c[0] / 255, green: c[1] / 255, blue: c[2] / 255, alpha: c.count > 3 ? c[3] : 1)
}

func log(_ s: String) {
    FileHandle.standardError.write("\(ISO8601DateFormatter().string(from: Date())) \(s)\n".data(using: .utf8)!)
}

// Выполнение действий из конфигурации.
enum Actions {
    static func run(_ a: ActionConfig?) {
        guard let a else { return }
        switch a.action {
        case "launchApp":
            guard let app = a.app else { return }
            let url = app.hasPrefix("/") ? URL(fileURLWithPath: app)
                : NSWorkspace.shared.urlForApplication(withBundleIdentifier: app)
            if let url {
                let cfg = NSWorkspace.OpenConfiguration()
                cfg.activates = true
                NSWorkspace.shared.openApplication(at: url, configuration: cfg) { _, err in
                    if let err { log("launchApp failed: \(err.localizedDescription)") }
                }
            }
        case "openURL":
            if let s = a.url, let u = URL(string: s) { NSWorkspace.shared.open(u) }
        case "refreshQuota":
            // Перезапуск фонового сборщика: он сразу делает опрос (лимит Claude 5 мин соблюдает сам).
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
            p.arguments = ["kickstart", "-k", "gui/\(getuid())/com.touchbarlayers.quota"]
            try? p.run()
            log("refreshQuota requested")
        case "switchProfile":
            if let id = a.profile { NotificationCenter.default.post(name: .tblSwitchProfile, object: id) }
        default:
            log("unknown action \(a.action)")
        }
    }
}

extension Notification.Name {
    static let tblSwitchProfile = Notification.Name("tbl.switchProfile")
}
