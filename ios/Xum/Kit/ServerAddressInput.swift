import Foundation

/// What the user typed, pasted or scanned into the address field, as addresses to try.
struct ServerAddressInput: Equatable, Sendable {
    /// Addresses to probe, in order: two (https, then http) when no scheme was given.
    var candidates: [URL]
    /// Present when the input was a full link with `?token=`.
    var token: String?
    /// The input named its scheme, so only that one is tried.
    var schemeGiven: Bool { candidates.count == 1 }

    var suggestedName: String { candidates.first.map(ServerAddress.suggestedName(for:)) ?? "Server" }

    static func parse(_ raw: String) -> ServerAddressInput? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !text.contains(where: \.isWhitespace) else { return nil }
        let lower = text.lowercased()
        let hasScheme = lower.hasPrefix("http://") || lower.hasPrefix("https://")
        // Any other scheme is refused: a xum:// link must never carry a token.
        if !hasScheme, text.contains("://") { return nil }

        var urls: [URL] = []
        var token: String?
        for prefix in hasScheme ? [""] : ["https://", "http://"] {
            guard let comps = URLComponents(string: prefix + text), let host = comps.host, Self.plausibleHost(host),
                  let url = ServerAddress.baseURL(from: comps) else { return nil }
            if let value = comps.queryItems?.first(where: { $0.name == "token" })?.value, !value.isEmpty { token = value }
            urls.append(url)
        }
        return ServerAddressInput(candidates: urls, token: token)
    }

    /// A name, a dotted address or an IPv6 literal; rejects things like `http://` or `:3000`.
    private static func plausibleHost(_ host: String) -> Bool {
        guard !host.isEmpty, !host.hasPrefix("."), !host.hasSuffix("."), !host.contains("..") else { return false }
        if IPAddress(host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))) != nil { return true }
        return host.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "." } && host.contains(where: \.isLetter)
    }
}

/// What the Sign-in row on Add Server says and what the sign-in screen offers.
enum SignInOffer: Equatable, Sendable {
    case notRequired
    case tokenOnly
    case gitHubOrToken

    var rowLabel: String {
        switch self {
        case .notRequired: "No sign-in required"
        case .tokenOnly: "Access token"
        case .gitHubOrToken: "GitHub or access token"
        }
    }
}

/// The state under the address field on Welcome and Add Server.
enum AddressCheck: Equatable, Sendable {
    case idle
    case checking
    case notAnAddress
    case noAnswer
    case notXum
    case found(FoundServer)

    var message: String? {
        switch self {
        case .idle, .checking, .found: nil
        case .notAnAddress: "This does not look like a server address."
        case .noAnswer: "No server answered at this address."
        case .notXum: "Something answered, but it is not a Xum server."
        }
    }
}

/// A server that answered on the add path, before any record exists.
struct FoundServer: Equatable, Sendable {
    var url: URL
    var version: String
    var latencyMs: Int
    var offer: SignInOffer
    /// The link's token was sent and accepted (only when the transport allowed sending it).
    var tokenAccepted: Bool?

    var serverLine: String { "Xum \(version) · \(latencyMs) ms" }
}
