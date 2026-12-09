// CLIProxyAPI usage tile. Reads the cache the Node collector writes
// (~/Library/Caches/touchbar-layers/cliproxy.json); never talks to the proxy itself.
// One row per account, model, provider or client key (or one total row):
//   ● work  1.2M  $3.40      status dot, tokens, estimated cost
// Formatting and view keys follow lib/cliproxy-core.mjs.

import AppKit

struct ProxyTokens: Decodable {
    let total: Double?
}

struct ProxyRow: Decodable {
    let id: String
    let label: String
    let status: String?
    let requests: Double?
    let failed: Double?
    let tokens: ProxyTokens?
    let costUsd: Double?
    let costPartial: Bool?
}

struct ProxyViewData: Decodable {
    let rows: [ProxyRow]
    let total: ProxyRow?
}

struct ProxyCache: Decodable {
    let fetchedAt: String?
    let error: String?
    let views: [String: ProxyViewData]?
}

enum ProxyLogic {
    static let file = Paths.quotaDir.appendingPathComponent("cliproxy.json")
    // The collector drains the queue every 15 s; older than 10 minutes means it stopped reaching the proxy.
    static let staleAfter: TimeInterval = 10 * 60
    static let periods = ["1h", "5h", "24h", "today", "7d", "30d", "month", "all"]
    static let groups = ["total", "account", "model", "provider", "key"]

    static func load() -> ProxyCache? {
        guard let d = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(ProxyCache.self, from: d)
    }

    static func viewKey(_ period: String?, _ groupBy: String?) -> String {
        let p = periods.contains(period ?? "") ? period! : "today"
        let g = groups.contains(groupBy ?? "") ? groupBy! : "total"
        return "\(p):\(g)"
    }

    // Int(x) traps on values outside Int's range; the cache is data from the proxy, so clamp first.
    static func int(_ x: Double?) -> Int {
        guard let x, x.isFinite else { return 0 }
        return Int(min(max(x.rounded(), -1e15), 1e15))
    }

    static func formatTokens(_ n: Double?) -> String {
        guard let n, n.isFinite else { return "—" }
        if abs(n) < 999.5 { return String(int(n)) }
        for (div, unit) in [(1e3, "K"), (1e6, "M"), (1e9, "B")] where abs(n) / div < 999.5 || unit == "B" {
            return trim(n / div) + unit
        }
        return "—"
    }

    static func formatCost(_ usd: Double?) -> String {
        guard let usd, usd.isFinite else { return "—" }
        if usd >= 999.5 { return "$" + trim(usd / 1000) + "K" }
        if usd >= 99.995 { return "$\(int(usd))" }
        // Round half up first, like JS toFixed in lib/cliproxy-core.mjs (%.2f alone rounds ties to even).
        return String(format: "$%.2f", (usd * 100).rounded() / 100)
    }

    private static func trim(_ x: Double) -> String {
        if abs(x) >= 100 { return String(int(x)) }
        let r = (x * 10).rounded() / 10
        return r == r.rounded() ? String(int(r)) : String(r)
    }

    static func statusColor(_ s: String?) -> NSColor? {
        switch s {
        case "ok": return .systemGreen
        case "cooling": return .systemOrange
        case "error": return .systemRed
        case "disabled": return .systemGray
        default: return nil
        }
    }

    // Short reason shown instead of numbers when there is nothing to show.
    static func errorText(_ e: String?) -> String {
        switch e {
        case "no_key": return "no key"
        case "unauthorized": return "key?"
        case "unreachable": return "offline"
        case "stats_off": return "stats off"
        case "not_found": return "API off"
        case "banned", "rate_limited": return "banned"
        case "remote_off": return "remote off"
        case "key_perms": return "chmod 600"
        case "bad_url": return "bad URL"
        default: return "N/A"
        }
    }
}

// One row: status dot, label, tokens, cost, requests.
final class ProxyRowView: NSStackView {
    let dot = NSTextField(labelWithString: "●")
    let label = NSTextField(labelWithString: "")
    let tokens = NSTextField(labelWithString: "")
    let cost = NSTextField(labelWithString: "")
    let requests = NSTextField(labelWithString: "")

    init(show: Set<String>) {
        super.init(frame: .zero)
        orientation = .horizontal
        spacing = 5
        alignment = .centerY
        dot.font = .systemFont(ofSize: 9)
        label.font = .systemFont(ofSize: 11, weight: .medium)
        label.textColor = NSColor(white: 1, alpha: 0.55)
        label.lineBreakMode = .byTruncatingTail
        label.translatesAutoresizingMaskIntoConstraints = false
        label.widthAnchor.constraint(lessThanOrEqualToConstant: 90).isActive = true
        tokens.font = .monospacedDigitSystemFont(ofSize: 16, weight: .semibold)
        cost.font = .monospacedDigitSystemFont(ofSize: 14, weight: .regular)
        requests.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        requests.textColor = NSColor(white: 1, alpha: 0.6)
        addArrangedSubview(dot)
        addArrangedSubview(label)
        if show.contains("tokens") { addArrangedSubview(tokens) }
        if show.contains("cost") { addArrangedSubview(cost) }
        if show.contains("requests") { addArrangedSubview(requests) }
    }
    required init?(coder: NSCoder) { fatalError() }

    private func set(_ f: NSTextField, _ s: String, _ c: NSColor? = nil) {
        if f.stringValue != s { f.stringValue = s }
        if let c, f.textColor != c { f.textColor = c }
    }

    func update(_ r: ProxyRow, title: String?, stale: Bool) {
        let mark = stale ? "~" : ""
        let dotColor = stale ? nil : ProxyLogic.statusColor(r.status)
        dot.isHidden = dotColor == nil
        if let dotColor, dot.textColor != dotColor { dot.textColor = dotColor }
        let name = title ?? r.label
        label.isHidden = name.isEmpty
        set(label, name)
        set(tokens, mark + ProxyLogic.formatTokens(r.tokens?.total), stale ? .systemGray : .white)
        let partial = r.costPartial == true ? "+" : ""
        set(cost, r.costUsd == nil ? "" : mark + ProxyLogic.formatCost(r.costUsd) + partial, stale ? .systemGray : NSColor(white: 1, alpha: 0.75))
        cost.isHidden = r.costUsd == nil
        let failed = ProxyLogic.int(r.failed)
        set(requests, "\(ProxyLogic.int(r.requests))r" + (failed > 0 ? " \(failed)✕" : ""))
    }
}

// The whole tile. Updates rows in place (no flicker), like QuotaView.
final class ProxyView: NSStackView {
    let key: String
    let title: String
    let groupBy: String
    let match: String?
    let limit: Int
    let show: Set<String>
    private var rows: [ProxyRowView] = []
    private let titleField = NSTextField(labelWithString: "")
    private let na = NSTextField(labelWithString: "N/A")

    init(cfg: ItemConfig) {
        key = ProxyLogic.viewKey(cfg.period, cfg.groupBy)
        groupBy = String(key.split(separator: ":").last ?? "total")
        title = cfg.label ?? ""
        match = cfg.match?.lowercased()
        limit = min(20, max(1, cfg.limit ?? 3))
        show = Set(cfg.show ?? ["tokens", "cost"])
        super.init(frame: .zero)
        orientation = .horizontal
        spacing = 12
        alignment = .centerY
        titleField.font = .systemFont(ofSize: 11, weight: .semibold)
        titleField.textColor = NSColor(white: 1, alpha: 0.75)
        titleField.stringValue = title
        if groupBy != "total" && !title.isEmpty { addArrangedSubview(titleField) }
        na.font = .systemFont(ofSize: 15, weight: .semibold)
        na.textColor = .systemGray
    }
    required init?(coder: NSCoder) { fatalError() }

    func update(_ cache: ProxyCache?, now: Date = Date()) {
        let view = cache?.views?[key]
        var data: [ProxyRow] = view?.rows ?? []
        if let m = match, !m.isEmpty {
            data = data.filter { $0.label.lowercased().contains(m) || $0.id.lowercased().contains(m) }
        }
        data = Array(data.prefix(limit))
        let fetched = QuotaLogic.date(cache?.fetchedAt)
        let stale = fetched.map { now.timeIntervalSince($0) > ProxyLogic.staleAfter } ?? true
        // Nothing ever fetched, nothing to list, or old data with a known cause (key rejected, proxy offline,
        // statistics off): say why instead of showing zeros or stale numbers.
        let err = cache?.error
        if view == nil || fetched == nil || (data.isEmpty && groupBy != "total")
            || (err != nil && (stale || err == "stats_off")) {
            let reason = err.map { ProxyLogic.errorText($0) } ?? (view == nil ? "N/A" : "0")
            let text = (groupBy == "total" && !title.isEmpty ? title + " " : "") + reason
            if na.stringValue != text { na.stringValue = text }
            if rows.count > 0 || na.superview == nil {
                rows.forEach { $0.removeFromSuperview() }
                rows = []
                addArrangedSubview(na)
            }
            return
        }
        if na.superview != nil { na.removeFromSuperview() }
        while rows.count < data.count { let r = ProxyRowView(show: show); rows.append(r); addArrangedSubview(r) }
        while rows.count > data.count { rows.removeLast().removeFromSuperview() }
        for (r, d) in zip(rows, data) {
            r.update(d, title: groupBy == "total" ? title : nil, stale: stale)
        }
    }
}
