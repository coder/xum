import SwiftUI

/// Settings tab (W4): one Servers row, This iPhone (device settings) and On <server> (server
/// settings, fetched live). Detail rows push pages with loading, empty and error states.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @AppStorage(Appearance.storageKey) private var appearance = Appearance.server.rawValue
    @AppStorage(Composer.enterSendsKey) private var enterSends = false
    @Environment(\.inSidebar) private var sidebar
    @State private var stats = ServerStats()
    @AppStorage(AlertKind.finished.settingKey) private var alertFinished = true
    @AppStorage(AlertKind.needsYou.settingKey) private var alertNeedsYou = true
    @AppStorage(AlertKind.failed.settingKey) private var alertFailed = true
    @State private var query = ""

    private var searching: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty }

    var body: some View {
        Group {
            if searching { searchResults } else { settingsList }
        }
        // The web's settings search (SettingsSearchResults.tsx): results replace the nav rows
        // while the query is non-empty.
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Settings"))
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.large)
        .toolbar { ListToolbar(newChat: sidebar) }
        // Agent discovery needs a project, which a just-switched server lists a moment later.
        .task(id: "\(model.servers.currentID ?? "")|\(model.list?.projects.isEmpty ?? true)") { await loadStats() }
    }

    private var settingsList: some View {
        List {
            serverSection
            deviceSection
            serverSettingsSection
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(sidebar ? 12 : 20)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
    }

    // MARK: Search results

    private var searchContext: SettingsSearchContext {
        let experiments = model.serverSettings.config?["experiments"]?.object ?? [:]
        return SettingsSearchContext(
            experiments: Set(experiments.filter { $0.value.bool == true }.map(\.key)),
            providers: SettingsSearchContext.providers(model.providersConfig),
            customProviderIds: SettingsSearchContext.customProviderIds(model.providersConfig),
            inDemo: model.inDemo)
    }

    private var searchGroups: [(section: SettingsSearchSection, results: [SettingsSearchResult])] {
        groupSettingsSearchResults(searchSettings(buildSettingsSearchIndex(searchContext), query))
    }

    @ViewBuilder
    private var searchResults: some View {
        let groups = searchGroups
        if groups.isEmpty {
            ContentUnavailableView.search(text: query)
                .background(XumColor.surfacePrimary.ignoresSafeArea())
        } else {
            List {
                ForEach(groups, id: \.section) { group in
                    Section {
                        ForEach(group.results) { result in resultRow(result) }
                    } header: {
                        // The web's group › section caption, uppercased by the List like the web's.
                        Text("\(group.section.group.label) › \(group.section.label)")
                    }
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(sidebar ? 12 : 20)
            .scrollContentBackground(.hidden)
            .background(XumColor.surfacePrimary.ignoresSafeArea())
        }
    }

    /// A result row (SearchResultRow.tsx): the marked label, the kind tag or experiment note and
    /// the marked description. Opening it clears the query and opens the entry's page.
    private func resultRow(_ result: SettingsSearchResult) -> some View {
        let entry = result.entry
        return Button {
            open(entry)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(highlightedText(entry.label, query: query))
                        .textStyle(.rowTitle)
                        .foregroundStyle(XumColor.contentPrimary)
                    if entry.kind == .section || entry.kind == .provider {
                        Text(entry.kind == .section ? "Section" : "Provider")
                            .textStyle(.caption)
                            .foregroundStyle(XumColor.contentSecondary)
                    }
                    if entry.kind == .experiment {
                        Label("Experiment", systemImage: "flask")
                            .textStyle(.caption)
                            .foregroundStyle(XumColor.warning)
                    }
                }
                if let description = entry.description {
                    Text(highlightedText(description, query: query))
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                        .lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .surfaceListRow(minHeight: 44)
    }

    private func open(_ entry: SettingsSearchEntry) {
        query = ""
        model.settingsRowFocus = SettingsRowFocus(page: entry.section.page, anchor: entry.anchor)
        if sidebar {
            model.settingsPage = entry.section.page
        } else {
            model.settingsPath.append(entry.section.page)
        }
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
                model.sheet = .servers
            } label: {
                HStack {
                    Label {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Servers").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                            Text(Self.serversSummary(saved: model.servers.servers.count, needSignIn: needSignInCount))
                                .textStyle(.caption)
                                .foregroundStyle(XumColor.contentSecondary)
                        }
                    } icon: {
                        Image(systemName: "server.rack").foregroundStyle(XumColor.contentSecondary)
                    }
                    Spacer(minLength: 8)
                    Self.chevron
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .surfaceListRow(minHeight: 60)
        }
    }

    private var needSignInCount: Int {
        model.servers.servers.filter { model.servers.status[$0.id]?.signInReason != nil }.count
    }

    /// "4 saved · 1 needs sign-in".
    static func serversSummary(saved: Int, needSignIn: Int) -> String {
        needSignIn > 0 ? "\(saved) saved · \(needSignIn) \(needSignIn == 1 ? "needs" : "need") sign-in" : "\(saved) saved"
    }

    private var serverName: String {
        model.servers.current?.name ?? "Server"
    }

    private var enabledAlerts: Set<AlertKind> {
        Set([alertFinished ? .finished : nil, alertNeedsYou ? .needsYou : nil, alertFailed ? .failed : nil].compactMap { $0 })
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
                    if a == .server { Divider() }
                }
            } label: {
                HStack {
                    Self.rowLabel(
                        icon: "circle.lefthalf.filled",
                        title: "Appearance",
                        value: Appearance(rawValue: appearance)?.label ?? Appearance.server.label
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
            Picker(selection: $enterSends) {
                Text("⌘ Enter").tag(false)
                Text("Enter").tag(true)
            } label: {
                Label {
                    Text("Send with").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                } icon: {
                    Image(systemName: "keyboard").foregroundStyle(XumColor.contentSecondary)
                }
            }
            .pickerStyle(.menu)
            .surfaceListRow(minHeight: Self.rowHeight)
        } header: {
            SectionLabel("This \(DeviceNoun.current)")
                .textCase(nil).padding(.horizontal, -16)
        } footer: {
            SettingsFooter("On a hardware keyboard, Shift + Enter starts a new line. Control + Enter sends after the current turn.")
        }
    }

    // MARK: On <server>

    /// The web's Settings nav groups (settingsRegistry.tsx), minus the desktop-only Keybinds and
    /// Remote connection. Memory shows only while its experiment is on, as on the web.
    @ViewBuilder
    private var serverSettingsSection: some View {
        let settings = model.serverSettings
        let memoryOn = settings.loadedServerID == model.servers.currentID && settings.experiment(Experiment.memory)
        Section {
            pageLink(.serverAppearance) { Self.rowLabel(icon: "paintpalette", title: "Appearance") }
            pageLink(.terminal) { Self.rowLabel(icon: "apple.terminal", title: "Terminal & editor") }
        } header: {
            SectionLabel("On \(serverName) · General").textCase(nil).padding(.horizontal, -16)
        }
        Section {
            pageLink(.behavior) { Self.rowLabel(icon: "slider.horizontal.3", title: "Behavior") }
            pageLink(.agents) {
                Self.rowLabel(icon: "cpu", title: "Agents", value: stats.agentCount.map(String.init))
            }
            pageLink(.heartbeat) { Self.rowLabel(icon: "waveform.path.ecg", title: "Heartbeats") }
            pageLink(.instructions) { Self.rowLabel(icon: "scroll", title: "Instructions") }
            if memoryOn { pageLink(.memory) { Self.rowLabel(icon: "brain", title: "Memory") } }
        } header: {
            SectionLabel("Agents").textCase(nil).padding(.horizontal, -16)
        }
        Section {
            pageLink(.providers) {
                Self.rowLabel(icon: "key", title: "Providers", value: stats.configuredProviders.map(String.init))
            }
            pageLink(.models) {
                Self.rowLabel(icon: "square.stack.3d.up", title: "Models", value: model.modelsLoaded ? ModelName.display(model.defaultModel) : nil)
            }
            pageLink(.mcp) {
                Self.rowLabel(icon: "powerplug", title: "MCP", value: stats.mcpCount.map(String.init))
            }
            pageLink(.plugins) { Self.rowLabel(icon: "puzzlepiece.extension", title: "Plugins") }
        } header: {
            SectionLabel("Models & tools").textCase(nil).padding(.horizontal, -16)
        }
        Section {
            pageLink(.runtimes) { Self.rowLabel(icon: "shippingbox", title: "Runtimes") }
            pageLink(.sandbox) { Self.rowLabel(icon: "shield.lefthalf.filled", title: "Sandbox & limits") }
            pageLink(.projectTrust) { Self.rowLabel(icon: "checkmark.shield", title: "Project trust") }
            pageLink(.secrets) { Self.rowLabel(icon: "lock", title: "Secrets") }
            // The demo has no sessions or network address to manage.
            if !model.inDemo {
                pageLink(.serverAccess) {
                    Self.rowLabel(icon: "shield", title: "Server access", value: stats.sessionCount.map { "\($0) sessions" })
                }
            }
        } header: {
            SectionLabel("Workspaces & security").textCase(nil).padding(.horizontal, -16)
        }
        Section {
            pageLink(.experiments) { Self.rowLabel(icon: "flask", title: "Experiments") }
            pageLink(.backup) { Self.rowLabel(icon: "archivebox", title: "Backup") }
        } header: {
            SectionLabel("Advanced").textCase(nil).padding(.horizontal, -16)
        } footer: {
            Text("Read from \(serverName). Xum for iOS v\(Self.appVersion).")
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary)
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
        // The groups read experiments (Memory) from the server's config.
        if model.serverSettings.loadedServerID != model.servers.currentID { await model.serverSettings.load(serverID: model.servers.currentID) }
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
    case agents, providers, models, mcp, serverAccess, notifications
    case serverAppearance, terminal, behavior, heartbeat, instructions, memory
    case runtimes, sandbox, projectTrust, secrets, experiments, backup, plugins

    var view: some View { ServerScopedPage { content } }

    @ViewBuilder private var content: some View {
        switch self {
        case .serverAppearance: ServerAppearanceSettingsView().settingsAnchorScope(.serverAppearance)
        case .terminal: TerminalEditorSettingsView().settingsAnchorScope(.terminal)
        case .behavior: BehaviorSettingsView().settingsAnchorScope(.behavior)
        case .heartbeat: HeartbeatSettingsView().settingsAnchorScope(.heartbeat)
        case .instructions: InstructionsSettingsView().settingsAnchorScope(.instructions)
        case .memory: MemorySettingsView().settingsAnchorScope(.memory)
        case .agents: AgentsSettingsView().settingsAnchorScope(.agents)
        case .runtimes: RuntimesSettingsView().settingsAnchorScope(.runtimes)
        case .sandbox: SandboxSettingsView().settingsAnchorScope(.sandbox)
        case .projectTrust: ProjectTrustSettingsView().settingsAnchorScope(.projectTrust)
        case .secrets: SecretsSettingsView().settingsAnchorScope(.secrets)
        case .experiments: ExperimentsSettingsView().settingsAnchorScope(.experiments)
        case .backup: BackupSettingsView().settingsAnchorScope(.backup)
        case .plugins: PluginsSettingsView().settingsAnchorScope(.plugins)
        case .providers: ProvidersSettingsView().settingsAnchorScope(.providers)
        case .models: ModelsSettingsView().settingsAnchorScope(.models)
        case .mcp: MCPSettingsView().settingsAnchorScope(.mcp)
        case .serverAccess: CurrentServerAccessView().settingsAnchorScope(.serverAccess)
        case .notifications: NotificationSettingsView().settingsAnchorScope(.notifications)
        }
    }
}

/// A page reads and writes the current server, so each server gets its own page: a switch drops
/// the previous server's lists, errors and pending work and loads the new one.
private struct ServerScopedPage<Content: View>: View {
    @Environment(AppModel.self) private var model
    @ViewBuilder let content: Content

    var body: some View { content.id(model.servers.currentID) }
}
