import Foundation
import Observation

/// The MCP page's server data: the list, test results and the remote servers' OAuth state.
@MainActor
@Observable
final class MCPSettingsModel {
    var servers: [MCPServer] = []
    var listError: String?
    var tests: [String: MCPTestOutcome] = [:]
    var testing: Set<String> = []
    var secretKeys: Set<String> = []
    typealias ViewDomain = (projectPath: String, origins: [String])
    var viewDomains: [String: [ViewDomain]] = [:]
    var oauth: [String: Bool] = [:]
    var actionError: String?

    private var revision = 0

    func reload(_ s: ServerSettingsStore) async {
        guard !Task.isCancelled else { return }
        revision += 1
        let request = revision
        let serverID = s.currentServerID()
        func isCurrent() -> Bool { request == revision && serverID == s.currentServerID() && !Task.isCancelled }
        do {
            let list = try await s.perform(MCPCalls.list)
            guard isCurrent() else { return }
            servers = MCPServer.list(list)
            listError = nil
        } catch {
            guard isCurrent(), !APIClient.isCancellation(error) else { return }
            listError = error.localizedDescription
        }
        async let secrets = try? s.perform(SecretCalls.get(nil))
        async let domains = try? s.perform(MCPCalls.listViewDomains)
        var statuses: [String: Bool] = [:]
        await forEachRPC(servers.filter(\.isRemote)) { server in
            guard isCurrent() else { return }
            let call = MCPCalls.authStatus(url: server.target, name: server.name)
            let status = try? await s.perform(call)
            statuses[server.name] = status?["isLoggedIn"]?.bool
        }
        let (keys, views) = await (secrets, domains)
        guard isCurrent() else { return }
        // An unreachable server does not imply logout.
        oauth.merge(statuses) { _, new in new }
        if let keys { secretKeys = Set((keys.array ?? []).compactMap { $0["key"]?.string }) }
        if let views {
            var byServer: [String: [ViewDomain]] = [:]
            for d in views.array ?? [] {
                guard let name = d["serverName"]?.string, let path = d["projectPath"]?.string else { continue }
                byServer[name, default: []].append((path, d["origins"]?.array?.compactMap(\.string) ?? []))
            }
            viewDomains = byServer
        }
    }

    /// MCPSettingsSection.tsx:1111.
    func test(_ name: String, _ s: ServerSettingsStore) async {
        testing.insert(name)
        tests[name] = nil
        defer { testing.remove(name) }
        do {
            tests[name] = MCPTestOutcome(try await s.performResult(MCPCalls.test(name: name)))
        } catch {
            tests[name] = .failed(error.localizedDescription, oauth: false)
        }
    }

    /// The server OAuth flow: the provider redirects back to this server's own origin, which the
    /// phone already reaches (mcpOauthService.ts:1293). `open` shows the page and reports when the
    /// user closes it, which cancels the sign-in.
    func signIn(_ server: MCPServer, _ s: ServerSettingsStore,
                open: (URL, @escaping @MainActor () -> Void) -> Void, close: () -> Void) async {
        let flowId = UUID().uuidString
        var closedByUser = false
        actionError = nil
        do {
            let start = try await s.perform(MCPCalls.startServerFlow(name: server.name, flowId: flowId, pending: nil))
            guard let url = start["data"]?["authorizeUrl"]?.string.flatMap(URL.init(string:)) else { throw APIError.decoding }
            open(url) {
                closedByUser = true
                Task { _ = try? await s.perform(MCPCalls.cancelServerFlow(flowId)) }
            }
            try await s.waitForSignIn(MCPCalls.waitForServerFlow(flowId)) {
                let status = try? await s.perform(MCPCalls.authStatus(url: server.target, name: server.name))
                return status?["isLoggedIn"]?.bool == true
            }
            close()
            await reload(s)
            await test(server.name, s)
        } catch {
            close()
            if !closedByUser, !APIClient.isCancellation(error) { actionError = error.localizedDescription }
            _ = try? await s.perform(MCPCalls.cancelServerFlow(flowId))
        }
    }

    /// Runs a Result write, then re-lists; the web refreshes after each.
    func run(_ call: SettingsCall, _ s: ServerSettingsStore) async -> Bool {
        do {
            _ = try await s.perform(call)
            actionError = nil
            await reload(s)
            return true
        } catch {
            actionError = error.localizedDescription
            return false
        }
    }

    func server(_ name: String) -> MCPServer? { servers.first { $0.name == name } }

    /// ToolAllowlistSection's optimistic allowlist, by server, while its save runs.
    private var pendingAllowlists: [String: [String]] = [:]
    private(set) var savingAllowlist: Set<String> = []

    /// The allowlist to show: the one being saved, else the saved one (none: every tool).
    func allowlist(_ server: MCPServer, tools: [String]) -> [String] {
        pendingAllowlists[server.name] ?? server.toolAllowlist ?? tools
    }

    /// ToolAllowlistSection: shows the write at once and refuses another until it and the reload
    /// end (the web disables the controls); a failure shows the saved list again.
    func setAllowlist(_ name: String, _ tools: [String], _ s: ServerSettingsStore) async {
        guard !savingAllowlist.contains(name) else { return }
        pendingAllowlists[name] = tools
        savingAllowlist.insert(name)
        defer {
            pendingAllowlists[name] = nil
            savingAllowlist.remove(name)
        }
        _ = await run(MCPCalls.setToolAllowlist(name, tools), s)
    }
}
