import SwiftUI

/// The detail pages behind the On <server> settings rows. Each loads from the current server
/// and has a loading state, an empty state and an error state with Try Again.

/// A detail list loaded from the current server; reloads when the server changes.
struct ServerDetailList<Item: Identifiable, Row: View>: View {
    @Environment(AppModel.self) private var model
    let title: String
    let emptyTitle: String
    let systemImage: String
    let load: (APIClient) async throws -> [Item]
    @ViewBuilder let row: (Item) -> Row
    @State private var state: Phase = .loading

    enum Phase { case loading, loaded([Item]), failed(String) }

    var body: some View {
        Group {
            switch state {
            case .loading:
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let message):
                ContentUnavailableView {
                    Label("Couldn't load \(title)", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(message)
                } actions: {
                    Button("Try Again") { Task { await reload() } }
                }
            case .loaded(let items) where items.isEmpty:
                ContentUnavailableView(emptyTitle, systemImage: systemImage)
            case .loaded(let items):
                List {
                    ForEach(items) { row($0).surfaceListRow(minHeight: 50) }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .refreshable { await reload() }
            }
        }
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        // Keyed by server: switching servers while this page is open loads the new one's list.
        .task(id: model.servers.currentID) { await reload() }
    }

    private func reload() async {
        state = .loading
        guard let client = model.servers.currentClient else { state = .failed("No server"); return }
        do { state = .loaded(try await load(client)) } catch { state = .failed(error.localizedDescription) }
    }
}

private struct NamedItem: Identifiable {
    var id: String
    var name: String
    var detail: String?
    var ok: Bool?
}

struct AgentListDetail: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        ServerDetailList(title: "Agents", emptyTitle: "No agents", systemImage: "cpu") { client in
            let res = try await client.call("agents/list", try SettingsView.agentDiscovery(model))
            return (res.array ?? []).compactMap { item -> NamedItem? in
                guard let id = item["id"]?.string else { return nil }
                return NamedItem(id: id, name: item["name"]?.string ?? item["title"]?.string ?? id, detail: id)
            }
        } row: { agent in
            VStack(alignment: .leading, spacing: 2) {
                Text(agent.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Text(agent.detail ?? "").textStyle(.code, size: 12).foregroundStyle(XumColor.contentSecondary)
            }
        }
    }
}

struct ProviderListDetail: View {
    var body: some View {
        ServerDetailList(title: "Providers", emptyTitle: "No providers", systemImage: "key") { client in
            let res = try await client.call("providers/getConfig")
            if let obj = res.object {
                return obj.map { NamedItem(id: $0.key, name: $0.key, ok: $0.value["isConfigured"]?.bool == true) }.sorted { $0.name < $1.name }
            }
            return (res.array ?? []).compactMap { item in
                (item["name"]?.string ?? item["id"]?.string).map { NamedItem(id: $0, name: $0, ok: item["isConfigured"]?.bool == true) }
            }
        } row: { provider in
            HStack(spacing: 12) {
                Text(provider.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Spacer(minLength: 8)
                if provider.ok == true {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(XumColor.success)
                        .accessibilityLabel("Configured")
                } else {
                    Text("Not configured").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
            }
        }
    }
}

struct ModelListDetail: View {
    @Environment(AppModel.self) private var model
    @State private var failed = false

    var body: some View {
        Group {
            if model.modelsLoaded {
                List {
                    row("Default", value: ModelName.display(model.defaultModel))
                    row("Provider", value: ModelName.provider(model.defaultModel))
                    row("Thinking", value: model.defaultThinking.label)
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
            } else if failed {
                ContentUnavailableView {
                    Label("Couldn't load Models", systemImage: "exclamationmark.triangle")
                } actions: {
                    Button("Try Again") { Task { await load() } }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Models")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: model.servers.currentID) { if !model.modelsLoaded { await load() } }
    }

    private func load() async {
        failed = false
        failed = !(await model.loadModels())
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
    var body: some View {
        ServerDetailList(title: "MCP Servers", emptyTitle: "No MCP servers", systemImage: "powerplug") { client in
            let res = try await client.call("mcp/list", .object([:]))
            if let obj = res.object { return obj.keys.sorted().map { NamedItem(id: $0, name: $0) } }
            return (res.array ?? []).compactMap { ($0["name"]?.string ?? $0["id"]?.string).map { NamedItem(id: $0, name: $0) } }
        } row: { server in
            Text(server.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
        }
    }
}
