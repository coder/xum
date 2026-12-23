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

    private var searching: Bool { !query.trimmed.isEmpty }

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
        .task(id: [model.servers.currentID, model.list?.projects.first?.path]) { await loadStats() }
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
        let experiments = model.serverConfig?["experiments"]?.object ?? [:]
        return SettingsSearchContext(
            experiments: Set(experiments.filter { $0.value.bool == true }.map(\.key)),
            providersConfig: model.providersConfig,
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
                Text(highlightedText(entry.description, query: query))
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
                    .lineLimit(2)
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

    private var serverSettingsSection: some View {
        let sections = SettingsSearchSection.all.filter(searchContext.visible)
        return ForEach(SettingsSearchGroup.allCases, id: \.self) { group in
            Section {
                ForEach(sections.filter { $0.group == group }) { section in
                    pageLink(section.page) {
                        Self.rowLabel(icon: section.icon, title: section.label, value: summary(section.page))
                    }
                }
            } header: {
                SectionLabel(group == .general ? "On \(serverName) · \(group.label)" : group.label)
                    .textCase(nil).padding(.horizontal, -16)
            } footer: {
                if group == .advanced {
                    Text("Read from \(serverName). Xum for iOS v\(Self.appVersion).")
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                }
            }
        }
    }

    private func summary(_ page: SettingsPage) -> String? {
        switch page {
        case .agents: return stats.agentCount.map(String.init)
        case .providers:
            let config = model.providersConfig
            let providers = config?.object.map { Array($0.values) } ?? config?.array
            return providers.map { String($0.filter { $0["isConfigured"]?.bool == true }.count) }
        case .models: return model.modelsLoaded ? ModelName.display(model.defaultModel) : nil
        case .mcp: return stats.mcpCount.map(String.init)
        case .serverAccess: return stats.sessionCount.map { "\($0) sessions" }
        default: return nil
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
            NavigationLink(value: page, label: label)
                .surfaceListRow(minHeight: Self.rowHeight)
        }
    }

    // MARK: Server counts

    private func loadStats() async {
        stats = ServerStats()
        guard let client = model.servers.currentClient else { return }
        let server = model.servers.currentID
        if model.serverConfig == nil { await model.serverSettings.load(serverID: server) }
        guard !Task.isCancelled, model.servers.currentID == server else { return }
        async let mcp = try? client.call(MCPCalls.list.procedure, MCPCalls.list.body)
        async let sessions = try? client.serverSessions()
        var agents: Int?
        if let discovery = try? Self.agentDiscovery(model) {
            agents = await AgentChoices.load(client, discovery: discovery)?.count
        }
        let (servers, auth) = await (mcp, sessions)
        guard !Task.isCancelled, model.servers.currentID == server else { return }
        stats = ServerStats(agentCount: agents, mcpCount: servers?.array?.count ?? servers?.object?.count,
                            sessionCount: auth?.count)
    }

    /// `agents/list` discovers from a project or workspace; built-in agents come with any project.
    static func agentDiscovery(_ model: AppModel) throws -> JSONValue {
        guard let path = model.list?.projects.first?.path else { throw APIError.rejected("No project on this server") }
        return ["projectPath": .string(path)]
    }
}

private struct ServerStats {
    var agentCount: Int?
    var mcpCount: Int?
    var sessionCount: Int?
}

/// Settings detail pages, shared by the iPhone push and the Duo detail column.
enum SettingsPage: String, CaseIterable {
    // Raw values are web section IDs for server pages, reused by search results.
    case serverAppearance = "general", terminal, behavior, agents = "tasks", heartbeat, instructions, memory
    case providers, models, mcp, plugins, runtimes, sandbox, projectTrust = "security", secrets
    case serverAccess = "server-access", experiments, backup, notifications

    var view: some View { SettingsPageView(page: self) }
}

/// Switching servers drops the old page's pending work. Search focus belongs only to its target page.
private struct SettingsPageView: View {
    let page: SettingsPage
    @Environment(AppModel.self) private var model

    var body: some View {
        content
            .environment(\.settingsFocus, model.settingsRowFocus?.page == page ? model.settingsRowFocus : nil)
            .onDisappear {
                if model.settingsRowFocus?.page == page { model.settingsRowFocus = nil }
            }
            .id(model.servers.currentID)
    }

    @ViewBuilder private var content: some View {
        switch page {
        case .serverAppearance: ServerAppearanceSettingsView()
        case .terminal: TerminalEditorSettingsView()
        case .behavior: BehaviorSettingsView()
        case .heartbeat: HeartbeatSettingsView()
        case .instructions: InstructionsSettingsView()
        case .memory: MemorySettingsView()
        case .agents: AgentsSettingsView()
        case .runtimes: RuntimesSettingsView()
        case .sandbox: SandboxSettingsView()
        case .projectTrust: ProjectTrustSettingsView()
        case .secrets: SecretsSettingsView()
        case .experiments: ExperimentsSettingsView()
        case .backup: BackupSettingsView()
        case .plugins: PluginsSettingsView()
        case .providers: ProvidersSettingsView()
        case .models: ModelsSettingsView()
        case .mcp: MCPSettingsView()
        case .serverAccess: CurrentServerAccessView()
        case .notifications: NotificationSettingsView()
        }
    }
}
