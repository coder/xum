import Foundation

/// A workspace's MCP overrides (WorkspaceMCPOverridesSchema), stored in its .xum/mcp.local.jsonc
/// on top of the global and project servers. `workspace.mcp.set` replaces all of them, so every
/// field round-trips, including allowlists of servers this screen never fetched tools for.
struct WorkspaceMCPOverrides: Equatable {
    /// Enabled here although the project or global config disables them.
    var enabledServers: [String] = []
    /// Disabled here although the project or global config enables them.
    var disabledServers: [String] = []
    /// Raw tool names by server; no entry exposes every tool, an empty list none.
    var toolAllowlist: [String: [String]] = [:]

    init() {}

    init(_ json: JSONValue?) {
        enabledServers = json?["enabledServers"]?.array?.compactMap(\.string) ?? []
        disabledServers = json?["disabledServers"]?.array?.compactMap(\.string) ?? []
        toolAllowlist = (json?["toolAllowlist"]?.object ?? [:]).compactMapValues { $0.array?.compactMap(\.string) }
    }

    /// The web leaves empty lists out of the saved file.
    var json: JSONValue {
        var o: [String: JSONValue] = [:]
        if !enabledServers.isEmpty { o["enabledServers"] = .array(enabledServers.map(JSONValue.string)) }
        if !disabledServers.isEmpty { o["disabledServers"] = .array(disabledServers.map(JSONValue.string)) }
        if !toolAllowlist.isEmpty { o["toolAllowlist"] = .object(toolAllowlist.mapValues { .array($0.map(JSONValue.string)) }) }
        return .object(o)
    }

    /// WorkspaceMCPModal isServerEnabledFor: an explicit enable, else an explicit disable, else
    /// the project's state (`projectDisabled`, which already folds in the global config).
    func isEnabled(_ server: String, projectDisabled: Bool) -> Bool {
        if enabledServers.contains(server) { return true }
        if disabledServers.contains(server) { return false }
        return !projectDisabled
    }

    /// The workspace's own choice differs from the inherited state.
    func overrides(_ server: String) -> Bool { enabledServers.contains(server) || disabledServers.contains(server) }

    /// toggleServerEnabled: an override is kept only where it differs from the inherited state,
    /// so switching back to that state resets it.
    mutating func setEnabled(_ server: String, _ enabled: Bool, projectDisabled: Bool) {
        enabledServers.removeAll { $0 == server }
        disabledServers.removeAll { $0 == server }
        if enabled, projectDisabled { enabledServers.append(server) }
        if !enabled, !projectDisabled { disabledServers.append(server) }
    }

    func allowedTools(_ server: String, tools: [String]) -> [String] { toolAllowlist[server] ?? tools }

    /// toggleToolAllowed: the first disallowed tool starts a list of the other tools, and a list
    /// that holds every tool is dropped again. Membership, not length, decides that: a saved list
    /// can name tools the server has since retired.
    mutating func setTool(_ tool: String, allowed: Bool, server: String, tools: [String]) {
        let current = toolAllowlist[server]
        var next: [String]
        if allowed {
            guard let current else { return }
            next = current.contains(tool) ? current : current + [tool]
        } else {
            next = (current ?? tools).filter { $0 != tool }
        }
        toolAllowlist[server] = tools.allSatisfy(next.contains) ? nil : next
    }

    mutating func allowAllTools(_ server: String) { toolAllowlist[server] = nil }

    mutating func allowNoTools(_ server: String) { toolAllowlist[server] = [] }
}

/// The workspace menu's "Configure MCP servers" dialog (WorkspaceMCPModal.tsx): the project's
/// servers with this workspace's overrides, edited locally and saved in one write.
@MainActor
@Observable
final class WorkspaceMCPEditor {
    typealias Call = @MainActor (String, JSONValue?) async throws -> JSONValue

    let workspaceId: String
    let projectPath: String
    private(set) var servers: [MCPServer] = []
    var overrides = WorkspaceMCPOverrides()
    /// `workspace.mcp.get`'s token: a save from a stale read is refused instead of restoring
    /// entries another writer removed. Nil until a read succeeds, so nothing unread is saved.
    private(set) var revision: String?
    private(set) var loading = true
    private(set) var saving = false
    var error: String?
    /// Tools from Fetch Tools, by server; the allowlist controls need them.
    private(set) var tools: [String: [String]] = [:]
    private(set) var fetching: Set<String> = []

    @ObservationIgnored private let call: Call

    init(workspaceId: String, projectPath: String, call: @escaping Call) {
        self.workspaceId = workspaceId
        self.projectPath = projectPath
        self.call = call
    }

    var canSave: Bool { revision != nil && !loading && !saving }

    /// The scope both reads share: plugin servers come from this workspace's checkout.
    private var scope: [String: JSONValue] {
        var o: [String: JSONValue] = ["workspaceId": .string(workspaceId)]
        if !projectPath.isEmpty { o["projectPath"] = .string(projectPath) }
        return o
    }

    func load() async {
        loading = true
        defer { loading = false }
        do {
            async let list = call("mcp/list", .object(scope))
            async let saved = call("workspace/mcp/get", ["workspaceId": .string(workspaceId)])
            let (l, s) = try await (list, saved)
            servers = MCPServer.list(l)
            overrides = WorkspaceMCPOverrides(s["overrides"])
            revision = s["revision"]?.string
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Fetch Tools: `mcp.test` starts the server with this workspace's context.
    func fetchTools(_ server: String) async {
        guard !fetching.contains(server) else { return }
        fetching.insert(server)
        defer { fetching.remove(server) }
        var body = scope
        body["name"] = .string(server)
        do {
            tools[server] = try await call("mcp/test", .object(body))["tools"]?.array?.compactMap(\.string) ?? []
        } catch {
            self.error = "Failed to fetch tools for \(server): \(error.localizedDescription)"
        }
    }

    func setEnabled(_ server: MCPServer, _ on: Bool) {
        overrides.setEnabled(server.name, on, projectDisabled: server.disabled)
    }

    func isEnabled(_ server: MCPServer) -> Bool { overrides.isEnabled(server.name, projectDisabled: server.disabled) }

    /// True once saved; a refusal (a stale revision too) stays on the sheet as `error`.
    func save() async -> Bool {
        guard canSave, let revision else { return false }
        saving = true
        error = nil
        defer { saving = false }
        do {
            _ = try await call("workspace/mcp/set", ["workspaceId": .string(workspaceId), "overrides": overrides.json,
                                                      "expectedRevision": .string(revision)])
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }
}
