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
        var name: String
        /// connecting, connected, disconnected, timeout.
        var status: String
        var apps: [App]
    }

    struct App: Equatable, Sendable {
        var slug: String
        var displayName: String
        var icon: String
        var subdomain: Bool
        var subdomainName: String
        var external: Bool
        var command: String?
        var url: String
        /// disabled, initializing, healthy, unhealthy.
        var health: String

        /// Served through the app proxy: an external app is a link and a command app a terminal.
        var isHTTP: Bool { !external && (command ?? "").isEmpty }

        /// The `coder/xum` registry module's app (slug `xum`, icon `/icon/xum.svg`).
        var isXum: Bool { isHTTP && (slug == "xum" || icon == "/icon/xum.svg") }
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
                Agent(name: a["name"]?.string ?? "", status: a["status"]?.string ?? "",
                      apps: (a["apps"]?.array ?? []).map { p in
                          App(slug: p["slug"]?.string ?? "", displayName: p["display_name"]?.string ?? "",
                              icon: p["icon"]?.string ?? "", subdomain: p["subdomain"]?.bool ?? false,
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

    /// The Xum server token the `coder/xum` module puts in its app URL
    /// (`http://localhost:4000?token=...`); nil when the URL has none.
    static func xumToken(fromAppURL raw: String) -> String? {
        guard let token = URLComponents(string: raw)?.queryItems?.first(where: { $0.name == "token" })?.value,
              !token.isEmpty else { return nil }
        return token
    }
}
