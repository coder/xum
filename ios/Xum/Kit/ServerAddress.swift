import Foundation

enum ServerAddressError: Error, Equatable {
    case invalid
    /// Plain HTTP to a host the transport rules do not trust, and the user has not accepted it.
    case cleartext
}

/// A server's base URL typed or pasted on its own (no token).
enum ServerAddress {
    /// `https://host:3000/prefix/` from text such as `host:3000`, `http://10.0.0.5:3000/` or a full
    /// connection link (its query, and so its token, is dropped). No scheme means HTTPS.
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
        base.host = host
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
        if h == "localhost" { return true }
        // Only literal addresses count: a hostname such as `127.attacker.example` resolves anywhere.
        return IPAddress(h)?.isLoopback ?? false
    }

    /// The URL to save for an edited or newly typed address.
    static func validate(_ raw: String, allowCleartext: Bool) -> Result<URL, ServerAddressError> {
        guard let url = parse(raw) else { return .failure(.invalid) }
        guard allowCleartext || isProtected(url) else { return .failure(.cleartext) }
        return .success(url)
    }
}
