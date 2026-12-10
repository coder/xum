import Foundation

/// Server access > LAN / VPN access (ConfigurableBindUrlControls in ExperimentsSection.tsx),
/// shown while the configurable-bind-url experiment is on.
enum ServerBindSettings {
    struct TailscaleHost: Equatable {
        let address: String
        let interfaceName: String
        let family: String

        var label: String { "Tailscale \(interfaceName) (\(address), \(family == "IPv6" ? "IPv6" : "IPv4"))" }
    }

    struct Status: Equatable {
        let running: Bool
        let configuredBindHost: String?
        let configuredPort: Int?
        let configuredServeWebUi: Bool
        let tailscaleHosts: [TailscaleHost]
        let baseUrl: String?
        let networkBaseUrls: [String]
        let token: String?

        init(_ v: JSONValue) {
            running = v["running"]?.bool == true
            configuredBindHost = v["configuredBindHost"]?.string
            configuredPort = v["configuredPort"]?.double.map { Int($0) }
            configuredServeWebUi = v["configuredServeWebUi"]?.bool == true
            tailscaleHosts = (v["tailscaleBindHosts"]?.array ?? []).compactMap { h in
                guard let a = h["address"]?.string else { return nil }
                return TailscaleHost(address: a, interfaceName: h["interfaceName"]?.string ?? "", family: h["family"]?.string ?? "IPv4")
            }
            baseUrl = v["baseUrl"]?.string
            networkBaseUrls = v["networkBaseUrls"]?.array?.compactMap(\.string) ?? []
            token = v["token"]?.string
        }
    }

    /// "localhost", "all", "custom" or "tailscale:<address>".
    struct Form: Equatable {
        var hostMode = "localhost"
        var customHost = ""
        var portFixed = false
        var fixedPort = ""
        var serveWebUi = false

        /// syncFormFromStatus.
        init(_ s: Status) {
            switch s.configuredBindHost {
            case nil, "", "127.0.0.1", "localhost": hostMode = "localhost"
            case "0.0.0.0": hostMode = "all"
            case let host?:
                if s.tailscaleHosts.contains(where: { $0.address == host }) { hostMode = "tailscale:" + host } else {
                    hostMode = "custom"
                    customHost = host
                }
            }
            serveWebUi = s.configuredServeWebUi
            if let p = s.configuredPort, p != 0 {
                portFixed = true
                fixedPort = String(p)
            }
        }

        init() {}
    }

    /// handleApply: the `server/setApiServerSettings` call, or why the form cannot apply.
    static func apply(_ f: Form) -> Result<SettingsCall, ApplyError> {
        let bindHost: JSONValue
        if f.hostMode == "localhost" {
            bindHost = .null
        } else if f.hostMode == "all" {
            bindHost = "0.0.0.0"
        } else if f.hostMode.hasPrefix("tailscale:"), case let a = f.hostMode.dropFirst("tailscale:".count).trimmingCharacters(in: .whitespaces), !a.isEmpty {
            bindHost = .string(a)
        } else {
            let t = f.customHost.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !t.isEmpty else { return .failure(.init(message: "Custom bind host is required.")) }
            bindHost = .string(t)
        }
        var port: JSONValue = .null
        if f.portFixed {
            guard let n = parseIntPrefix(f.fixedPort) else { return .failure(.init(message: "Port must be an integer.")) }
            if n == 0 { return .failure(.init(message: "Port 0 means random. Choose \u{201C}Random\u{201D} instead.")) }
            guard (1...65535).contains(n) else { return .failure(.init(message: "Port must be between 1 and 65535.")) }
            port = .number(Double(n))
        }
        return .success(SettingsCall("server/setApiServerSettings", ["bindHost": bindHost, "port": port, "serveWebUi": f.serveWebUi ? true : .null]))
    }

    struct ApplyError: Error, Equatable { let message: String }

    /// Number.parseInt(text, 10): leading whitespace and sign, then the leading digits.
    static func parseIntPrefix(_ text: String) -> Int? {
        var s = Substring(text.drop { $0.isWhitespace })
        var sign = 1
        if let c = s.first, c == "+" || c == "-" {
            sign = c == "-" ? -1 : 1
            s = s.dropFirst()
        }
        let digits = s.prefix { $0.isASCII && $0.isNumber }
        guard !digits.isEmpty else { return nil }
        guard let n = Int(digits.prefix(12)) else { return nil }
        return sign * n
    }

    struct ConnectionRow: Equatable {
        let label: String
        let value: String
    }

    /// The Connection info rows: docs URLs, web UI URLs (with the token when there is one) and the
    /// token. `notes` are the lines shown where a row is missing.
    static func connectionInfo(_ s: Status) -> (rows: [ConnectionRow], notes: [String]) {
        var rows: [ConnectionRow] = []
        var notes: [String] = []
        let token = s.token.flatMap { $0.isEmpty ? nil : $0.addingPercentEncoding(withAllowedCharacters: .urlQueryValueAllowed) }
        if let b = s.baseUrl { rows.append(.init(label: "Local docs URL", value: "\(b)/api/docs")) }
        if s.networkBaseUrls.isEmpty {
            notes.append("No network URLs detected (bind host may still be localhost).")
        } else {
            rows += s.networkBaseUrls.map { .init(label: "Network docs URL", value: "\($0)/api/docs") }
        }
        if s.configuredServeWebUi {
            if let b = s.baseUrl { rows.append(.init(label: "Local web UI URL", value: token.map { "\(b)/?token=\($0)" } ?? "\(b)/")) }
            if s.networkBaseUrls.isEmpty {
                notes.append("No network URLs detected for the web UI (bind host may still be localhost).")
            } else {
                rows += s.networkBaseUrls.map { base in .init(label: "Network web UI URL", value: token.map { "\(base)/?token=\($0)" } ?? "\(base)/") }
            }
        } else {
            notes.append("Web UI serving is disabled (enable \u{201C}Serve xum web UI\u{201D} and Apply to access /).")
        }
        if let t = s.token, !t.isEmpty { rows.append(.init(label: "Auth token", value: t)) }
        return (rows, notes)
    }
}

private extension CharacterSet {
    /// encodeURIComponent's unreserved set.
    static let urlQueryValueAllowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
}
