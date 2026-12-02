import SwiftUI

/// Settings tab (docs/03 §15): server card, This iPhone (device settings) and On <server>
/// (server settings, fetched live). Detail rows push simple lists.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @AppStorage("xum.appearance") private var appearance = Appearance.system.rawValue
    @Environment(\.inSidebar) private var sidebar
    @State private var stats = ServerStats()
    @AppStorage(AlertKind.finished.settingKey) private var alertFinished = true
    @AppStorage(AlertKind.needsYou.settingKey) private var alertNeedsYou = true
    @AppStorage(AlertKind.failed.settingKey) private var alertFailed = true

    var body: some View {
        List {
            serverSection
            deviceSection
            serverSettingsSection
            Section {
            } footer: {
                Text("Xum for iOS · v\(Self.appVersion)")
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
                    .frame(maxWidth: .infinity, alignment: .center)
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(sidebar ? 12 : 20)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(sidebar ? .large : .automatic)
        // Agent discovery needs a project, which a just-switched server lists a moment later.
        .task(id: "\(model.servers.currentID ?? "")|\(model.list?.projects.isEmpty ?? true)") { await loadStats() }
    }

    static var appVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0"
    }

    /// The design's settings row (`k-row`): a `content-secondary` symbol, a `rowTitle` label and
    /// an optional trailing value.
    static func rowLabel(icon: String, title: String, value: String? = nil) -> some View {
        LabeledContent {
            if let value {
                Text(value)
                    .textStyle(.rowTitle, size: 15)
                    .foregroundStyle(XumColor.contentSecondary)
                    .lineLimit(1)
            }
        } label: {
            Label {
                Text(title)
                    .textStyle(.rowTitle)
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
            } icon: {
                Image(systemName: icon)
                    .foregroundStyle(XumColor.contentSecondary)
            }
        }
    }

    private static let rowHeight: CGFloat = 50

    private static var chevron: some View {
        Image(systemName: "chevron.right")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(XumColor.contentSecondary)
    }

    // MARK: Server

    private var serverSection: some View {
        Section {
            Button {
                if let id = model.servers.currentID, model.servers.reachability[id] == .unauthorized {
                    model.sheet = .signIn(serverID: id)
                } else {
                    model.sheet = .servers
                }
            } label: {
                HStack(spacing: XumMetrics.space12) {
                    LetterTile(serverName, size: 44)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(serverName)
                            .textStyle(.rowTitle)
                            .foregroundStyle(XumColor.contentPrimary)
                        reachabilityLine
                    }
                    Spacer(minLength: 8)
                    Self.chevron
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .surfaceListRow(minHeight: 68)
            Button {
                model.sheet = .servers
            } label: {
                HStack {
                    Self.rowLabel(icon: "server.rack", title: "All Servers", value: "\(model.servers.servers.count)")
                    Self.chevron
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .surfaceListRow(minHeight: Self.rowHeight)
        }
    }

    private var serverName: String {
        model.servers.current?.name ?? "Server"
    }

    private var enabledAlerts: Set<AlertKind> {
        Set([alertFinished ? .finished : nil, alertNeedsYou ? .needsYou : nil, alertFailed ? .failed : nil].compactMap { $0 })
    }

    @ViewBuilder
    private var reachabilityLine: some View {
        let state = model.servers.currentID.flatMap { model.servers.reachability[$0] } ?? .unknown
        HStack(spacing: 6) {
            switch state {
            case .online(let ms, let version):
                StatusDot(color: XumColor.success)
                Text("Connected · \(version) · \(ms) ms")
            case .checking:
                StatusDot(color: XumColor.contentSecondary)
                Text("Checking…")
            case .unauthorized:
                StatusDot(color: XumColor.warning)
                Text("Sign-in required · Tap to sign in")
            case .offline:
                StatusDot(color: XumColor.destructive)
                Text("Offline")
            case .unknown:
                StatusDot(color: XumColor.contentSecondary)
                Text("Not checked")
            }
        }
        .textStyle(.meta)
        .foregroundStyle(XumColor.contentSecondary)
    }

    // MARK: This iPhone

    private var deviceSection: some View {
        Section {
            Menu {
                ForEach(Appearance.allCases, id: \.self) { a in
                    Button {
                        appearance = a.rawValue
                    } label: {
                        if a.rawValue == appearance { Label(a.label, systemImage: "checkmark") } else { Text(a.label) }
                    }
                }
            } label: {
                HStack {
                    Self.rowLabel(
                        icon: "circle.lefthalf.filled",
                        title: "Appearance",
                        value: Appearance(rawValue: appearance)?.label ?? Appearance.system.label
                    )
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(XumColor.contentSecondary)
                }
                .contentShape(Rectangle())
            }
            .surfaceListRow(minHeight: Self.rowHeight)
            pageLink(.notifications) {
                Self.rowLabel(icon: "bell", title: "Notifications", value: sidebar ? nil : NotificationSettingsView.summary(
                    enabledAlerts, authorization: LocalNotifications.shared.authorization))
            }
        } header: {
            SectionLabel("This iPhone").textCase(nil).padding(.horizontal, -16)
        }
    }

    // MARK: On <server>

    private var serverSettingsSection: some View {
        Section {
            pageLink(.agents) {
                Self.rowLabel(icon: "cpu", title: "Agents", value: stats.agentCount.map(String.init))
            }
            pageLink(.providers) {
                Self.rowLabel(icon: "key", title: "Providers", value: stats.configuredProviders.map(String.init))
            }
            pageLink(.models) {
                Self.rowLabel(icon: "square.stack.3d.up", title: "Models", value: ModelName.display(model.defaultModel))
            }
            pageLink(.mcp) {
                Self.rowLabel(icon: "powerplug", title: "MCP Servers", value: stats.mcpCount.map(String.init))
            }
            pageLink(.secrets) {
                Self.rowLabel(icon: "lock", title: "Secrets")
            }
            pageLink(.serverAccess) {
                Self.rowLabel(icon: "checkmark.shield", title: "Server Access", value: stats.sessionCount.map { "\($0) sessions" })
            }
        } header: {
            SectionLabel("On \(serverName)").textCase(nil).padding(.horizontal, -16)
        }
    }

    /// iPhone pushes the page; in the Duo sidebar the page opens in the detail column instead.
    @ViewBuilder
    private func pageLink<L: View>(_ page: SettingsPage, @ViewBuilder label: () -> L) -> some View {
        if sidebar {
            Button { model.settingsPage = page } label: {
                HStack {
                    label()
                    Self.chevron
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            // The web marks the open page with `surface-quaternary` at 50%.
            .surfaceListRow(
                minHeight: Self.rowHeight,
                background: model.settingsPage == page ? XumColor.surfaceQuaternary.opacity(0.5) : XumColor.surfaceSecondary
            )
        } else {
            NavigationLink { page.view } label: { label() }
                .surfaceListRow(minHeight: Self.rowHeight)
        }
    }

    // MARK: Server counts

    private func loadStats() async {
        guard let client = model.servers.currentClient else { return }
        stats = ServerStats()
        let discovery = try? Self.agentDiscovery(model)
        async let agents = Self.loadAgents(client, discovery)
        async let providers = Self.loadConfiguredProviders(client)
        async let mcp = Self.loadMCPServers(client)
        async let sessions = Self.loadSessions(client)
        let (a, p, m, s) = await (agents, providers, mcp, sessions)
        stats = ServerStats(agentCount: a, configuredProviders: p?.configured, mcpCount: m, sessionCount: s)
    }

    static func loadAgents(_ client: APIClient, _ discovery: JSONValue?) async -> Int? {
        guard let discovery, let res = try? await client.call("agents/list", discovery) else { return nil }
        return res.array?.count
    }

    /// `agents/list` discovers from a project or workspace; built-in agents come with any project.
    static func agentDiscovery(_ model: AppModel) throws -> JSONValue {
        guard let path = model.list?.projects.first?.path else { throw APIError.rejected("No project on this server") }
        return ["projectPath": .string(path)]
    }

    /// `providers/getConfig` shape is lenient: an object keyed by provider or a plain array.
    static func loadConfiguredProviders(_ client: APIClient) async -> (configured: Int, total: Int)? {
        guard let res = try? await client.call("providers/getConfig") else { return nil }
        if let obj = res.object {
            let configured = obj.values.filter { $0["isConfigured"]?.bool == true }.count
            return (configured, obj.count)
        }
        if let a = res.array {
            return (a.filter { $0["isConfigured"]?.bool == true }.count, a.count)
        }
        return nil
    }

    static func loadMCPServers(_ client: APIClient) async -> Int? {
        guard let res = try? await client.call("mcp/list", .object([:])) else { return nil }
        if let a = res.array { return a.count }
        return res.object?.count
    }

    static func loadSessions(_ client: APIClient) async -> Int? {
        guard let res = try? await client.call("serverAuth/listSessions") else { return nil }
        if let a = res.array { return a.count }
        return res["sessions"]?.array?.count
    }
}

private struct ServerStats {
    var agentCount: Int?
    var configuredProviders: Int?
    var mcpCount: Int?
    var sessionCount: Int?
}

/// Settings detail pages, shared by the iPhone push and the Duo detail column.
enum SettingsPage: Hashable {
    case agents, providers, models, mcp, secrets, serverAccess, notifications

    @ViewBuilder var view: some View {
        switch self {
        case .agents: AgentListDetail()
        case .providers: ProviderListDetail()
        case .models: ModelListDetail()
        case .mcp: MCPListDetail()
        case .secrets: SecretsDetail()
        case .serverAccess: ServerAccessDetail()
        case .notifications: NotificationSettingsView()
        }
    }
}
