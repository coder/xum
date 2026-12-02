import SwiftUI

/// Simple detail lists behind the On <server> settings rows. Each calls the server once and
/// renders a lenient list; failures show an empty state instead of an error.

struct AgentListDetail: View {
    @Environment(AppModel.self) private var model
    @State private var agents: [(id: String, name: String)] = []
    @State private var failed = false

    var body: some View {
        List {
            if failed {
                Text("Could not load agents.").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                    .surfaceListRow(minHeight: 50)
            }
            ForEach(agents, id: \.id) { agent in
                VStack(alignment: .leading, spacing: 2) {
                    Text(agent.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                    Text(agent.id).textStyle(.code, size: 12).foregroundStyle(XumColor.contentSecondary)
                }
                .surfaceListRow(minHeight: 50)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Agents")
        .navigationBarTitleDisplayMode(.inline)
        // Keyed by server: switching servers while this page is open loads the new one's list.
        .task(id: model.servers.currentID) {
            agents = []
            failed = false
            guard let client = model.servers.currentClient else { return }
            do {
                let res = try await client.call("agents/list", try SettingsView.agentDiscovery(model))
                agents = (res.array ?? []).compactMap { item in
                    guard let id = item["id"]?.string else { return nil }
                    return (id, item["name"]?.string ?? item["title"]?.string ?? id)
                }
            } catch { failed = true }
        }
    }
}

struct ProviderListDetail: View {
    @Environment(AppModel.self) private var model
    @State private var providers: [(name: String, configured: Bool)] = []
    @State private var failed = false

    var body: some View {
        List {
            if failed {
                Text("Could not load providers.").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                    .surfaceListRow(minHeight: 50)
            }
            ForEach(providers, id: \.name) { provider in
                HStack(spacing: 12) {
                    Text(provider.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                    Spacer(minLength: 8)
                    if provider.configured {
                        Image(systemName: "checkmark.circle.fill").foregroundStyle(XumColor.success)
                            .accessibilityLabel("Configured")
                    } else {
                        Text("Not configured").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                }
                .surfaceListRow(minHeight: 50)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Providers")
        .navigationBarTitleDisplayMode(.inline)
        // Keyed by server: switching servers while this page is open loads the new one's list.
        .task(id: model.servers.currentID) {
            providers = []
            failed = false
            guard let client = model.servers.currentClient else { return }
            do {
                let res = try await client.call("providers/getConfig")
                if let obj = res.object {
                    providers = obj.map { ($0.key, $0.value["isConfigured"]?.bool == true) }.sorted { $0.name < $1.name }
                } else if let a = res.array {
                    providers = a.compactMap { item in
                        guard let name = item["name"]?.string ?? item["id"]?.string else { return nil }
                        return (name, item["isConfigured"]?.bool == true)
                    }
                }
            } catch { failed = true }
        }
    }
}

struct ModelListDetail: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            row("Default", value: ModelName.display(model.defaultModel))
            row("Provider", value: ModelName.provider(model.defaultModel))
            row("Thinking", value: model.defaultThinking.label)
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Models")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func row(_ title: String, value: String) -> some View {
        HStack(spacing: 12) {
            Text(title).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
            Spacer(minLength: 8)
            Text(value).textStyle(.code, size: 14).foregroundStyle(XumColor.contentSecondary)
        }
        .surfaceListRow(minHeight: 50)
    }
}

struct MCPListDetail: View {
    @Environment(AppModel.self) private var model
    @State private var servers: [String] = []
    @State private var failed = false

    var body: some View {
        List {
            if failed {
                Text("Could not load MCP servers.").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                    .surfaceListRow(minHeight: 50)
            }
            ForEach(servers, id: \.self) { name in
                Text(name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary).surfaceListRow(minHeight: 50)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("MCP Servers")
        .navigationBarTitleDisplayMode(.inline)
        // Keyed by server: switching servers while this page is open loads the new one's list.
        .task(id: model.servers.currentID) {
            servers = []
            failed = false
            guard let client = model.servers.currentClient else { return }
            do {
                let res = try await client.call("mcp/list", .object([:]))
                if let obj = res.object {
                    servers = obj.keys.sorted()
                } else if let a = res.array {
                    servers = a.compactMap { $0["name"]?.string ?? $0["id"]?.string }
                }
            } catch { failed = true }
        }
    }
}

struct SecretsDetail: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        EmptyStateView(
            "Secrets",
            systemImage: "lock.fill",
            description: "Secrets live on \(model.servers.current?.name ?? "the server"). Manage them from the desktop settings."
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Secrets")
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct ServerAccessDetail: View {
    @Environment(AppModel.self) private var model
    @State private var sessions: [ServerSession] = []
    @State private var listen: String?
    @State private var lan: Bool?
    @State private var failed = false
    @State private var revokeError: String?

    struct ServerSession: Identifiable {
        let id: String
        let label: String
        let lastUsed: Date
        let isCurrent: Bool
    }

    private var serverName: String { model.servers.current?.name ?? "the server" }

    var body: some View {
        List {
            Section {
            } footer: {
                Text("Phones and browsers you pair can steer agents on \(serverName). Revoke one to sign it out.")
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentSecondary)
                    .textCase(nil)
            }
            Section {
                thisDeviceRow
                ForEach(sessions.filter { !$0.isCurrent }) { session in
                    sessionRow(session)
                }
                if failed {
                    Text("Could not load sessions.").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                        .listRowBackground(XumColor.surfaceSecondary)
                }
                if let revokeError {
                    Text(revokeError).textStyle(.callout).foregroundStyle(XumColor.destructive)
                        .listRowBackground(XumColor.surfaceSecondary)
                }
            } header: {
                SectionLabel("Sessions · \(sessions.filter { !$0.isCurrent }.count + 1)").textCase(nil).padding(.horizontal, -16)
            }
            Section {
                LabeledContent("Listen on") {
                    Text(listen ?? "…").textStyle(.code, size: 14).foregroundStyle(XumColor.contentSecondary)
                }
                .listRowBackground(XumColor.surfaceSecondary)
                LabeledContent("Allow LAN connections") {
                    Text(lan.map { $0 ? "On" : "Off" } ?? "…").foregroundStyle(XumColor.contentSecondary)
                }
                .listRowBackground(XumColor.surfaceSecondary)
            } header: {
                SectionLabel("Network").textCase(nil).padding(.horizontal, -16)
            } footer: {
                Text("Change the bind address in Xum on the computer.").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Server Access")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                // Per-device pairing codes are not on the server yet (design docs/07): the button
                // stays visible but disabled until that endpoint exists.
                Button {} label: { Label("Pair Device", systemImage: "qrcode") }
                    .disabled(true)
            }
        }
        .task(id: model.servers.currentID) { await load() }
    }

    private var thisDeviceRow: some View {
        HStack(spacing: 12) {
            IconTile(systemImage: "iphone")
            VStack(alignment: .leading, spacing: 2) {
                Text(UIDevice.current.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Text("This device · access token").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
            Spacer(minLength: 8)
            StatusDot(color: XumColor.success)
            Text("Now").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
        }
        .surfaceListRow(minHeight: 60)
    }

    private func sessionRow(_ session: ServerSession) -> some View {
        HStack(spacing: 12) {
            IconTile(systemImage: "globe")
            VStack(alignment: .leading, spacing: 2) {
                Text(session.label).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                Text("last used \(RelativeTime.short(session.lastUsed))").textStyle(.code, size: 12).foregroundStyle(XumColor.contentSecondary)
            }
            Spacer(minLength: 8)
            Button { Task { await revoke(session) } } label: {
                Text("Revoke").textStyle(.caption).foregroundStyle(XumColor.destructive)
            }
            .outlineActionStyle(minHeight: 32)
        }
        .surfaceListRow(minHeight: 60)
    }

    private func load() async {
        sessions = []
        listen = nil
        lan = nil
        failed = false
        guard let client = model.servers.currentClient else { return }
        if let res = try? await client.call("serverAuth/listSessions") {
            sessions = (res.array ?? []).compactMap { item in
                guard let id = item["id"]?.string else { return nil }
                let ms = item["lastUsedAtMs"]?.double ?? 0
                return ServerSession(
                    id: id,
                    label: item["label"]?.string ?? "Browser",
                    lastUsed: Date(timeIntervalSince1970: ms / 1000),
                    isCurrent: item["isCurrent"]?.bool ?? false
                )
            }
        } else {
            failed = true
        }
        if let status = try? await client.call("server/getApiServerStatus") {
            let host = status["bindHost"]?.string
            let port = status["port"]?.double.map { String(Int($0)) } ?? ""
            let lanURL = status["networkBaseUrls"]?.array?.first?.string.flatMap(URL.init(string:))
            listen = lanURL.map { "\($0.host() ?? ""):\(port)" } ?? host.map { "\($0):\(port)" }
            lan = host.map { $0 != "127.0.0.1" && $0 != "localhost" && $0 != "::1" }
        }
    }

    private func revoke(_ session: ServerSession) async {
        guard let client = model.servers.currentClient else { return }
        // The row goes only once the server confirms: a revoke that failed must not look done.
        do {
            let r = try await client.call("serverAuth/revokeSession", ["sessionId": .string(session.id)])
            revokeError = nil
            if r["removed"]?.bool == true {
                sessions.removeAll { $0.id == session.id }
            } else {
                await load()
            }
        } catch {
            revokeError = "Could not revoke \(session.label): \(error.localizedDescription)"
        }
    }
}
