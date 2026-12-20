import SwiftUI
import Observation

enum AppSheet: Identifiable, Hashable {
    case scanner
    /// The Servers sheet; its stack starts at `AppModel.serversPath`.
    case servers
    case newChat(projectPath: String?)
    /// Sign-in for one server, opened from its page or the server menu.
    case signIn(serverID: String)
    case archived
    case projects
    /// The current server's analytics dashboard.
    case analytics

    var id: String {
        switch self {
        case .scanner: "scanner"
        case .servers: "servers"
        case .newChat: "new"
        case .signIn(let id): "signin-\(id)"
        case .archived: "archived"
        case .projects: "projects"
        case .analytics: "analytics"
        }
    }
}

/// Screens pushed inside the server flows' stacks: Welcome, the Servers sheet (docs/01 §7.5),
/// sign-in in place of Workspaces, and the sign-in sheet.
enum ServersRoute: Hashable {
    /// Add Server with the field filled (a pasted link, a Found nearby row, a scanned address).
    case add(prefill: String?, bonjourName: String?)
    case detail(serverID: String, updatesOnly: Bool = false)
    case access(serverID: String)
    case share(serverID: String)
    case addAddress(serverID: String)
    case signIn(SignInTarget)
    case github(SignInTarget)
    case token(SignInTarget)
    /// "Connect with Coder", or a Coder sign-in again for a server added that way.
    case coder(CoderFlowStart)

    var isGitHub: Bool { if case .github = self { true } else { false } }

    var serverID: String? {
        switch self {
        case .add: nil
        case .detail(let id, _), .access(let id), .share(let id), .addAddress(let id): id
        case .signIn(let t), .github(let t), .token(let t): t.serverID
        case .coder(.new): nil
        case .coder(.reauth(let id)): id
        }
    }
}

/// The stack a server screen was pushed into.
enum ServersStack: Hashable { case welcome, servers, signIn, signInSheet }

/// What a sign-in screen signs in to: a saved server, or one being added (no record yet).
struct SignInTarget: Hashable, Sendable {
    var name: String
    var address: ServerAddress
    var version: String?
    /// nil while adding: the record is created only when sign-in succeeds.
    var serverID: String?
    var bonjourName: String?
    /// nil: the server's options could not be read.
    var offersGitHub: Bool?
    var reason: SignInReason?
    /// A link's token the server rejected, shown in the token form's error state.
    var rejectedToken: String?
    var credentialKind: CredentialKind?

    var url: URL { address.url }
}

enum AppTab: Hashable { case workspaces, inbox, settings, search }

/// App-wide state: saved servers, the live store of the current server, and navigation.
@Observable
final class AppModel {
    let servers: ServerStore
    /// The current server's `config.getConfig`, shared by the Settings pages.
    @ObservationIgnored private(set) lazy var serverSettings = ServerSettingsStore(call: { [weak self] procedure, body in
        guard let client = self?.servers.currentClient else { throw APIError.rejected("No server") }
        return try await client.call(procedure, body)
    }, callResult: { [weak self] procedure, body in
        guard let client = self?.servers.currentClient else { throw APIError.rejected("No server") }
        return try await WorkspaceActions(client: client).callResult(procedure, body)
    }, currentServerID: { [weak self] in self?.servers.currentID }, onProvidersLoaded: { [weak self] in self?.providersChanged($0) })
    private(set) var list: WorkspaceListStore?
    private var chatStores: [String: ChatStore] = [:]
    /// The new-chat composer's creation draft, per server: each server holds its own record, and
    /// a switch shows only the current one's (a draft on server A never shows for server B).
    private var creationDrafts: [String: CreationDraftStore] = [:]
    /// The current server's creation draft ("new workspace" composer), made on first use.
    func creationDraftStore() -> CreationDraftStore? {
        guard let id = servers.currentID else { return nil }
        if let s = creationDrafts[id] { return s }
        guard let client = servers.currentClient else { return nil }
        let s = CreationDraftStore(draftId: CreationDraftStore.draftId(defaults: servers.defaults, serverID: id), client: client)
        creationDrafts[id] = s
        return s
    }

    var sheet: AppSheet? {
        didSet {
            // Closing or replacing a server sheet drops the screens pushed in it, however it was
            // closed (RootView's set(nil) misses a direct assignment or an item swap).
            if oldValue == .servers, sheet != .servers { serversPath = [] }
            if case .signIn = oldValue, sheet != oldValue { signInSheetPath = [] }
        }
    }
    var tab: AppTab = .workspaces
    /// The chat on screen (set by ChatView): its alerts are not posted and its turns count as read.
    var visibleChatId: String? {
        didSet {
            if let id = visibleChatId, id != oldValue, let serverID = servers.currentID {
                servers.defaults.set(id, forKey: Self.lastWorkspaceKey(serverID))
            }
        }
    }
    var workspaceDialog: WorkspaceDialog?
    /// Compact layout: the Workspaces tab's navigation path (workspace IDs).
    var path: [String] = []
    /// Regular layout: the selected workspace beside the list.
    var selectedWorkspaceId: String?
    /// Regular layout sidebar visibility; a chat's side panel hides it only when the chat column
    /// would drop under 440 pt, and restores it when the panel closes (docs/04 §2, screen 01).
    var splitColumns: NavigationSplitViewVisibility = .all
    /// Regular layout: the Settings page shown in the detail column while the Settings tab is open.
    var settingsPage: SettingsPage? = .serverAccess
    /// Compact layout: the Settings tab's navigation path (pages pushed from search results).
    var settingsPath: [SettingsPage] = []
    /// The row a Settings search result asked for, cleared by the page scope that consumes it.
    var settingsRowFocus: SettingsRowFocus?
    /// Regular layout never shows an empty detail once the list loads: it falls back to the top row,
    /// also when the selected workspace is gone (archived or removed elsewhere).
    var shownWorkspaceId: String? {
        // Each sidebar row reads this while scrolling. Use the published order, not a fresh sort.
        if let id = selectedWorkspaceId, list?.loaded != true || list?.workspaceIds.contains(id) == true { return id }
        let first = list?.listSections.first
        return first?.items.first?.id ?? first?.tiers.first?.items.first?.id
    }

    /// Composer defaults (the server stores per-workspace settings; these seed new chats).
    var defaultModel = AppModel.initialDefaultModel
    static let initialDefaultModel = "anthropic:claude-opus-5-5"
    /// The current server's usable models (`ModelName.catalog`); the built-ins until it loads.
    private(set) var serverModels: [String] = []
    /// The current server's catalog and default have loaded. Until then `defaultModel` can still be
    /// the previous server's, which this one may not route.
    private(set) var modelsLoaded = false
    var modelChoices: [String] { serverModels.isEmpty ? ModelName.builtIn : serverModels }
    /// The current server's `providers.getConfig` from the last catalog load.
    private(set) var providersConfig: JSONValue?
    /// The current server's `config.getConfig` from the last catalog load.
    private var loadedConfig: JSONValue?
    /// The current server's config: Settings edit the shared copy, so it is the newer one once
    /// loaded for this server, and a change there applies at once (new chats, the composer).
    var serverConfig: JSONValue? {
        if serverSettings.loadedServerID == servers.currentID, let c = serverSettings.config { return c }
        return loadedConfig
    }
    private var hiddenModels: [String] { serverConfig.map(ModelSettings.hiddenModels) ?? [] }
    private var appearancePreferences: JSONValue? { serverConfig?["userPreferences"]?["appearance"] }
    var bashSummaryMode: BashSummaryMode { BashSummaryMode(preference: appearancePreferences?["bashCollapsedSummaryMode"]?.string) }
    var transcriptDensity: TranscriptDensity { TranscriptDensity(preference: appearancePreferences?["transcriptDensity"]?.string) }
    /// The web sidebar's list preferences from the current server's config.
    var listPreferences: ListPreferences { ListPreferences(config: serverConfig) }

    /// Keeps the list on `listPreferences`, whichever copy of the config changed: the connect
    /// load, a Settings edit or a change made elsewhere (`followConfig`).
    private func trackListPreferences() {
        let prefs = withObservationTracking { listPreferences } onChange: { [weak self] in
            Task { @MainActor in self?.trackListPreferences() }
        }
        list?.preferences = prefs
    }

    /// The web's notify-on-response for one workspace (WorkspaceMenuBar.tsx): off unless set true.
    func notifyOnResponse(_ workspaceId: String) -> Bool {
        NotifyPreferences.workspaceEnabled(serverConfig, workspaceId)
    }

    /// The project scope's auto-enable for new workspaces (WorkspaceMenuBar's bell popover).
    func notifyAutoEnable(_ scope: String) -> Bool {
        NotifyPreferences.autoEnable(serverConfig, scope)
    }

    /// Sends a preferences patch, optimistically applied like Settings writes. The snapshot must
    /// be loaded for this server first: before Settings ever opened, `serverConfig` ignores the
    /// patched snapshot and the bell would keep its old value until the next config reload.
    /// The write is for the server seen here: a switch during the load must not redirect it.
    private func sendNotifyPatch(_ patch: JSONValue, from workspaceId: String) async {
        let serverID = servers.currentID
        if serverSettings.loadedServerID != serverID {
            await serverSettings.load(serverID: serverID)
        }
        guard servers.currentID == serverID else { return }
        await serverSettings.send(SettingsCalls.preferences(patch), from: .chat(workspaceId)) { c in
            c = c.mergePatched(with: ["userPreferences": patch])
        }
    }

    func setNotifyOnResponse(_ workspaceId: String, _ enabled: Bool) async {
        await sendNotifyPatch(NotifyPreferences.setWorkspacePatch(workspaceId, enabled), from: workspaceId)
    }

    /// `workspaceId` is the chat whose bell made the change, where a failure shows.
    func setNotifyAutoEnable(_ scope: String, _ enabled: Bool, from workspaceId: String) async {
        await sendNotifyPatch(NotifyPreferences.setAutoEnablePatch(scope, enabled), from: workspaceId)
    }

    /// The analytics sheet's `ui.analytics*` filter writes (its range, time-zone mode and timing
    /// metric), which the web dashboard shares. The snapshot must be loaded for this server first
    /// — before Settings ever opened, `serverConfig` ignores the patched snapshot — the same rule
    /// as the bell's writes. The sheet is not a Settings page, so a failure is not its error.
    func setAnalyticsPreference(_ key: String, _ value: JSONValue) async {
        let serverID = servers.currentID
        if serverSettings.loadedServerID != serverID {
            await serverSettings.load(serverID: serverID)
        }
        guard servers.currentID == serverID else { return }
        await serverSettings.setPreference(["ui", key], value, from: .sheet)
    }

    @ObservationIgnored private var configTask: Task<Void, Never>?
    @ObservationIgnored private var providersTask: Task<Void, Never>?

    /// AppConfigStore: each `config.onConfigChanged` re-reads the config, so a preference changed
    /// on the web or another device shows here without reopening Settings. A (re)opened stream
    /// re-reads it too, for changes made while it was down.
    private func followConfig(_ c: APIClient, serverID: String?) {
        configTask?.cancel()
        let retry = configRetryDelay
        configTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    for try await _ in c.subscribe("config/onConfigChanged", nil, opened: { await self?.reloadConfig(c, serverID: serverID) }) {
                        await self?.reloadConfig(c, serverID: serverID)
                    }
                } catch {}
                try? await Task.sleep(for: retry)
            }
        }
    }

    @ObservationIgnored var configRetryDelay: Duration = .seconds(3)

    func reloadConfig(_ c: APIClient, serverID: String?) async {
        guard let config = try? await c.call("config/getConfig"), servers.currentID == serverID else { return }
        loadedConfig = config
        serverSettings.applyRemote(config, serverID: serverID)
    }
    /// The composer's picker, as the web's: hidden models only behind "Show all models".
    var composerModels: [String] { modelChoices.filter { !hiddenModels.contains($0) } }
    var composerHiddenModels: [String] { modelChoices.filter { hiddenModels.contains($0) } }

    /// A server with only local or custom models must not get a fixed Anthropic default: its
    /// first send would be refused. The server's own default wins, else its first usable model.
    /// Returns false when the server could not be asked (worth retrying).
    @discardableResult
    func loadModels() async -> Bool {
        guard let c = servers.currentClient else { return true }
        let serverID = servers.currentID
        // Both or neither: without the server's default, the previous server's could stay picked.
        guard let providers = try? await c.call("providers/getConfig"),
              let config = try? await c.call("config/getConfig") else { return false }
        let serverDefault = config["defaultModel"]?.string
        // A switch while these calls ran started a newer load for the new server.
        guard servers.currentID == serverID else { return true }
        loadedConfig = config
        applyCatalog(providers, serverDefault: serverDefault, adoptServerDefault: true)
        return true
    }

    /// Settings re-read `providers.getConfig` (after a provider or custom-model write): the
    /// composer and agent pickers share that catalog, as the web's ProvidersConfigStore does.
    /// Before the connect load has finished, that load (which retries) still owns the catalog.
    func providersChanged(_ providers: JSONValue) {
        guard modelsLoaded else { return }
        // Keep the current default while this server still routes it.
        applyCatalog(providers, serverDefault: serverConfig?["defaultModel"]?.string, adoptServerDefault: false)
    }

    private func applyCatalog(_ providers: JSONValue, serverDefault: String?, adoptServerDefault: Bool) {
        providersConfig = providers
        var models = ModelName.catalog(providers: providers)
        // The server's own default is valid by its routing even when this catalog misses it.
        if let d = serverDefault, !d.isEmpty, !models.contains(d) { models.insert(d, at: 0) }
        serverModels = models
        modelsLoaded = true
        // The web falls back to its built-in default too; the previous server's may not exist here.
        guard !models.isEmpty else {
            defaultModel = Self.initialDefaultModel
            return
        }
        if models.contains(defaultModel), !adoptServerDefault { return }
        if let d = serverDefault, models.contains(d) {
            defaultModel = d
        } else if !models.contains(defaultModel) {
            defaultModel = models[0]
        }
    }

    private var modelsTask: Task<Void, Never>?

    /// A brief outage at connect must not leave the previous server's default and the built-in
    /// catalog in place: retry with backoff until the server answers (or another server is picked).
    private func startLoadingModels() {
        modelsTask?.cancel()
        modelsTask = Task { [weak self] in
            var delay: UInt64 = 1
            while let self, !Task.isCancelled, !(await self.loadModels()) {
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                delay = min(delay * 2, 30)
            }
        }
    }
    /// The web keeps its providers catalog fresh with a live `providers.onConfigChanged`
    /// subscription (ProvidersConfigStore.runConfigChangedSubscription), so a wire format or
    /// model change made elsewhere reaches a chat that is already open (#8502). A reopened
    /// stream re-reads too (the route emits only future changes), for changes missed while
    /// the stream was down.
    private func followProviders(_ c: APIClient, serverID: String?) {
        providersTask?.cancel()
        let retry = configRetryDelay
        providersTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    for try await _ in c.subscribe("providers/onConfigChanged", nil, opened: { await self?.reloadProviders(c, serverID: serverID) }) {
                        await self?.reloadProviders(c, serverID: serverID)
                    }
                } catch {}
                try? await Task.sleep(for: retry)
            }
        }
    }

    func reloadProviders(_ c: APIClient, serverID: String?) async {
        guard let providers = try? await c.call("providers/getConfig"), servers.currentID == serverID else { return }
        providersChanged(providers)
    }

    /// The Settings default agent new chats start on.
    var defaultAgent: String {
        AgentChoices.resolveDefaultAgent(serverConfig?["userPreferences"]?["ai"]?["globalDefaults"]?["agentId"]?.string)
    }
    var defaultThinking: ThinkingLevel = .medium

    // MARK: Personalization

    /// The server's `appearance.theme`. Until this launch has read the config, the value last
    /// seen for this server, so a cold launch does not flash the default theme first.
    var serverTheme: String? {
        guard let id = servers.currentID else { return nil }
        guard let config = serverConfig else { return servers.defaults.string(forKey: Self.serverThemeKey(id)) }
        return config["userPreferences"]?["appearance"]?["theme"]?.string
    }

    func rememberServerTheme() {
        guard let id = servers.currentID, serverConfig != nil else { return }
        servers.defaults.set(serverTheme, forKey: Self.serverThemeKey(id))
    }

    private static func serverThemeKey(_ serverID: String) -> String { "xum.serverTheme.\(serverID)" }
    private static func lastWorkspaceKey(_ serverID: String) -> String { "xum.lastWorkspace.\(serverID)" }

    /// Launch behavior applies once, on a cold launch with a server saved. A notification, a
    /// deep link, a server switch or the user's own navigation before it is ready wins.
    private var launchPending = false
    /// The last workspace as this launch found it: a regular-width layout shows a fallback chat
    /// before the config loads, and that chat replaces the saved one.
    private var launchLastWorkspaceId: String?

    /// The list and the config (which holds the preference) have both loaded.
    var launchReady: Bool { list?.loaded == true && modelsLoaded }

    func applyLaunchBehavior() {
        guard launchPending, launchReady, let list else { return }
        launchPending = false
        guard tab == .workspaces, path.isEmpty, selectedWorkspaceId == nil, sheet == nil else { return }
        let target = LaunchTarget.choose(
            behavior: serverConfig?["userPreferences"]?["navigation"]?["launchBehavior"]?.string,
            lastWorkspaceId: launchLastWorkspaceId,
            workspaceExists: { list.workspace($0) != nil },
            recentProjectPath: LaunchTarget.recentProjectPath(projects: list.projects, workspaces: list.visibleWorkspaces, activity: list.activity))
        switch target {
        case .list: break
        case .newChat(let projectPath): sheet = .newChat(projectPath: projectPath)
        case .workspace(let id): open(id)
        }
    }

    // MARK: Servers

    var welcomePath: [ServersRoute] = [] { didSet { pathsChanged() } }
    var serversPath: [ServersRoute] = [] { didSet { pathsChanged() } }
    /// Sign-in in place of the Workspaces content (S4).
    var signInPath: [ServersRoute] = [] { didSet { pathsChanged() } }
    var signInSheetPath: [ServersRoute] = [] { didSet { pathsChanged() } }

    func push(_ route: ServersRoute, in stack: ServersStack) {
        // One GitHub sign-in at a time, as on the web: a code screen left in another stack would
        // take the held flow back from this one (gitHubFlow(for:)) and leave its own spinner.
        if route.isGitHub {
            for path in [\AppModel.welcomePath, \AppModel.serversPath, \AppModel.signInPath, \AppModel.signInSheetPath] {
                if let i = self[keyPath: path].firstIndex(where: \.isGitHub) { self[keyPath: path].removeSubrange(i...) }
            }
        }
        switch stack {
        case .welcome: welcomePath.append(route)
        case .servers: serversPath.append(route)
        case .signIn: signInPath.append(route)
        case .signInSheet: signInSheetPath.append(route)
        }
    }

    /// Backing out of the GitHub code screen (or closing its sheet) cancels the waiting request,
    /// which ends the flow on the server (docs/01 §10). A fold rebuilds the screen but keeps the
    /// path, so it does not cancel.
    private func pathsChanged() {
        let showing = (welcomePath + serversPath + signInPath + signInSheetPath).contains(where: \.isGitHub)
        if !showing, gitHubSignIn != nil {
            gitHubSignIn?.cancel()
            gitHubSignIn = nil
            InAppBrowser.close()
        }
    }

    /// The GitHub flow for this server, reused when the code screen is rebuilt.
    func gitHubFlow(for target: SignInTarget) -> GitHubSignIn? {
        // The reply carries the new session: the same plain-HTTP consent as sending a token.
        guard target.address.mayCarryCredentials, target.url.host() != DemoServer.host else { return nil }
        let url = target.url
        if let flow = gitHubSignIn, flow.serverURL == url { return flow }
        gitHubSignIn?.cancel()
        let coder = target.serverID.flatMap(servers.server).flatMap(servers.coderGate(for:))
        let flow = GitHubSignIn(client: ServerLoginClient(baseURL: url, coder: coder))
        gitHubSignIn = flow
        return flow
    }

    /// What a sign-in check for `target` goes over: the saved server's own transport, so a server
    /// reached through Coder gets its Coder credential, else the plain probe transport.
    func signInTransport(_ target: SignInTarget) -> HTTPTransport {
        target.serverID.flatMap(servers.server).map(servers.transport(for:)) ?? APIClient.probeTransport
    }

    func signInTarget(_ id: String) -> SignInTarget? {
        // The demo has no sign-in: no screen can be built for one.
        guard let s = servers.server(id), !s.isDemo else { return nil }
        let inUse = s.address(servers.url(for: s)) ?? s.addresses[0]
        // A sign-in sends or receives a credential: prefer an address that may carry it.
        let address = inUse.mayCarryCredentials ? inUse : s.addresses.first(where: \.mayCarryCredentials) ?? inUse
        return SignInTarget(name: s.name, address: address, version: s.lastVersion, serverID: id,
                            bonjourName: s.bonjourName, offersGitHub: servers.offersGitHub[id],
                            reason: servers.status[id]?.signInReason, credentialKind: s.credentialKind)
    }

    /// Stores what a sign-in screen got: creates the record for a server being added, else
    /// replaces the saved server's credential. Returns the error text on failure.
    func completeSignIn(_ target: SignInTarget, credential: ServerCredential) -> String? {
        let error: ServerStore.SaveError?
        if let id = target.serverID {
            error = signIn(id, with: credential)
        } else {
            error = finishAdd(address: target.address, name: target.name, version: target.version, credential: credential,
                              bonjourName: target.bonjourName)
        }
        return error?.localizedDescription
    }
    let nearby = NearbyServers()
    /// Posts a workspace's alert as a local notification.
    var postAlert: (LocalAlert, _ serverId: String?) -> Void = { LocalNotifications.shared.post($0, serverId: $1) }
    /// A Coder deployment no saved server uses any more, to offer signing out of.
    var coderSignOutOffer: URL?
    /// The GitHub sign-in in progress. Held here, not in a screen, so folding the Duo (which
    /// rebuilds the root) keeps the waiting request and its in-app browser (docs/04 §4).
    var gitHubSignIn: GitHubSignIn?
    /// Server screens on screen (Servers list, a server page): every server is probed each 30 s.
    private(set) var serverScreens = 0
    /// When the next scheduled probe of an Offline current server runs, for "Trying again in n s".
    private(set) var nextProbeAt: Date?
    private var offlineAttempts = 0
    private var lastAllChecked = Date()
    private var scheduleTask: Task<Void, Never>?

    func serverScreenAppeared() {
        serverScreens += 1
        reschedule()
    }

    func serverScreenDisappeared() {
        serverScreens = max(serverScreens - 1, 0)
        reschedule()
    }

    /// App launch and every return to the foreground probe all servers, and reconnect an open
    /// chat or the workspace list whose stream went silent while the app was away.
    func appBecameActive() {
        chatStores.values.forEach { $0.checkStream() }
        list?.checkStreams()
        lastAllChecked = Date()
        Task {
            await servers.refreshAll()
            reschedule()
        }
    }

    func probeAll() async {
        lastAllChecked = Date()
        await servers.refreshAll()
        reschedule()
    }

    /// Try Now on the Offline card.
    func probeCurrentNow() {
        guard let id = servers.currentID else { return }
        Task {
            await servers.refresh(id)
            reschedule()
        }
    }

    private func reschedule() {
        scheduleTask?.cancel()
        let offline = servers.currentStatus?.isOffline == true
        if !offline { offlineAttempts = 0 }
        guard let next = ProbeSchedule.next(currentOffline: offline, offlineAttempts: offlineAttempts,
                                            serverScreensOpen: serverScreens > 0,
                                            sinceAllChecked: Date().timeIntervalSince(lastAllChecked)) else {
            nextProbeAt = nil
            return
        }
        nextProbeAt = next.target == .current ? Date().addingTimeInterval(next.delay) : nil
        scheduleTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(next.delay))
            guard let self, !Task.isCancelled else { return }
            switch next.target {
            case .all:
                lastAllChecked = Date()
                await servers.refreshAll()
            case .current:
                offlineAttempts += 1
                if let id = servers.currentID { await servers.refresh(id) }
            }
            if !Task.isCancelled { reschedule() }
        }
    }

    /// A probe changed a server's state. For the current server: a failover to another address
    /// reconnects the stores to it, and coming back online refreshes the list.
    private func probeChanged(_ id: String, before: ServerStatus?, activeChanged: Bool) {
        guard id == servers.currentID else { return }
        let now = servers.status[id]
        // A Coder server's token is read again from its workspace when the template rotated it
        // (every start of a `coder/xum` workspace does): the open connection still sends the old one.
        let staleCredential = list.map { $0.client.credential != servers.credential(for: id) } ?? false
        if activeChanged, before != nil, servers.current.map(servers.url(for:)) != list?.client.baseURL {
            connectCurrent()
        } else if staleCredential {
            connectCurrent()
        } else if now?.isConnected == true, before?.isConnected != true, before != nil {
            Task { await list?.refresh() }
        }
        if before?.isOffline != now?.isOffline { reschedule() }
        if let now, before != nil, before?.label != now.label, let name = servers.current?.name {
            UIAccessibility.post(notification: .announcement, argument: "\(name): \(now.label)")
        }
    }

    init(servers: ServerStore = ServerStore()) {
        self.servers = servers
        #if DEBUG
        UATLaunch.apply(to: servers)
        #endif
        launchPending = servers.currentID != nil
        launchLastWorkspaceId = servers.currentID.flatMap { servers.defaults.string(forKey: Self.lastWorkspaceKey($0)) }
        connectCurrent()
        trackListPreferences()
        servers.providerOptions = { [weak self] id in
            guard let self, id == servers.currentID, let prefs = serverConfig?["userPreferences"] else { return nil }
            return ModelSettings.sendProviderOptions(prefs)
        }
        servers.onProbe = { [weak self] id, before, activeChanged in
            self?.probeChanged(id, before: before, activeChanged: activeChanged)
        }
        nearby.onResolved = { [weak self] service in
            guard let self, let url = service.url else { return }
            if let saved = servers.servers.match(url: url) {
                servers.rememberBonjourName(service.name, for: saved.id)
            } else if let id = servers.noteNearby(name: service.name, url: url) {
                addressesChanged(id)
            }
        }
        LocalNotifications.shared.open = { [weak self] workspaceId, serverId in
            self?.openNotification(workspaceId, serverId: serverId)
        }
    }

    /// A tapped alert: its workspace, on the server that posted it.
    func openNotification(_ workspaceId: String, serverId: String?) {
        if let serverId, serverId != servers.currentID {
            // A removed server's banner: its workspace ID means nothing on the current server.
            guard servers.servers.contains(where: { $0.id == serverId }) else { return }
            switchServer(serverId)
        }
        open(workspaceId)
    }

    var hasServers: Bool { !servers.servers.isEmpty }

    /// The current server needs a sign-in: its screen takes the Workspaces content's place.
    var signInNeededID: String? {
        guard let id = servers.currentID, servers.currentStatus?.signInReason != nil else { return nil }
        return id
    }

    func connectCurrent() {
        list?.stop()
        configTask?.cancel()
        providersTask?.cancel()
        chatStores.forEach { close($0.value, of: $0.key) }
        chatStores = [:]
        chatOrder = []
        path = []
        selectedWorkspaceId = nil
        // A dialog's actions go to the current list, which is about to be another one.
        workspaceDialog = nil
        nearby.suspended = inDemo
        guard let c = servers.currentClient else { list = nil; return }
        let serverId = servers.currentID
        // The cached creation draft reconnects too (a re-authenticated credential or a changed
        // address): its next load or save uses the fresh client, its unsaved edits stay.
        if let serverId { creationDrafts[serverId]?.setClient(c) }
        let l = WorkspaceListStore(client: c, serverID: serverId)
        // The demo's scripted turns never notify.
        if !inDemo { l.onAlert = { [weak self] in self?.postAlert($0, serverId) } }
        l.isOnScreen = { [weak self] id in UIApplication.shared.applicationState == .active && self?.visibleChatId == id }
        // An open chat whose workspace is gone would keep offering sends the server refuses.
        l.onRemoved = { [weak self] id in
            self?.path.removeAll { $0 == id }
            if self?.selectedWorkspaceId == id { self?.selectedWorkspaceId = nil }
        }
        list = l
        l.start()
        serverModels = []
        providersConfig = nil
        loadedConfig = nil
        modelsLoaded = false
        startLoadingModels()
        followConfig(c, serverID: serverId)
        followProviders(c, serverID: serverId)
        l.preferences = listPreferences
        l.workspaceNotify = { [weak self] in self?.notifyOnResponse($0) == true }
    }

    func switchServer(_ id: String) {
        guard id != servers.currentID, let target = servers.server(id) else { return }
        launchPending = false
        servers.currentID = id
        signInPath = []
        connectCurrent()
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        UIAccessibility.post(notification: .announcement, argument: "Switched to \(target.name)")
        Task {
            await servers.refresh(id)
            reschedule()
        }
    }

    /// The end of the add flow: sign-in succeeded (or none is needed), so the record is created
    /// now and becomes current (docs/01 §7.2). Nothing is saved before this.
    @discardableResult
    func finishAdd(address: ServerAddress, name: String, version: String?, credential: ServerCredential?,
                   bonjourName: String? = nil, coder: CoderLink? = nil) -> ServerStore.SaveError? {
        do {
            let rec = try servers.save(address: address, name: name, version: version, credential: credential, bonjourName: bonjourName,
                                       coder: coder)
            connectCurrent()
            closeServerFlows()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            Task {
                await servers.refresh(rec.id)
                reschedule()
            }
            return nil
        } catch {
            return error
        }
    }

    /// The end of "Connect with Coder": the workspace app is saved as a server reached through
    /// Coder, with the Xum token its URL carries (none: the server asks for a sign-in).
    @discardableResult
    func finishCoderAdd(link: CoderLink, token: String?, name: String) -> ServerStore.SaveError? {
        // Plain HTTP to the app was allowed with the deployment's address; any other plain HTTP host
        // waits for the user's consent like any other address.
        let address = ServerAddress(url: link.appURL, source: .user,
                                    allowsPlainHTTP: CoderLink.mayUsePlainHTTP(link.appURL, deployment: link.deployment))
        return finishAdd(address: address, name: name, version: nil, credential: token.map(ServerCredential.token), coder: link)
    }

    /// Signs out of a Coder deployment; its servers then need a Coder sign-in.
    func signOutOfCoder(_ deployment: URL) async {
        await servers.coderAccounts.signOut(deployment)
        for s in servers.servers where s.coder?.deployment == deployment { await servers.refresh(s.id) }
    }

    /// Sign in to Coder again for a server reached through it.
    func openCoderSignIn(_ id: String) {
        serversPath = [.coder(.reauth(serverID: id))]
        sheet = .servers
    }

    /// A Coder sign-in again succeeded: back to where it was opened from (the sheet closes when it
    /// was opened on its own), and the server probed with the new token.
    func coderSignedIn(_ id: String) {
        let route = ServersRoute.coder(.reauth(serverID: id))
        if serversPath == [route], sheet == .servers { sheet = nil }
        serversPath.removeAll { $0 == route }
        signedIn(id)
    }

    /// Starts the stopped workspace of a server reached through Coder; the error to show, if any.
    func startWorkspace(_ id: String) async -> String? {
        do {
            try await servers.startWorkspace(id)
            reschedule()
            return nil
        } catch {
            await servers.refresh(id)
            return error.localizedDescription
        }
    }

    /// Opens the built-in demo: the whole app against `DemoServer`, with no network and no sign-in.
    func enterDemo() {
        finishAdd(address: .demo, name: DemoServer.name, version: nil, credential: nil)
    }

    /// Leaves the demo: its record is forgotten and what the session changed is dropped.
    func exitDemo() {
        for id in servers.servers.filter(\.isDemo).map(\.id) { removeServer(id) }
    }

    /// Closes the add and sign-in flows once a server is ready.
    func closeServerFlows() {
        switch sheet {
        case .servers, .signIn, .scanner: sheet = nil
        default: break
        }
        serversPath = []
        welcomePath = []
        signInPath = []
        signInSheetPath = []
    }

    /// Add Server found a server that is already saved: it gets the address (and a link's accepted
    /// token) instead of a second record, and becomes current (docs/01 §3, §10).
    func addToSaved(_ id: String, address: ServerAddress, token: String?, bonjourName: String?) {
        servers.addAddress(address, to: id)
        if let bonjourName { servers.rememberBonjourName(bonjourName, for: id) }
        if let token { try? servers.setCredential(.token(token), for: id) }
        closeServerFlows()
        if id == servers.currentID {
            connectCurrent()
            Task {
                await servers.refresh(id)
                reschedule()
            }
        } else {
            switchServer(id)
        }
    }

    /// A saved server signed in again: the stores reconnect with the new credential.
    func signedIn(_ id: String) {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        signInPath = []
        signInSheetPath = []
        if case .signIn = sheet { sheet = nil }
        serversPath.removeAll { if case .signIn = $0 { true } else if case .github = $0 { true } else if case .token = $0 { true } else { false } }
        if id == servers.currentID { connectCurrent() }
        Task {
            await servers.refresh(id)
            reschedule()
        }
    }

    /// Stores a sign-in for a saved server; nil on success.
    func signIn(_ id: String, with credential: ServerCredential) -> ServerStore.SaveError? {
        do {
            try servers.setCredential(credential, for: id)
        } catch {
            return error
        }
        signedIn(id)
        return nil
    }

    /// Returns false when the GitHub session could not be revoked on the server.
    @discardableResult
    func signOut(_ id: String) async -> Bool {
        let revoked = await servers.signOut(id)
        if id == servers.currentID { connectCurrent() }
        return revoked
    }

    /// The address list changed (added, removed, reordered): reconnect when the current server's
    /// address in use may be gone.
    func addressesChanged(_ id: String) {
        if id == servers.currentID, let s = servers.current, servers.url(for: s) != list?.client.baseURL { connectCurrent() }
        Task { await servers.refresh(id) }
    }

    func removeServer(_ id: String) {
        let wasCurrent = id == servers.currentID
        let wasDemo = servers.server(id)?.isDemo == true
        let deployment = servers.server(id)?.coder?.deployment
        servers.remove(id)
        // The last server reached through a deployment: offer to sign out of it too.
        if let deployment, !servers.usesCoder(deployment), servers.coderAccounts.account(for: deployment) != nil {
            coderSignOutOffer = deployment
        }
        if wasCurrent { connectCurrent() }
        if wasDemo { servers.endDemoSession() }
        for path in [\AppModel.serversPath, \AppModel.signInPath, \AppModel.signInSheetPath] {
            self[keyPath: path].removeAll { $0.serverID == id }
        }
        if !hasServers { closeServerFlows() }
    }

    /// Opens Add Server in the Servers sheet (or fills Welcome when nothing is saved yet).
    func openAddServer(prefill: String? = nil, bonjourName: String? = nil) {
        guard hasServers else {
            welcomePath = [.add(prefill: prefill, bonjourName: bonjourName)]
            return
        }
        serversPath = [.add(prefill: prefill, bonjourName: bonjourName)]
        sheet = .servers
    }

    func openServers(_ route: ServersRoute? = nil) {
        serversPath = route.map { [$0] } ?? []
        sheet = .servers
    }

    /// Opens the current server's analytics dashboard (the web's title bar chart button).
    func openAnalytics() {
        sheet = .analytics
    }

    /// Live chats, most recent last. Each holds an SSE stream and a transcript, so only the
    /// last few stay open; an evicted one replays again when it is reopened.
    private var chatOrder: [String] = []
    private static let liveChatLimit = 3

    func chatStore(_ workspaceId: String) -> ChatStore? {
        chatOrder.removeAll { $0 == workspaceId }
        chatOrder.append(workspaceId)
        while chatOrder.count > Self.liveChatLimit {
            let old = chatOrder.removeFirst()
            if let s = chatStores.removeValue(forKey: old) { close(s, of: old) }
        }
        if let s = chatStores[workspaceId] { return s }
        guard let c = servers.currentClient else { return nil }
        let s = ChatStore(workspaceId: workspaceId, client: c)
        chatStores[workspaceId] = s
        chatsServerID = servers.currentID
        if let u = unsavedDrafts[workspaceId], u.serverID == servers.currentID {
            unsavedDrafts[workspaceId] = nil
            s.draft.carryOver(u.draft)
        }
        if let f = sendingFirstMessages[workspaceId], f.serverID == servers.currentID { s.showFirstSend(f.sendId, text: f.text, tappedAt: f.tappedAt) }
        s.start()
        return s
    }

    /// Composer text and attachments a closed store had not saved, by workspace. A failover's old address is down and a
    /// sign-out's credential is gone, so flushing on close cannot save it; the next store for the chat does.
    private var unsavedDrafts: [String: (draft: ComposerDraft.Unsaved, serverID: String?)] = [:]
    /// The server the open stores were made on (`servers.currentID` may already name the next one).
    private var chatsServerID: String?

    private func close(_ store: ChatStore, of workspaceId: String) {
        if let u = store.draft.unsaved { unsavedDrafts[workspaceId] = (u, chatsServerID) }
        store.close()
    }

    func open(_ workspaceId: String) {
        launchPending = false
        tab = .workspaces
        selectedWorkspaceId = workspaceId
        path = [workspaceId]
        list?.clearAttention(workspaceId)
        list?.markRead(workspaceId)
    }

    /// The web's forkWorkspace with no start message: fork, then switch to the new workspace.
    /// The source's draft is saved first because the server copies it into the fork.
    func forkAndOpen(_ sourceId: String, sourceMessageId: String? = nil) async throws {
        guard let list else { throw APIError.unauthorized }
        let serverID = servers.currentID
        await chatStores[sourceId]?.draft.flush()
        let w = try await list.actions.fork(sourceId, sourceMessageId: sourceMessageId)
        // The fork lives on the server it was made on (as NewChatView's create): after a switch,
        // opening its ID would load whatever the current server has under it.
        guard servers.currentID == serverID, self.list === list else { return }
        list.upsert(w)
        open(w.id)
    }

    /// chatCommands.openSideChat: a hidden copy of the chat on the same server, with the
    /// composer's unsent picks carried over as the web copies its workspace storage.
    func openSideChat(from parentId: String) async throws -> Workspace {
        guard let list else { throw APIError.unauthorized }
        let w = try await list.actions.createSideChat(parentId)
        guard self.list === list else {
            await discardSideChat(w, on: list)
            throw APIError.rejected("The server changed before the side chat opened.")
        }
        list.upsert(w)
        if var pick = ComposerChoiceMemory.picks[parentId] {
            pick.sent = nil
            ComposerChoiceMemory.picks[w.id] = pick
        }
        return w
    }

    /// Closing a side chat discards it, as closing its tab does on the web: its stream ends and
    /// the server removes it (forced; it shares the main chat's checkout, which removal keeps).
    func discardSideChat(_ w: Workspace, on list: WorkspaceListStore? = nil) async {
        // useDiscardSideChatOnLeave: the user closed a chat, not asked for a delete, so a refused
        // removal opens no dialog; the server keeps the side chat until its main chat goes.
        try? await closeSideChat(w, on: list)
    }

    /// The side chat left the list on its own (closed elsewhere): the server already dropped it,
    /// so only the local traces close and no second forced remove goes out.
    func sideChatDropped(_ w: Workspace, on list: WorkspaceListStore? = nil) {
        guard let list = list ?? self.list else { return }
        if self.list === list {
            chatOrder.removeAll { $0 == w.id }
            chatStores.removeValue(forKey: w.id)?.close()
        }
        ComposerChoiceMemory.picks[w.id] = nil
    }

    /// The side chat tab's close on the web: throws the server's refusal, which the caller shows.
    func closeSideChat(_ w: Workspace, on list: WorkspaceListStore? = nil) async throws {
        guard let list = list ?? self.list else { return }
        sideChatDropped(w, on: list)
        let result = try await list.actions.remove(w.id, .init(force: true))
        guard result.success else { throw APIError.rejected(result.error ?? "The server kept the side chat.") }
        await list.refresh()
    }

    /// `http(s)://host/?token=…` opens the link sheet prefilled; a `xum://` link never carries a token.
    func handle(url: URL) {
        // A link never acts on the demo's data or screens.
        if url.scheme == "xum", inDemo { return }
        launchPending = false
        let raw = url.absoluteString
        if url.scheme == "xum", url.host() == "open", let id = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "workspace" })?.value {
            open(id)
            return
        }
        if url.scheme == "xum", url.host() == "server" {
            // Names are not unique: the id first, then a unique name, else the list.
            let key = url.lastPathComponent
            let named = servers.servers.filter { $0.name == key }
            if let s = servers.server(key) ?? (named.count == 1 ? named[0] : nil), !s.isDemo {
                switchServer(s.id)
            } else {
                openServers()
            }
            return
        }
        if url.scheme == "xum", url.host() == "sheet" {
            switch url.lastPathComponent {
            case "servers": openServers()
            case "new": if !currentOffline { sheet = .newChat(projectPath: nil) }
            case "scanner": sheet = .scanner
            case "link", "add": openAddServer()
            case "signin": if let id = servers.currentID { sheet = .signIn(serverID: id) }
            case "detail": if let id = servers.currentID { openServers(.detail(serverID: id)) }
            case "access": if let id = servers.currentID { openServers(.access(serverID: id)) }
            case "share": if let id = servers.currentID { openServers(.share(serverID: id)) }
            default: break
            }
            return
        }
        if url.scheme == "xum", url.host() == "tab" {
            switch url.lastPathComponent {
            case "inbox": tab = .inbox
            case "settings": tab = .settings
            case "search": tab = .search
            default: tab = .workspaces
            }
            return
        }
        #if DEBUG
        // Simulator automation: `xum://connect?url=…&token=…&auto=1` saves without the sheet.
        // `&session=…` saves a GitHub session instead; with neither, a server without auth.
        if url.scheme == "xum", let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
           items.contains(where: { $0.name == "auto" }),
           let base = items.first(where: { $0.name == "url" })?.value.flatMap(ServerAddress.parse) {
            let credential = items.first(where: { $0.name == "token" })?.value.map(ServerCredential.token)
                ?? items.first(where: { $0.name == "session" })?.value.map(ServerCredential.githubSession)
            let address = ServerAddress(url: base, source: .user, allowsPlainHTTP: base.scheme == "http")
            finishAdd(address: address, name: items.first(where: { $0.name == "name" })?.value ?? ServerAddress.suggestedName(for: base),
                      version: nil, credential: credential)
            return
        }
        #endif
        // An http(s) link (with or without `?token=`) opens Add Server filled in; it is checked
        // there before anything is saved.
        if url.scheme == "http" || url.scheme == "https", ServerAddressInput.parse(raw) != nil { openAddServer(prefill: raw) }
    }

    /// Creates a workspace and starts sending its first message; returns the new ID.
    /// `runtimeConfig` nil is a worktree under the server's default directory.
    func createWorkspace(projectPath: String, runtimeConfig: JSONValue?, trunk: String?, message: String,
                         model: String, agentId: String, thinking: ThinkingLevel, selection: [String: JSONValue] = [:],
                         attachments: [DraftAttachment] = []) async throws -> String {
        guard let c = servers.currentClient else { throw APIError.unauthorized }
        let serverID = servers.currentID
        let tappedAt = Date()
        var body: [String: JSONValue] = ["projectPath": .string(projectPath)]
        if let trunk { body["trunkBranch"] = .string(trunk) }
        let naming: JSONValue = ["message": .string(message), "candidates": [.string(model)]]
        if let runtimeConfig {
            // Only a local worktree is renamed after it opens, so the rest are named first
            // (useCreationWorkspace), falling back to a name made from the message.
            body["runtimeConfig"] = runtimeConfig
            let named = try? await c.call("nameGeneration/generate", naming)
            let identity = named?["success"]?.bool == true ? named?["data"] : nil
            let name = identity?["name"]?.string ?? Self.fallbackWorkspaceName(message)
            body["branchName"] = .string(name)
            body["title"] = .string(identity?["title"]?.string ?? name)
        } else {
            body["nameGeneration"] = naming
        }
        let res = try await c.call("workspace/create", .object(body))
        guard let id = res["metadata"]?["id"]?.string ?? res["id"]?.string else {
            throw APIError.http(0, res["error"]?.string ?? "Could not create workspace")
        }
        // useCreationWorkspace syncCreationPreferences: the project's auto-enable starts it
        // watched, applied before the first send so the turn it starts can alert at once.
        if servers.currentID == serverID, NotifyPreferences.autoEnable(serverConfig, projectPath) {
            await setNotifyOnResponse(id, true)
        }
        startFirstSend(c, serverID, id, message, model: model, agentId: agentId, thinking: thinking, selection: selection, tappedAt: tappedAt, attachments: attachments)
        return id
    }

    /// useWorkspaceName.ts buildFallbackWorkspaceIdentity's name.
    nonisolated static func fallbackWorkspaceName(_ message: String) -> String {
        var s = message.trimmingCharacters(in: .whitespacesAndNewlines).drop { $0 == "/" }.lowercased()
        s = s.replacingOccurrences(of: "[^a-z0-9]+", with: "-", options: .regularExpression)
        s = s.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        s = String(s.prefix(48)).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return s.isEmpty ? "workspace" : s
    }

    /// A first message that did not send: why, and what goes back into the workspace's draft (a
    /// retry then sends it there instead of making another workspace). The text is the typed one
    /// (without the staged-files notice); the attachments keep the draft's ones, staged files
    /// included (their worktree paths are the new workspace's).
    struct UnsentFirstMessage {
        var reason: String
        var text: String
        var attachments: [DraftAttachment] = []
        /// The server the workspace lives on: another server can list the same workspace ID.
        var serverID: String?
    }

    /// A first message while its send runs: the chat shows it as sending from the moment it
    /// opens, as the web's pending initial message, instead of nothing until the server's row.
    private struct SendingFirstMessage {
        var sendId: String
        var text: String
        var serverID: String?
        var tappedAt: Date
    }
    private var sendingFirstMessages: [String: SendingFirstMessage] = [:]

    /// The unsent first message of each workspace, until its chat takes it.
    private(set) var unsentFirstMessages: [String: UnsentFirstMessage] = [:]
    func takeUnsentFirstMessage(_ workspaceId: String) -> UnsentFirstMessage? {
        guard unsentFirstMessages[workspaceId]?.serverID == servers.currentID else { return nil }
        return unsentFirstMessages.removeValue(forKey: workspaceId)
    }

    /// The web creation flow's first send (FirstSend). `sendMessage` returns only when the turn
    /// ends, so the new workspace opens first: a first turn that asks a question or needs a
    /// sandbox approval waits on a card the user must see. On failure the text goes back to the
    /// chat, which puts it in the workspace's draft (the web's transferDraftToWorkspace).
    /// `serverID` is the server `c` belongs to, read before the create call: a switch while it
    /// ran would otherwise tag an unsent message with the other server.
    private func startFirstSend(_ c: APIClient, _ serverID: String?, _ id: String, _ message: String, model: String, agentId: String, thinking: ThinkingLevel,
                                selection: [String: JSONValue], tappedAt: Date, attachments: [DraftAttachment] = []) {
        // `selection`: the reasoning, speed and Auto options (AgentDefaults.Selection.sendOptions).
        let opts = selection.merging(["model": .string(model), "agentId": .string(agentId), "thinkingLevel": .string(thinking.rawValue)]) { _, new in new }
        let sendId = UUID().uuidString.lowercased()
        sendingFirstMessages[id] = SendingFirstMessage(sendId: sendId, text: message, serverID: serverID, tappedAt: tappedAt)
        Task {
            let unsent = await FirstSend.run({ try await c.call($0, $1) }, workspaceId: id, message: message, options: opts, attachments: attachments, sendId: sendId)
            sendingFirstMessages[id] = nil
            if chatsServerID == serverID { chatStores[id]?.endFirstSend(sendId, accepted: unsent == nil) }
            if let unsent {
                unsentFirstMessages[id] = UnsentFirstMessage(reason: unsent.reason, text: unsent.text, attachments: unsent.attachments, serverID: serverID)
            }
        }
        Task { await list?.refresh() }
    }

    func fork(_ sourceId: String, message: String, model: String, agentId: String, thinking: ThinkingLevel,
              selection: [String: JSONValue] = [:]) async throws -> String {
        guard let c = servers.currentClient else { throw APIError.unauthorized }
        let serverID = servers.currentID
        let tappedAt = Date()
        let res = try await c.call("workspace/fork", ["sourceWorkspaceId": .string(sourceId), "pendingAutoTitle": true])
        guard let id = res["metadata"]?["id"]?.string else { throw APIError.http(0, res["error"]?.string ?? "Could not fork") }
        startFirstSend(c, serverID, id, message, model: model, agentId: agentId, thinking: thinking, selection: selection, tappedAt: tappedAt)
        return id
    }

    /// /new (createNewWorkspace): a workspace from the project's recommended trunk, opened, with
    /// the start message sent in it. Only a local default (with or without a worktree) applies; any
    /// other default needs choices /new cannot ask for.
    func createFromTrunk(projectPath: String, message: String?, model: String, agentId: String, thinking: ThinkingLevel,
                         selection: [String: JSONValue] = [:]) async throws {
        guard let c = servers.currentClient, let list else { throw APIError.unauthorized }
        let serverID = servers.currentID
        let config = serverConfig
        let tappedAt = Date()
        let branches = try await c.call("projects/listBranches", ["projectPath": .string(projectPath)])
        var body: [String: JSONValue] = ["projectPath": .string(projectPath), "trunkBranch": .string(branches["recommendedTrunk"]?.string ?? "main"),
                                         "pendingAutoTitle": .bool(message != nil)]
        // A failed lookup must not read as "no default": creating anyway could leave the project's runtime.
        let projects = try await c.call("projects/list", nil)
        let project = projects.array?.first { $0[0]?.string == projectPath }?[1]
        guard let isolation = project?["defaultIsolation"].flatMap({ $0.isNull ? nil : $0 }) ?? config.map({ $0["defaultIsolation"] ?? .null }) else {
            throw APIError.rejected("Server settings are still loading. Try again.")
        }
        switch (isolation["project"]?.string ?? "local", isolation["workspace"]?.string ?? "worktree") {
        case ("local", "none"): body["runtimeConfig"] = ["type": "local"]
        case ("local", "worktree"): break
        // The web's /new falls back to a host worktree here, which would run the repo's init hook
        // outside the container or remote host the project chose; refuse instead of downgrading.
        default: throw APIError.rejected("/new cannot create this project's default runtime. Use New Workspace instead.")
        }
        guard servers.currentID == serverID else { return }
        let res = try await c.call("workspace/create", .object(body))
        guard let id = res["metadata"]?["id"]?.string else { throw APIError.http(0, res["error"]?.string ?? "Failed to create workspace") }
        guard servers.currentID == serverID, self.list === list else { return }
        open(id)
        if let message {
            startFirstSend(c, serverID, id, message, model: model, agentId: agentId, thinking: thinking, selection: selection, tappedAt: tappedAt)
        } else {
            Task { await list.refresh() }
        }
    }

    func createScratch(projectPath: String?, message: String, model: String, agentId: String, thinking: ThinkingLevel,
                       selection: [String: JSONValue] = [:]) async throws -> String {
        guard let c = servers.currentClient else { throw APIError.unauthorized }
        let serverID = servers.currentID
        let tappedAt = Date()
        _ = projectPath
        let res = try await c.call("workspace/createScratch", ["title": .string(String(message.prefix(48)))])
        guard let id = res["metadata"]?["id"]?.string ?? res["id"]?.string else {
            throw APIError.http(0, res["error"]?.string ?? "Could not create chat")
        }
        // The web creates scratch chats under the `_scratch` scope too (ScratchPage.tsx), applied
        // before the first send so the turn it starts can alert at once.
        if servers.currentID == serverID, NotifyPreferences.autoEnable(serverConfig, NotifyPreferences.scratchScope) {
            await setNotifyOnResponse(id, true)
        }
        startFirstSend(c, serverID, id, message, model: model, agentId: agentId, thinking: thinking, selection: selection, tappedAt: tappedAt)
        return id
    }
}
