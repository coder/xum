import Foundation

/// One way to reach a server: scheme, host, port and path prefix (always ending in "/"), where it
/// came from, and whether the user allowed credentials over plain HTTP to it.
struct ServerAddress: Codable, Hashable, Sendable {
    enum Source: String, Codable, Sendable { case user, reported, bonjour }

    var url: URL
    var source: Source
    /// The user's consent to send a credential to this address over plain HTTP.
    var allowsPlainHTTP: Bool

    init(url: URL, source: Source = .user, allowsPlainHTTP: Bool = false) {
        self.url = url
        self.source = source
        self.allowsPlainHTTP = allowsPlainHTTP
    }

    var isProtectedTransport: Bool { Self.isProtected(url) }
    var mayCarryCredentials: Bool { isProtectedTransport || allowsPlainHTTP }

    /// `devbox.tail4e2c.ts.net:3000`; the scheme shows only for https.
    var label: String { Self.label(url) }

    nonisolated static func label(_ url: URL) -> String {
        let host = url.host() ?? url.absoluteString
        let hostPort = url.port.map { "\(host):\($0)" } ?? host
        let path = url.path() == "/" ? "" : String(url.path().dropLast())
        return (url.scheme?.lowercased() == "https" ? "https://" : "") + hostPort + path
    }

    /// The line under the address on the server page.
    var transportLine: String {
        let transport: String
        if url.scheme?.lowercased() == "https" {
            transport = "HTTPS"
        } else if isProtectedTransport {
            transport = "HTTP · this device"
        } else if allowsPlainHTTP {
            transport = "HTTP, not encrypted · allowed by you"
        } else {
            transport = "HTTP, not encrypted"
        }
        switch source {
        case .user: return transport
        case .reported: return "Reported by the server · " + transport
        case .bonjour: return "Found nearby · " + transport
        }
    }

    /// Text such as `host:3000`, `http://10.0.0.5:3000/` or a full connection link (its query is
    /// dropped) as an https-first base URL. See `ServerAddressInput` for the add flow, which also
    /// tries plain HTTP when no scheme was given.
    static func parse(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let withScheme = trimmed.contains("://") ? trimmed : "https://" + trimmed
        guard let comps = URLComponents(string: withScheme) else { return nil }
        return baseURL(from: comps)
    }

    /// Keeps a path prefix (a server behind a reverse proxy) but drops the web UI route's query.
    static func baseURL(from comps: URLComponents) -> URL? {
        guard let scheme = comps.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = comps.host, !host.isEmpty else { return nil }
        var base = URLComponents()
        base.scheme = scheme
        base.host = host.lowercased()
        base.port = comps.port
        let path = comps.path.hasSuffix("/") ? String(comps.path.dropLast()) : comps.path
        base.path = path.isEmpty ? "/" : path + "/"
        return base.url
    }

    /// Default server name: the host's first label (`devbox` for `devbox.tail4e2c.ts.net`).
    static func suggestedName(for url: URL) -> String {
        let h = url.host() ?? ""
        if h.split(separator: ".").count == 4, h.allSatisfy({ $0.isNumber || $0 == "." }) { return h }
        return h.split(separator: ".").first.map(String.init) ?? h
    }

    /// Whether a credential is protected in transit: HTTPS, or a loopback host (it never leaves the
    /// device). Anything else is plain HTTP that anyone on the network path can read, and the
    /// credential lets its holder run commands on the server. A Tailscale address counts as plain
    /// HTTP too: this device cannot prove a tunnel holding a 100.64.0.0/10 address is Tailscale's
    /// and not another VPN's or carrier NAT, so the user decides.
    static func isProtected(_ url: URL) -> Bool {
        if url.scheme?.lowercased() == "https" { return true }
        let h = (url.host() ?? "").lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        // RFC 6761: resolvers answer every `.localhost` name with loopback (Coder's
        // `*.localhost` wildcard app hosts rely on it).
        if h == "localhost" || h.hasSuffix(".localhost") { return true }
        // Only literal addresses count: a hostname such as `127.attacker.example` resolves anywhere.
        return IPAddress(h)?.isLoopback ?? false
    }
}
