import Foundation

/// How a server added with "Connect with Coder" is reached: a workspace app behind the Coder
/// deployment's app proxy. The proxy wants a Coder credential on every request and passes the
/// Xum credential (`Authorization`) through to the server.
nonisolated struct CoderLink: Codable, Hashable, Sendable {
    /// The deployment's base URL, ending in "/".
    var deployment: URL
    var workspaceID: String
    var workspaceName: String
    var ownerName: String
    var agentName: String
    var appSlug: String
    var subdomain: Bool
    /// The app's base URL, ending in "/": the only place the Coder token is sent.
    var appURL: URL

    /// Whether `url` is the app's base URL or under it: same scheme, host and port, and a path
    /// that starts with the app's. A server's other addresses never match.
    func covers(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == appURL.scheme?.lowercased(),
              url.host()?.lowercased() == appURL.host()?.lowercased(),
              CoderLink.port(url) == CoderLink.port(appURL) else { return false }
        let path = url.path(percentEncoded: true)
        let base = appURL.path(percentEncoded: true)
        return path == String(base.dropLast()) || path.hasPrefix(base)
    }

    /// Whether a plain HTTP app URL may carry the sign-ins: it is on the deployment's own host,
    /// whose plain HTTP the user allowed when adding it (or that needs no consent).
    static func mayUsePlainHTTP(_ app: URL, deployment: URL) -> Bool {
        app.scheme == "http" && app.host()?.lowercased() == deployment.host()?.lowercased()
            && port(app) == port(deployment) && deployment.scheme == "http"
    }

    /// The workspace's page in the Coder dashboard.
    var dashboardURL: URL {
        deployment.appending(path: "@\(ownerName)/\(workspaceName)")
    }

    /// `workspace.agent` as Coder writes it.
    var workspaceLabel: String { "\(workspaceName).\(agentName)" }

    /// A workspace port rather than an app: `appSlug` is the port, with `s` when Coder talks
    /// HTTPS to it.
    var port: CoderPort? { CoderPort(slug: appSlug) }

    private static func port(_ url: URL) -> Int? {
        url.port ?? (url.scheme?.lowercased() == "https" ? 443 : url.scheme?.lowercased() == "http" ? 80 : nil)
    }
}

/// A workspace as `GET /api/v2/workspaces` returns it, cut to what the app needs.
nonisolated struct CoderWorkspace: Equatable, Sendable, Identifiable {
    var id: String
    var name: String
    var ownerName: String
    /// `latest_build.status`: pending, starting, running, stopping, stopped, failed, canceling,
    /// canceled, deleting, deleted.
    var status: String
    var transition: String
    var agents: [Agent]

    struct Agent: Equatable, Sendable {
        var id: String = ""
        var name: String
        /// connecting, connected, disconnected, timeout.
        var status: String
        var apps: [App]
    }

    struct App: Equatable, Sendable {
        var slug: String
        var displayName: String
        var subdomain: Bool
        var subdomainName: String
        var external: Bool
        var command: String?
        var url: String
        /// disabled, initializing, healthy, unhealthy.
        var health: String

        /// Served through the app proxy: an external app is a link and a command app a terminal.
        var isHTTP: Bool { !external && (command ?? "").isEmpty }
    }

    init(id: String, name: String, ownerName: String, status: String, transition: String = "start", agents: [Agent]) {
        self.id = id
        self.name = name
        self.ownerName = ownerName
        self.status = status
        self.transition = transition
        self.agents = agents
    }

    init?(json: JSONValue) {
        guard let id = json["id"]?.string, let name = json["name"]?.string else { return nil }
        self.id = id
        self.name = name
        ownerName = json["owner_name"]?.string ?? ""
        let build = json["latest_build"]
        status = build?["status"]?.string ?? ""
        transition = build?["transition"]?.string ?? ""
        agents = (build?["resources"]?.array ?? []).flatMap { resource in
            (resource["agents"]?.array ?? []).map { a in
                Agent(id: a["id"]?.string ?? "", name: a["name"]?.string ?? "", status: a["status"]?.string ?? "",
                      apps: (a["apps"]?.array ?? []).map { p in
                          App(slug: p["slug"]?.string ?? "", displayName: p["display_name"]?.string ?? "",
                              subdomain: p["subdomain"]?.bool ?? false,
                              subdomainName: p["subdomain_name"]?.string ?? "", external: p["external"]?.bool ?? false,
                              command: p["command"]?.string, url: p["url"]?.string ?? "", health: p["health"]?.string ?? "")
                      })
            }
        }
    }

    enum State: Equatable, Sendable { case running, starting, stopping, stopped, failed, other }

    var state: State {
        switch status {
        case "running": .running
        case "pending", "starting": transition == "stop" ? .stopping : .starting
        case "stopping", "canceling": .stopping
        case "stopped", "canceled": .stopped
        case "failed": transition == "start" ? .failed : .stopped
        default: .other
        }
    }
}

/// Builds app URLs the way Coder's dashboard does (`getAppHref`, site/src/modules/apps/apps.ts).
nonisolated enum CoderAppURL {
    /// `host` is `GET /api/v2/applications/host` (`*.apps.example.com`, empty without a wildcard).
    /// A subdomain app on a deployment without a wildcard host falls back to the path form, as
    /// the dashboard does.
    static func build(deployment: URL, host: String, workspace: CoderWorkspace, agent: String,
                      app: CoderWorkspace.App) -> (url: URL, subdomain: Bool)? {
        if !host.isEmpty, app.subdomain, !app.subdomainName.isEmpty {
            var c = URLComponents()
            c.scheme = deployment.scheme
            let hostPort = host.replacingOccurrences(of: "*", with: app.subdomainName)
            let parts = hostPort.split(separator: ":", maxSplits: 1)
            c.host = String(parts[0]).lowercased()
            if parts.count == 2 { c.port = Int(parts[1]) }
            c.path = "/"
            return c.url.map { ($0, true) }
        }
        let slug = app.slug.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? app.slug
        let path = "@\(workspace.ownerName)/\(workspace.name).\(agent)/apps/\(slug)/"
        return URL(string: path, relativeTo: deployment).map { ($0.absoluteURL, false) }
    }

    /// A port's subdomain URL. Coder serves ports only on subdomains, so nil without a wildcard
    /// `host`.
    static func build(deployment: URL, host: String, workspace: CoderWorkspace, agent: String, port: CoderPort) -> URL? {
        guard host.hasPrefix("*") else { return nil }
        let label = "\(port.slug)--\(agent)--\(workspace.name)--\(workspace.ownerName)".lowercased()
        var c = URLComponents()
        c.scheme = deployment.scheme
        let parts = host.replacingOccurrences(of: "*", with: label).split(separator: ":", maxSplits: 1)
        c.host = String(parts[0]).lowercased()
        if parts.count == 2 { c.port = Int(parts[1]) }
        c.path = "/"
        return c.url
    }

    /// The Xum server token the `coder/xum` module puts in its app URL
    /// (`http://localhost:4000?token=...`); nil when the URL has none.
    static func xumToken(fromAppURL raw: String) -> String? {
        guard let token = URLComponents(string: raw)?.queryItems?.first(where: { $0.name == "token" })?.value,
              !token.isEmpty else { return nil }
        return token
    }
}

/// A workspace port as Coder names it in app URLs: `8080`, or `8080s` when Coder talks HTTPS to
/// the port.
nonisolated struct CoderPort: Hashable, Sendable {
    /// Coder refuses ports below this one (`workspacesdk.AgentMinimumListeningPort`).
    static let range = 9...65535

    var number: Int
    var https: Bool

    init?(number: Int, https: Bool = false) {
        guard Self.range.contains(number) else { return nil }
        self.number = number
        self.https = https
    }

    /// Parses `8080` or `8080s`; nil for an app slug.
    init?(slug: String) {
        let https = slug.hasSuffix("s")
        let digits = https ? String(slug.dropLast()) : slug
        guard !digits.isEmpty, digits.allSatisfy(\.isASCII), digits.allSatisfy(\.isNumber), let n = Int(digits) else { return nil }
        self.init(number: n, https: https)
    }

    var slug: String { https ? "\(number)s" : "\(number)" }
    /// Coder reads 4 and 5 digit labels as ports and keeps their agent name; a shorter port
    /// reaches only a workspace with one agent.
    var needsSingleAgent: Bool { number < 1000 }
}

/// A wildcard app host (`*.apps.example.com`, `*--apps.example.com`, maybe with a port), matched
/// the way Coder's `CompileHostnamePattern` does: case-insensitive, the wildcard covers one
/// label's worth of characters and no dot.
nonisolated struct CoderHostPattern: Sendable {
    private let suffix: String

    init?(_ pattern: String) {
        var p = pattern.lowercased()
        if let colon = p.lastIndex(of: ":"), p[p.index(after: colon)...].allSatisfy(\.isNumber) { p = String(p[..<colon]) }
        guard p.hasPrefix("*"), p.filter({ $0 == "*" }).count == 1, p.contains("."), !p.hasSuffix(".") else { return nil }
        suffix = String(p.dropFirst())
    }

    /// The part the wildcard stands for, or nil when `host` does not match.
    func match(_ host: String) -> String? {
        var h = host.lowercased()
        if h.hasSuffix(".") { h.removeLast() }
        guard h.hasSuffix(suffix) else { return nil }
        let label = h.dropLast(suffix.count)
        guard !label.isEmpty, !label.contains(".") else { return nil }
        return String(label)
    }
}

/// What a workspace app or port URL names, as Coder's `ParseSubdomainAppURL` and its path routes
/// read it.
nonisolated struct CoderAppAddress: Equatable, Sendable {
    var slugOrPort: String
    /// Required for ports; nil when an app URL leaves it out.
    var agent: String?
    var workspace: String
    var owner: String

    var port: CoderPort? { CoderPort(slug: slugOrPort) }

    private static let name = "[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*"
    private static var subdomain: Regex<AnyRegexOutput> { try! Regex("^(\(name))(?:--(\(name)))?--(\(name))--(\(name))$") }
    private static var portLabel: Regex<AnyRegexOutput> { try! Regex("^[0-9]{4,5}s?$") }

    /// `({prefix}---)?{slug or port}[--{agent}]--{workspace}--{owner}`. Coder keeps the agent
    /// only for 4 and 5 digit ports and requires it there.
    init?(subdomainLabel raw: String) {
        let label = raw.components(separatedBy: "---").last ?? raw
        guard let m = try? Self.subdomain.wholeMatch(in: label) else { return nil }
        func group(_ i: Int) -> String? { m.output[i].substring.map(String.init) }
        guard let slug = group(1), let workspace = group(3), let owner = group(4) else { return nil }
        var agent = group(2)
        if (try? Self.portLabel.wholeMatch(in: slug)) != nil {
            guard agent != nil else { return nil }
        } else {
            agent = nil
        }
        self.init(slugOrPort: slug, agent: agent, workspace: workspace, owner: owner)
    }

    /// `/@{owner}/{workspace}[.{agent}]/apps/{slug}/...`. Ports have no path form.
    init?(path: String) {
        let parts = path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard parts.count >= 4, parts[0].hasPrefix("@"), parts[2] == "apps" else { return nil }
        let owner = String(parts[0].dropFirst())
        let target = parts[1].split(separator: ".", maxSplits: 1).map(String.init)
        let slug = parts[3].removingPercentEncoding ?? parts[3]
        guard !owner.isEmpty, let workspace = target.first, !workspace.isEmpty, CoderPort(slug: slug) == nil else { return nil }
        self.init(slugOrPort: slug, agent: target.count == 2 ? target[1] : nil, workspace: workspace, owner: owner)
    }

    init(slugOrPort: String, agent: String?, workspace: String, owner: String) {
        self.slugOrPort = slugOrPort
        self.agent = agent
        self.workspace = workspace
        self.owner = owner
    }
}

/// A workspace URL the user pasted: where it points and the Xum token it carries, if any.
nonisolated struct CoderPastedURL: Equatable, Sendable {
    var url: URL
    var token: String?

    init?(_ raw: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let c = URLComponents(string: text), let scheme = c.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = c.host, !host.isEmpty else { return nil }
        var base = URLComponents()
        base.scheme = scheme
        base.host = host.lowercased()
        base.port = c.port
        base.percentEncodedPath = c.percentEncodedPath.isEmpty ? "/" : c.percentEncodedPath
        guard let u = base.url else { return nil }
        url = u
        token = c.queryItems?.first { $0.name == "token" }?.value.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// The deployment's own origin, which is where a path app URL lives.
    var origin: URL? {
        var c = URLComponents()
        c.scheme = url.scheme
        c.host = url.host()
        c.port = url.port
        c.path = "/"
        return c.url
    }

    /// What the URL names when `host` is the deployment's wildcard app host (empty: none).
    func address(appHost host: String, deployment: URL) -> CoderAppAddress? {
        if let pattern = CoderHostPattern(host), let label = pattern.match(url.host() ?? "") {
            return CoderAppAddress(subdomainLabel: label)
        }
        guard origin.map({ ServerAddress.label($0) == ServerAddress.label(deployment) && $0.scheme == deployment.scheme }) == true else { return nil }
        return CoderAppAddress(path: url.path(percentEncoded: true))
    }
}
