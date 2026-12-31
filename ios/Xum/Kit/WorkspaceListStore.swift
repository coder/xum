import Foundation
import Observation

/// Workspaces, projects and live activity for the current server.
@Observable
final class WorkspaceListStore {
    private(set) var projects: [Project] = [] { didSet { syncRows() } }
    private(set) var workspaces: [Workspace] = [] {
        didSet {
            workspaceIds = Set(workspaces.map(\.id))
            syncRows()
        }
    }
    private(set) var workspaceIds: Set<String> = []
    private(set) var activity: [String: WorkspaceActivity] = [:] { didSet { rowsChanged() } }
    private(set) var attention: [String: Attention] = [:] { didSet { rowsChanged() } }
    /// `+N −N` against the trunk, computed client side like the web GitStatusStore.
    private(set) var diffStats: [String: (added: Int, removed: Int)] = [:] { didSet { rowsChanged() } }
    /// Each devcontainer workspace's `taskStatus` as metadata events delivered it: launching or
    /// resuming a task starts a stopped container (the web's RuntimeStatusStore signal), and no
    /// other event tells this store.
    @ObservationIgnored private var taskStatuses: [String: String] = [:]
    /// Each workspace's last probed `workspace/getRuntimeStatuses` answer ("running", "stopped",
    /// ...), from the diff-stats probe and again after a stop: the workspace menus show "Stop
    /// container" only while a devcontainer is running (the web's RuntimeStatusStore).
    private(set) var runtimeStatuses: [String: String] = [:] { didSet { rowsChanged() } }
    /// The in-flight `retryDiffStats` task, cancelled when a newer metadata change re-probes.
    @ObservationIgnored private var diffStatsRetry: Task<Void, Never>?
    /// The diff badge refresh in flight: a refresh asked for meanwhile joins it.
    @ObservationIgnored private var diffStatsRun: Task<Void, Never>?
    private(set) var loaded = false { didSet { syncRows() } }

    /// What the Workspaces list and its badges show, kept apart from the live dictionaries:
    /// any write to `activity` invalidated every view that read it, so each activity event
    /// (several a second with a few chats running) re-rendered the whole list, its filter,
    /// the sidebar tabs and the root view. These change only when what they show changes,
    /// and each row reads its own `WorkspaceRowState`.
    private(set) var listSections: [WorkspaceSection] = []
    private(set) var summary = ListSummary()
    /// Each root's active sub-agents and task groups (`WorkspaceTree.build`), kept like `listSections`.
    private(set) var listChildren: [String: [WorkspaceTreeNode]] = [:]
    /// Rows and groups the user expanded or collapsed (the web's `expandedTaskGroups`), per server.
    private(set) var expanded: [String: Bool]
    /// Workflow headers and expansion defaults remembered for this session (`WorkflowRetention`).
    private(set) var retention = WorkflowRetention()
    @ObservationIgnored private var delegated: [String: DelegatedActivity] = [:]
    struct ListSummary: Equatable {
        var active = 0
        var waiting = 0
        var badge = 0
    }
    @ObservationIgnored private var rowStates: [String: WorkspaceRowState] = [:]
    @ObservationIgnored private var hiddenSummaries: [String: SubAgentsSummary] = [:]
    @ObservationIgnored private var rowSync: Task<Void, Never>?
    /// Live changes reach the list at most this often; changes to the rows themselves (a
    /// refresh, a pin, a rename) apply at once.
    static let rowSyncInterval: Duration = .milliseconds(100)
    var error: String?

    private(set) var client: APIClient
    private var tasks: [Task<Void, Never>] = []
    @ObservationIgnored private let clock: StreamClock
    @ObservationIgnored private let activityStream: WatchedStream
    @ObservationIgnored private let metadataStream: WatchedStream
    /// The activity list read when the activity stream opened (see `followActivity`).
    @ObservationIgnored private var catchUp: Task<Void, Never>?
    @ObservationIgnored private var activityRetry: Task<Void, Never>?
    let actions: WorkspaceActions

    /// The web's per-workspace read marker (`workspaceLastRead:<id>`, epoch ms), kept on this
    /// iPhone per server like the web keeps it per browser. No marker means read.
    private(set) var lastRead: [String: Double]
    private let defaults: UserDefaults
    /// By server id, so a failover to another address of the server keeps them.
    private let readKey: String
    private let expandedKey: String

    /// Workspaces whose "Generate new title" is in flight: a second request is ignored.
    private(set) var generatingTitle: Set<String> = []
    /// Workspaces whose pin, unpin or reorder is in flight: a second tap is ignored.
    private(set) var pinning: Set<String> = []
    /// Workspaces with an archive in flight: a second request is ignored (isArchiving on the web).
    var archiving: Set<String> = []/// Workspaces whose stop-container is in flight: a second tap is ignored.
    private(set) var stoppingRuntime: Set<String> = []

    /// Live alert decisions; see AlertTracker.

    /// Live alert decisions; see AlertTracker.
    private var tracker = AlertTracker()
    /// One chat subscription per streaming workspace, for questions and approvals that arrive
    /// before the turn ends.
    private var watchers: [String: Task<Void, Never>] = [:]
    private static let watcherLimit = 8
    /// How long a watcher whose stream ended waits before it watches again.
    @ObservationIgnored var watchRetryDelay: Duration = .seconds(3)
    var onAlert: (LocalAlert) -> Void = { _ in }
    var isOnScreen: (String) -> Bool = { _ in false }
    var enabledAlerts: () -> Set<AlertKind> = { AlertKind.enabled() }
    /// The workspace's notify-on-response (WorkspaceMenuBar.tsx): off until AppModel wires the
    /// server's preferences, so an unwired list stays quiet like the web's default.
    @ObservationIgnored var workspaceNotify: (String) -> Bool = { _ in false }

    init(client: APIClient, serverID: String? = nil, defaults: UserDefaults = .standard, actions: WorkspaceActions? = nil, clock: StreamClock = .live) {
        self.client = client
        self.clock = clock
        activityStream = WatchedStream(clock: clock)
        metadataStream = WatchedStream(clock: clock)
        self.defaults = defaults
        self.actions = actions ?? WorkspaceActions(client: client)
        // Builds before server ids kept these by address.
        let address = client.baseURL.absoluteString
        readKey = serverID.map { "xum.lastRead.server." + $0 } ?? "xum.lastRead." + address
        expandedKey = serverID.map { "xum.expanded.server." + $0 } ?? "xum.expanded." + address
        lastRead = (defaults.dictionary(forKey: readKey) ?? defaults.dictionary(forKey: "xum.lastRead." + address)) as? [String: Double] ?? [:]
        expanded = (defaults.dictionary(forKey: expandedKey) ?? defaults.dictionary(forKey: "xum.expanded." + address)) as? [String: Bool] ?? [:]
    }

    /// The rows under a root, as the list draws them now.
    func treeRows(_ rootId: String) -> [WorkspaceTreeRow] {
        WorkspaceTree.flatten(listChildren[rootId] ?? [], expanded: expanded, sessionActive: retention.sessionActive)
    }

    /// Whether a root row shows its children (a row with none has no chevron).
    func isExpanded(_ rootId: String) -> Bool? {
        listChildren[rootId].map { _ in expanded[rootId] ?? true }
    }

    /// A section's "Older than" headers; tiers start closed like the web's `expandedOldWorkspaces`.
    /// A collapsed section draws none.
    func tierHeaders(_ section: WorkspaceSection) -> [AgeTierHeader] {
        guard isSectionExpanded(section.id) else { return [] }
        return WorkspaceListLayout.tierHeaders(section.tiers) { expanded[Self.tierKey(section.id, $0.index)] ?? false }
    }

    static func tierKey(_ sectionId: String, _ index: Int) -> String { "tier:\(sectionId):\(index)" }

    /// Whether a section shows its rows or only its header. Sections start expanded like the
    /// web's flat sections (`useSectionExpansion`), so an update collapses nothing.
    func isSectionExpanded(_ sectionId: String) -> Bool { expanded[Self.sectionKey(sectionId)] ?? true }

    /// The rows a section draws above its "Older than" headers: none while collapsed.
    func visibleItems(_ section: WorkspaceSection) -> [Workspace] { isSectionExpanded(section.id) ? section.items : [] }

    static func sectionKey(_ sectionId: String) -> String { "section:\(sectionId)" }

    /// The flat list's project avatar for a root row; nil in project sections.
    func badge(_ w: Workspace) -> ProjectBadge? {
        preferences.flat && w.parentWorkspaceId == nil ? ProjectBadge.of(w, configs: projectConfigs) : nil
    }

    /// The chevron: flips from what the row shows now, which may be its default.
    func toggleExpanded(_ key: String, showing: Bool) {
        expanded[key] = !showing
        defaults.set(expanded, forKey: expandedKey)
    }

    /// The rows the Workspaces tab shows (no sub-agents or side chats). Filter counts, the Inbox
    /// and its badge all count these, so they agree.
    var visibleWorkspaces: [Workspace] { workspaces.filter { $0.parentWorkspaceId == nil } }

    /// IPAD-12: the workspace Opt-Cmd-Up/Down lands on, stepping `order` (the rows the list draws
    /// now) from the workspace on screen. At an end it stops; with nothing on screen, Down opens
    /// the first row and Up the last.
    static func neighbor(of current: String?, in order: [String], step: Int) -> String? {
        guard !order.isEmpty, step != 0 else { return nil }
        guard let current, let i = order.firstIndex(of: current) else { return step > 0 ? order.first : order.last }
        let next = i + step
        return order.indices.contains(next) ? order[next] : nil
    }

    var runningCount: Int { visibleWorkspaces.filter { isActive($0.id) }.count }
    /// The row's spinner: its own turn, a workflow run or a working sub-agent.
    func isActive(_ id: String) -> Bool { WorkspaceActivity.isRowActive(activity[id], delegated: delegated[id] ?? DelegatedActivity()) }
    /// The Active filter's section per root, missing key: not active. Written only by syncRows,
    /// so a membership change alone (a sub-agent finishing moves its parent Running to Scheduled)
    /// re-renders the sections even when the Active total stays the same.
    private(set) var activeSectionById: [String: ActiveSection] = [:]
    /// The Active filter's count: each workspace once across Running, Watching and Scheduled.
    var activeCount: Int { activeSectionById.count }
    /// Whether the workspace lands in any Active section.
    func isActiveWorkspace(_ id: String) -> Bool { activeSection(id) != nil }
    /// The Active filter's section for the workspace: the first that applies, nil when none does.
    func activeSection(_ id: String) -> ActiveSection? { activeSectionById[id] }
    /// The Active filter's rows for one section: pinned roots first, then the rest in the All
    /// list's order, without age tiers (a filtered list shows every match).
    func activeRows(_ kind: ActiveSection) -> [Workspace] {
        WorkspaceListLayout.sortRows(visibleWorkspaces.filter { activeSection($0.id) == kind }, activity)
    }
    /// The Active filter's rows wear their project whatever the grouping (flat mode's avatar).
    func activeBadge(_ w: Workspace) -> ProjectBadge? {
        w.parentWorkspaceId == nil ? ProjectBadge.of(w, configs: projectConfigs) : nil
    }
    var waitingCount: Int { visibleWorkspaces.filter { attention[$0.id]?.isWaiting == true }.count }
    var stoppedCount: Int { visibleWorkspaces.filter { if case .error? = attention[$0.id] { true } else { false } }.count }
    /// The Inbox badge: Waiting on you plus Stopped.
    var inboxBadgeCount: Int { let i = inbox; return i.waiting.count + i.stopped.count }

    /// The project config each `projects/list` pair carries, by path.
    private(set) var projectConfigs: [String: JSONValue] = [:]
    private var trustedNow: Set<String> = []

    /// Top-level user projects: the ones a new workspace can start in (ProjectContext.tsx filters
    /// system projects; sub-projects share their parent's checkout).
    var creatableProjects: [Project] { Self.creatable(projects, configs: projectConfigs) }

    static func creatable(_ projects: [Project], configs: [String: JSONValue]) -> [Project] {
        user(projects, configs: configs).filter { configs[$0.path]?["parentProjectPath"]?.string == nil }
    }

    /// Every project the user added, sub-projects included: the Projects sheet lists and removes
    /// these (removing a sub-project only unlinks it).
    var userProjects: [Project] { Self.user(projects, configs: projectConfigs) }

    static func user(_ projects: [Project], configs: [String: JSONValue]) -> [Project] {
        projects.filter { configs[$0.path]?["projectKind"]?.string != "system" && $0.path != "_scratch" }
    }

    func parentProject(of path: String) -> String? {
        guard let parent = projectConfigs[path]?["parentProjectPath"]?.string, !parent.isEmpty else { return nil }
        return parent
    }

    /// nil while the project list has not loaded the project (the server then decides).
    func isTrusted(_ path: String) -> Bool? {
        if trustedNow.contains(path) { return true }
        guard let c = projectConfigs[path] else { return nil }
        return c["trusted"]?.bool == true
    }

    /// useCreationWorkspace's trust dialog: `projects.setTrust {projectPath, trusted: true}`, then a
    /// best-effort project refresh.
    func trust(_ path: String) async throws {
        _ = try await client.call("projects/setTrust", ["projectPath": .string(path), "trusted": true])
        trustedNow.insert(path)
        if let p = try? await client.call("projects/list") { setProjects(p) }
    }

    /// ProjectContext's refreshProjects after a Settings write that changes a project's config
    /// (trust, runtimes): New Chat reads these configs. The list read after the write is the
    /// server's word on trust, so the trust made here earlier no longer stands in for it.
    func syncProjects() async {
        guard let p = try? await client.call("projects/list") else { return }
        trustedNow.removeAll()
        setProjects(p)
    }

    private func setProjects(_ p: JSONValue) {
        var configs: [String: JSONValue] = [:]
        projects = (p.array ?? []).compactMap { pair in
            guard let path = pair[0]?.string else { return nil }
            configs[path] = pair[1] ?? .null
            return Self.project(path, pair[1])
        }
        projectConfigs = configs
        // An older project list must not hide a workspace whose project was made since it was read.
        workspaces.forEach(addProject(of:))
    }

    private static func project(_ path: String, _ config: JSONValue?) -> Project {
        let custom = config?["displayName"]?.string?.trimmingCharacters(in: .whitespaces)
        return Project(path: path, name: custom?.isEmpty == false ? custom! : URL(fileURLWithPath: path).lastPathComponent)
    }

    /// ProjectContext.addProject: a project the server just added is listed at once, so a chat
    /// can start in it before the next `projects/list`.
    func added(_ added: ProjectManagement.Added) {
        projectConfigs[added.path] = added.config
        trustedNow.remove(added.path)
        let p = Self.project(added.path, added.config)
        if let i = projects.firstIndex(where: { $0.path == added.path }) { projects[i] = p } else { projects.append(p) }
    }

    /// GitInitBanner's git init, but only in a trusted project: the server commits in the folder,
    /// which runs an existing repository's hooks. An untrusted project returns false unless
    /// `trusting` says the user confirmed, which trusts it first.
    func gitInit(_ path: String, trusting: Bool) async throws -> Bool {
        if isTrusted(path) != true {
            guard trusting else { return false }
            try await trust(path)
        }
        try await ProjectManagement.gitInit(client, path: path)
        return true
    }

    /// The web's removal: `projects.remove`, then the projects and workspaces read again (a
    /// forced removal deleted the project's workspaces too).
    func removeProject(_ path: String, force: Bool) async throws {
        try await ProjectManagement.remove(client, path: path, force: force)
        // The refresh re-adds the project of every workspace still listed here, and the
        // deletion events of a forced removal may not have arrived yet. Through setWorkspaces,
        // so the removed chats' watchers and navigation are cleaned up as for any removal.
        setWorkspaces(workspaces.filter { $0.projectPath != path })
        projects.removeAll { $0.path == path }
        projectConfigs[path] = nil
        // A project re-added at this path starts untrusted on the server.
        trustedNow.remove(path)
        await refresh()
    }

    func workspace(_ id: String) -> Workspace? { workspaces.first { $0.id == id } }

    /// The chat list preferences of this server (`ListPreferences`), set by the app from its config.
    var preferences = ListPreferences() { didSet { if preferences != oldValue { syncRows() } } }

    var sections: [WorkspaceSection] {
        WorkspaceListLayout.sections(projects: projects, workspaces: workspaces, activity: activity, preferences: preferences)
    }

    /// src/common/utils/pin.ts comparePinnedOrder: pinnedAt ascending (new pins append), then id.
    static func pinnedOrder(_ a: Workspace, _ b: Workspace) -> Bool {
        let (x, y) = (Workspace.ms(a.pinnedAt), Workspace.ms(b.pinnedAt))
        return x != y ? x < y : a.id < b.id
    }

    /// Recency descending, then createdAt descending, name and id (the web's tie-breakers).
    /// Without activity the web's recency is the creation or unarchive time.
    static func sortByRecency(_ ws: [Workspace], _ activity: [String: WorkspaceActivity]) -> [Workspace] {
        ws.sorted { a, b in
            let (ra, rb) = (recencyMs(a, activity), recencyMs(b, activity))
            if ra != rb { return ra > rb }
            let (ca, cb) = (a.createdAt ?? .distantPast, b.createdAt ?? .distantPast)
            if ca != cb { return ca > cb }
            return a.name != b.name ? a.name < b.name : a.id < b.id
        }
    }

    /// The web's `workspaceRecency` (epoch ms).
    static func recencyMs(_ w: Workspace, _ activity: [String: WorkspaceActivity]) -> Double {
        activity[w.id]?.recency.map { $0.timeIntervalSince1970 * 1000 }
            ?? max((w.createdAt?.timeIntervalSince1970 ?? 0) * 1000, Workspace.ms(w.unarchivedAt))
    }

    func start() {
        guard tasks.isEmpty else { return }
        tasks.append(Task { [weak self] in await self?.refresh() })
        tasks.append(Task { [weak self] in await self?.followMetadata() })
        tasks.append(Task { [weak self] in await self?.followActivity() })
        tasks.append(clock.watchdog { [weak self] in self?.checkStreams() })
    }

    func stop() {
        tasks.forEach { $0.cancel() }
        tasks = []
        catchUp?.cancel()
        activityRetry?.cancel()
        rescan?.cancel()
        watchers.values.forEach { $0.cancel() }
        watchers = [:]
    }

    /// Metadata events counted as they arrive, so a refresh can tell which ones are newer than its
    /// `workspace/list` snapshot (the list may answer after an event changed the same workspace).
    private var metadataSeq = 0
    private var lastSnapshotSeq = 0
    private var refreshing = 0
    private var eventLog: [(seq: Int, id: String, workspace: Workspace?)] = []
    /// The newest metadata event about each workspace, so a failed pin does not undo it.
    private var lastEventSeq: [String: Int] = [:]
    /// The same for activity events over `workspace/activity/list`.
    private var activitySeq = 0
    private var activityLog: [(seq: Int, id: String, activity: WorkspaceActivity?)] = []

    /// Activity lists in request order: an older one that answers after a newer one was applied
    /// is dropped (refresh and reconcile ask separately and may be answered out of order).
    private var activityListTicket = 0
    private var appliedActivityTicket = 0

    private func endRefreshing() {
        refreshing -= 1
        if refreshing == 0 {
            eventLog = []
            activityLog = []
        }
    }

    /// Applies a `workspace/activity/list` reply with the events since it was requested on top;
    /// false when a newer list was applied first.
    private func applyActivityList(_ snapshot: [String: JSONValue], ticket: Int, since startSeq: Int) -> Bool {
        guard ticket > appliedActivityTicket else { return false }
        appliedActivityTicket = ticket
        var act: [String: WorkspaceActivity] = [:]
        for (k, v) in snapshot { act[k] = WorkspaceActivity(json: v) }
        for e in activityLog where e.seq > startSeq { act[e.id] = e.activity }
        activity = act
        return true
    }

    func refresh() async {
        refreshing += 1
        defer { endRefreshing() }
        let startSeq = metadataSeq
        let startActivitySeq = activitySeq
        do {
            setProjects(try await client.call("projects/list"))
            let w = try await client.call("workspace/list", [:])
            // A metadata snapshot since the request is newer than this list: keep it. Otherwise
            // replay the events that arrived meanwhile on top of the list, so a workspace created or
            // archived elsewhere is not undone.
            if lastSnapshotSeq <= startSeq {
                var merged = (w.array ?? []).compactMap(Workspace.init(json:))
                for e in eventLog where e.seq > startSeq { Self.apply(e.id, e.workspace, to: &merged) }
                setWorkspaces(merged)
            }
            activityListTicket += 1
            let ticket = activityListTicket
            let a = try await client.call("workspace/activity/list")
            // `null` means the server could not read activity, not that every workspace is idle.
            if let snapshot = a.object, applyActivityList(snapshot, ticket: ticket, since: startActivitySeq) {
                for (id, a) in activity where a.streaming { startWatch(id, live: false) }
            }
            loaded = true
            error = nil
            await withTaskGroup(of: Void.self) { g in
                g.addTask { await self.scanAttention() }
                g.addTask { await self.refreshDiffStats() }
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func followMetadata() async {
        while !Task.isCancelled {
            do {
                for try await ev in metadataStream.attach(client.subscribe("workspace/onMetadata", [:], progress: metadataStream.progress)) { applyMetadata(ev) }
            } catch {}
            // A stopped loop leaves the stream to the loop of a restart.
            if Task.isCancelled { return }
            metadataStream.detach()
            await clock.sleep(.seconds(3))
        }
    }

    /// One `workspace/onMetadata` event.
    func applyMetadata(_ ev: JSONValue) {
        metadataSeq += 1
        if ev["type"]?.string == "snapshot" {
            lastSnapshotSeq = metadataSeq
            setWorkspaces((ev["workspaces"]?.array ?? []).compactMap(Workspace.init(json:)))
        } else if let id = ev["workspaceId"]?.string {
            // An archived workspace leaves the list (workspace/list returns live ones only).
            let w = ev["metadata"].flatMap(Workspace.init(json:)).flatMap { $0.isArchived ? nil : $0 }
            if refreshing > 0 { eventLog.append((metadataSeq, id, w)) }
            lastEventSeq[id] = metadataSeq
            let previous = taskStatuses[id]
            taskStatuses[id] = w?.raw["taskStatus"]?.string
            if let w {
                Self.apply(id, w, to: &workspaces)
                addProject(of: w)
            } else {
                setWorkspaces(workspaces.filter { $0.id != id })
            }
            // Launching or resuming a task starts a stopped devcontainer: re-probe so a gated
            // badge returns once the runtime runs (web RuntimeStatusStore.hasDisplayedRuntimeChange).
            if let w, w.runtime == .devcontainer, taskStatuses[id] != previous { retryDiffStats() }
        }
    }

    /// Re-probes the runtime statuses and the badges off the metadata stream: a gated devcontainer
    /// whose task just launched picks its badge back up without reopening the list.
    private func retryDiffStats() {
        diffStatsRetry?.cancel()
        diffStatsRetry = Task {
            // A probe in flight may have read the runtime before this change started it.
            await self.diffStatsRun?.value
            guard !Task.isCancelled else { return }
            await self.refreshDiffStats()
        }
    }

    /// One metadata event: the workspace's new metadata, or nil when it is gone.
    private static func apply(_ id: String, _ w: Workspace?, to list: inout [Workspace]) {
        if let w {
            if let i = list.firstIndex(where: { $0.id == id }) { list[i] = w } else { list.append(w) }
        } else {
            list.removeAll { $0.id == id }
        }
    }

    private func followActivity() async {
        while !Task.isCancelled {
            // The subscription sends changes only, so a turn that started or ended before it
            // attached shows up only in a list read after that (WorkspaceStore.runActivitySubscription).
            // Its events wait until that list is applied. The catch-up runs beside the stream rather
            // than in `opened`, which holds the reading back: its scans can outlast the watchdog's
            // timeout while healthy heartbeats wait.
            let opened: @MainActor @Sendable () async -> Void = { [weak self] in
                guard let self else { return }
                catchUp?.cancel()
                activityRetry?.cancel()
                catchUp = Task { if !(await self.reconcileActivity()), !Task.isCancelled { self.retryActivityList() } }
            }
            do {
                for try await ev in activityStream.attach(client.subscribe("workspace/activity/subscribe", progress: activityStream.progress, opened: opened)) {
                    await catchUp?.value
                    await applyActivity(ev)
                }
            } catch {}
            // A stopped loop leaves the stream to the loop of a restart.
            if Task.isCancelled { return }
            activityStream.detach()
            await clock.sleep(.seconds(3))
        }
    }

    /// Reads the activity list again until the server answers. Apart from `catchUp`, which holds the
    /// events back: a server that keeps failing must not stop the live updates.
    private func retryActivityList() {
        activityRetry = Task {
            var delay: TimeInterval = 3
            repeat {
                await clock.sleep(.seconds(delay))
                delay = min(delay * 2, 60)
                guard !Task.isCancelled else { return }
            } while !(await reconcileActivity())
        }
    }

    /// Restarts an activity stream that went silent (see `StreamWatchdog`), and the metadata
    /// stream with it: that one carries no heartbeat, so a silent activity stream from the same
    /// server is the sign it may be dead too, and its restart opens with a fresh snapshot. The
    /// activity restart reconciles on open. Runs every `StreamWatchdog.checkInterval` and when
    /// the app returns to the foreground.
    func checkStreams() {
        // The activity loop waits for the replay of a finished turn, so a dead one would hold up
        // every later event.
        let heartbeats = activityStream.hasHeartbeats
        for replay in replays.values { replay.endIfSilent(expectingHeartbeats: heartbeats) }
        if activityStream.endIfSilent() { metadataStream.end() }
        rescanMissed()
    }

    /// One `workspace/activity/subscribe` event.
    func applyActivity(_ ev: JSONValue) async {
        guard ev["type"]?.string == "activity", let id = ev["workspaceId"]?.string else { return }
        let before = activity[id]
        let wasStreaming = before?.streaming ?? false
        var a = ev["activity"].flatMap { $0.isNull ? nil : WorkspaceActivity(json: $0) }
        // WorkspaceStore.applyWorkspaceActivitySnapshot: a transientGoalOnly event overlays a live
        // goal on a stale baseline, so only its goal replaces what is shown.
        if ev["activity"]?["transientGoalOnly"]?.bool == true, var merged = before {
            merged.goal = a?.goal
            a = merged
        }
        activitySeq += 1
        if refreshing > 0 { activityLog.append((activitySeq, id, a)) }
        activity[id] = a
        let streaming = activity[id]?.streaming == true
        if !wasStreaming, streaming { startWatch(id, live: true) }
        if wasStreaming, !streaming {
            stopWatch(id)
            // The freed watcher goes to a running chat that found none.
            for w in visibleWorkspaces where activity[w.id]?.streaming == true { startWatch(w.id, live: false) }
            // App.tsx: a turn that completes while its chat is visible counts as read.
            if isOnScreen(id) { markRead(id) }
            await scan(id, live: true, compaction: before?.isCompaction == true)
            offerLikely()
        }
    }

    /// False when the list could not be read, so the caller asks again. The server answers `null`
    /// when its own read failed.
    @discardableResult
    func reconcileActivity() async -> Bool {
        refreshing += 1
        defer { endRefreshing() }
        activityListTicket += 1
        let ticket = activityListTicket
        let since = activitySeq
        guard let snapshot = (try? await client.call("workspace/activity/list"))?.object else { return false }
        let old = activity
        // Before any list (the first connection) there is nothing to compare: refresh scans.
        let compare = appliedActivityTicket > 0
        // The server answers again: chats missed while it did not need no further wait.
        rescanDelay = 0
        nextRescan = .distantPast
        guard applyActivityList(snapshot, ticket: ticket, since: since) else { return true }
        let act = activity
        // A turn ended while disconnected: it was streaming, or it ran and ended unseen (recency moved).
        let finished = compare ? act.filter { id, a in !a.streaming && (old[id]?.streaming == true || old[id]?.recency != a.recency) }.map(\.key) : []
        for id in watchers.keys where act[id]?.streaming != true { stopWatch(id) }
        for (id, a) in act where a.streaming { startWatch(id, live: false) }
        // What changed while disconnected is a snapshot: it is not alerted.
        await scanAll(finished.compactMap(workspace))
        if scanComplete { offerLikely() }
        return true
    }

    private func addProject(of w: Workspace) {
        guard !w.projectPath.isEmpty, !w.isScratch, !projects.contains(where: { $0.path == w.projectPath }) else { return }
        projects.append(Project(path: w.projectPath, name: w.projectName))
    }

    /// Called with each workspace that was listed and is gone (archived or removed elsewhere).
    var onRemoved: (String) -> Void = { _ in }

    /// Replaces the list; drops state of workspaces no longer in it and reports them.
    private func setWorkspaces(_ new: [Workspace]) {
        let ids = Set(new.map(\.id))
        let gone = workspaces.map(\.id).filter { !ids.contains($0) }
        workspaces = new
        // A project created elsewhere arrives only as its workspaces' path.
        workspaces.forEach(addProject(of:))
        // The snapshot is what the taskStatus retry compares against: seeding it here keeps a
        // workspace's first event after a refresh from looking like a task-status change.
        for w in new { taskStatuses[w.id] = w.raw["taskStatus"]?.string }
        attention = attention.filter { ids.contains($0.key) }
        scannedRecency = scannedRecency.filter { ids.contains($0.key) }
        lastEventSeq = lastEventSeq.filter { ids.contains($0.key) }
        for id in gone {
            stopWatch(id)
            tracker.forget(id)
        }
        gone.forEach(onRemoved)
    }

    /// Workspaces the current attention pass has not replayed yet, for "Checking n more workspaces".
    private(set) var scanPending = 0
    /// A full pass finished since this store started: only then can the Inbox say nothing needs you.
    private(set) var scanComplete = false
    /// The activity `recency` (ms, -1 when none) each workspace had when its replay finished: an
    /// unchanged workspace is not replayed again (docs/03 §2).
    private var scannedRecency: [String: Double] = [:]

    private func recencyKey(_ id: String) -> Double {
        activity[id]?.recency.map { $0.timeIntervalSince1970 * 1000 } ?? -1
    }

    /// The server has no Inbox. Replay even old workspaces so a long-standing question still counts.
    func scanAttention() async {
        // Side chats are ephemeral and hidden like in Search: opening one from the Inbox would
        // skip the discard-on-leave lifecycle the desktop gives them. Sub-agent rows are hidden
        // too; a turn that ends in one is still scanned live.
        let ordered = visibleWorkspaces
            .filter { scannedRecency[$0.id] != recencyKey($0.id) }
            .sorted { (activity[$0.id]?.recency ?? .distantPast) > (activity[$1.id]?.recency ?? .distantPast) }
        scanPending = ordered.count
        await scanAll(ordered) { self.scanPending = max(0, self.scanPending - 1) }
        scanPending = 0
        scanComplete = true
        offerLikely()
    }

    /// Told the chats most likely to be opened next, whenever that or their activity changes:
    /// those that wait for the user, then the most recent.
    @ObservationIgnored var onLikely: (([(id: String, recency: Double)]) -> Void)?

    /// Told each chat whose running turn stopped for the user, which no activity event says.
    @ObservationIgnored var onAsked: (String) -> Void = { _ in }

    private func offerLikely() {
        guard let onLikely else { return }
        let waiting = { (w: Workspace) in self.attention[w.id]?.isWaiting == true }
        let recent = visibleWorkspaces.filter { activity[$0.id]?.recency != nil }.sorted { recencyKey($0.id) > recencyKey($1.id) }
        onLikely((recent.filter(waiting) + recent.filter { !waiting($0) }).map { ($0.id, recencyKey($0.id)) })
    }

    @ObservationIgnored private var scanning: Set<String> = []
    @ObservationIgnored private var rescan: Task<Void, Never>?
    @ObservationIgnored private var rescanDelay: TimeInterval = 0
    @ObservationIgnored private var nextRescan = Date.distantPast

    /// Idle chats whose newest activity no finished replay covers: it failed, stalled or was cut
    /// off when the app was suspended. No event announces them again, so their question would stay
    /// hidden until a manual refresh.
    private var missedScans: [Workspace] {
        visibleWorkspaces.filter { !scanning.contains($0.id) && activity[$0.id]?.streaming != true && scannedRecency[$0.id] != recencyKey($0.id) }
    }

    /// Replays the missed chats, less often while some keep failing.
    private func rescanMissed() {
        guard scanComplete, refreshing == 0, rescan == nil, clock.now() >= nextRescan else { return }
        let missed = missedScans
        guard !missed.isEmpty else { return }
        rescan = Task {
            await scanAll(missed)
            rescanDelay = missedScans.isEmpty ? 0 : min(max(rescanDelay * 2, 5), 300)
            nextRescan = clock.now().addingTimeInterval(rescanDelay)
            rescan = nil
        }
    }

    /// False once the server answered 404 for `workspace/readWaits`: it is older than that route.
    @ObservationIgnored private var readsWaits = true

    /// Reads what each chat waits for, over one connection. A full replay per chat downloaded
    /// tens of megabytes at every launch, and everything else waited behind them on a slow link.
    /// A chat the reply misses stays among `missedScans`.
    private func scanAll(_ chats: [Workspace], each: @escaping @MainActor @Sendable () -> Void = {}) async {
        guard !chats.isEmpty else { return }
        if readsWaits, openChat == nil {
            do {
                // The route takes up to 1000 chats at once.
                for start in stride(from: 0, to: chats.count, by: 500) {
                    try await readWaits(Array(chats[start..<min(start + 500, chats.count)]), each: each)
                }
                return
            } catch APIError.http(404, _) { readsWaits = false } catch { return }
        }
        await forEachRPC(chats) { await self.scan($0.id); each() }
    }

    private func readWaits(_ chats: [Workspace], each: () -> Void) async throws {
        var started: [String: ScanStart] = [:]
        for chat in chats { started[chat.id] = startScan(chat.id) }
        defer { started.keys.forEach { scanning.remove($0) } }
        // In the caller's order, newest first: the server answers roughly in it.
        let ids = JSONValue.array(chats.map(\.id).filter { started[$0] != nil }.map { .string($0) })
        let reply = openReplay { client.subscribe("workspace/readWaits", ["workspaceIds": ids], progress: $0) }
        defer { closeReplay(reply.stream) }
        for try await ev in reply.events {
            guard let id = ev["workspaceId"]?.string, let start = started.removeValue(forKey: id) else { continue }
            let replay = ChatReplay()
            for event in ev["events"]?.array ?? [] { replay.applyEvent(event) }
            await finishScan(id, start, replay)
            scanning.remove(id)
            each()
        }
    }

    /// What must still hold when a chat's replay arrives.
    private struct ScanStart { var recency: Double; var writes: Int? }

    /// Nil for a chat this server does not list.
    private func startScan(_ id: String) -> ScanStart? {
        // Only workspaces this server lists: a chat of the previous server can still ask on its way out.
        guard let w = workspace(id), !w.isSideChat else { attention[id] = nil; return nil }
        scanning.insert(id)
        // Until this replay finishes the chat counts as missed (`missedScans`).
        scannedRecency[id] = nil
        return ScanStart(recency: recencyKey(id), writes: attentionWrites[id])
    }

    /// Replays a chat once to read what it waits for. A `live` scan follows a turn end this
    /// client saw and may alert; any other scan only records the state.
    func scan(_ id: String, live: Bool = false, compaction: Bool = false) async {
        guard let start = startScan(id) else { return }
        defer { scanning.remove(id) }
        let replay = ChatReplay()
        let events = openReplay(id)
        defer { closeReplay(events.stream) }
        do {
            for try await ev in events.events {
                replay.applyEvent(ev)
                if replay.caughtUp || replay.replayFailed { break }
            }
        } catch { return }
        await finishScan(id, start, replay, live: live, compaction: compaction)
    }

    private func finishScan(_ id: String, _ start: ScanStart, _ replay: ChatReplay, live: Bool = false, compaction: Bool = false) async {
        // Keep the last answer when the replay did not finish, and never revive a removed workspace.
        guard replay.caughtUp, workspaceIds.contains(id) else { return }
        // A watcher (or another scan) wrote while this replayed: its answer is newer.
        guard attentionWrites[id] == start.writes else { return }
        var now = Self.observation(replay)
        now.wasCompaction = now.wasCompaction || compaction
        setAttention(id, now.attention)
        scannedRecency[id] = start.recency
        if live { alert(id, now, turnEnded: true) } else { tracker.snapshot(id, now.attention) }
        if case .planReady? = now.attention { await loadPlanSummary(id) } else { planSummaries[id] = nil }
    }

    /// The plan file's heading and step count, for the Inbox's "Plan ready · n steps" row.
    private(set) var planSummaries: [String: PlanSummary] = [:]

    private func loadPlanSummary(_ id: String) async {
        if let plan = try? await WorkspaceActions.plan(id, call: client.call) {
            planSummaries[id] = PlanSummary(plan.content)
        }
    }

    /// A live watcher needs only the wait, not the final text of a potentially long turn.
    private static func waiting(_ replay: ChatReplay) -> Attention? {
        if let a = replay.openApproval { return .approval(ChatFormat.firstLine(a.script)) }
        if let q = replay.pendingQuestion { return .question(q.questions.first?.question ?? "") }
        if !replay.isStreaming, let plan = replay.latestPlan { return .planReady(plan.input["title"]?.string ?? "Plan") }
        return nil
    }

    static func observation(_ replay: ChatReplay) -> WorkspaceObservation {
        // Persisted errors ride on the last message, not in `lastError`.
        let error = replay.lastError ?? (replay.isStreaming ? nil : replay.messages.last?.failure?.message)
        let last = replay.messages.last(where: { $0.role == .assistant })
        var now = WorkspaceObservation(attention: waiting(replay) ?? error.map(Attention.error), finalText: last?.text)
        if case .summary? = last?.compaction { now.wasCompaction = true }
        return now
    }

    private func alert(_ id: String, _ now: WorkspaceObservation, turnEnded: Bool) {
        if let a = tracker.observe(id, now, turnEnded: turnEnded, workspace: workspace(id), onScreen: isOnScreen(id), enabled: enabledAlerts(), notify: workspaceNotify(id)) {
            onAlert(a)
        }
    }

    /// The full chat replay scans and watchers read; tests replace it.
    @ObservationIgnored var openChat: ((String) -> AsyncThrowingStream<JSONValue, Error>)?
    /// `waits` detail: without it every watched turn also streams each word and command output here.
    private func chatEvents(_ id: String, _ progress: @escaping @Sendable () -> Void) -> AsyncThrowingStream<JSONValue, Error> {
        openChat?(id) ?? client.subscribe("workspace/onChat", ["workspaceId": .string(id), "mode": ["type": "full"], "detail": "waits"], progress: progress)
    }

    /// The open replays, so `checkStreams` can end one whose connection died without failing.
    @ObservationIgnored private var replays: [ObjectIdentifier: WatchedStream] = [:]

    private func openReplay(_ id: String) -> (stream: WatchedStream, events: AsyncThrowingStream<JSONValue, Error>) {
        openReplay { chatEvents(id, $0) }
    }

    private func openReplay(_ open: (@escaping @Sendable () -> Void) -> AsyncThrowingStream<JSONValue, Error>)
        -> (stream: WatchedStream, events: AsyncThrowingStream<JSONValue, Error>) {
        let stream = WatchedStream(clock: clock)
        replays[ObjectIdentifier(stream)] = stream
        return (stream, stream.attach(open(stream.progress)))
    }

    private func closeReplay(_ stream: WatchedStream) {
        stream.end()
        replays[ObjectIdentifier(stream)] = nil
    }

    /// Only live starts have a previous snapshot to compare the first event against.
    private func startWatch(_ id: String, live: Bool) {
        guard watchers[id] == nil, watchers.count < Self.watcherLimit else { return }
        watchers[id] = Task { [weak self] in
            var live = live
            while true {
                await self?.watch(id, live: live)
                // A stream ends on any transport loss, and nothing else replaces a watcher while
                // its turn streams (stopWatch cancels it when the turn ends).
                live = false
                try? await Task.sleep(for: self?.watchRetryDelay ?? .zero)
                guard !Task.isCancelled else { return }
                guard let self, activity[id]?.streaming == true, workspaceIds.contains(id) else {
                    self?.watchers[id] = nil
                    return
                }
            }
        }
    }

    private func stopWatch(_ id: String) {
        watchers.removeValue(forKey: id)?.cancel()
    }

    private func watch(_ id: String, live: Bool) async {
        let replay = ChatReplay()
        var last: WorkspaceObservation?
        let events = openReplay(id)
        defer { closeReplay(events.stream) }
        do {
            for try await ev in events.events {
                let type = ev["type"]?.string ?? ""
                // Neither text deltas nor bash output change what a background chat waits for.
                guard !type.hasSuffix("-delta"), type != "bash-output" else { continue }
                replay.applyEvent(ev)
                guard replay.caughtUp else { continue }
                let waiting = Self.waiting(replay)
                let now = WorkspaceObservation(attention: waiting)
                guard now != last, workspaceIds.contains(id) else { continue }
                if waiting != nil || attention[id]?.isWaiting == true { setAttention(id, waiting) }
                if waiting != nil {
                    onAsked(id)
                    offerLikely()
                }
                if live || last != nil { alert(id, now, turnEnded: false) } else { tracker.snapshot(id, waiting) }
                last = now
            }
        } catch {}
    }

    /// File names reach `awk` as `./`-prefixed arguments, never as options, assignments or shell
    /// text: a repository can hold untracked files with any name, and this runs when the list opens.
    /// Like the web's `canRunPassiveRuntimeCommand`, a devcontainer whose runtime is not running
    /// gets no command (executeBash calls ensureReady and would wake it): its last badge stays,
    /// and a metadata event or the next refresh picks it back up once the runtime runs.
    /// Overlapping calls (the list's start and the server turning connected both refresh) share
    /// one run: one runtime probe and one round of commands.
    func refreshDiffStats() async {
        if let run = diffStatsRun { return await run.value }
        let run = Task {
            await self.loadDiffStats()
            self.diffStatsRun = nil
        }
        diffStatsRun = run
        await run.value
    }

    private func loadDiffStats() async {
        let reviewBases = await WorkspaceInfoStore.reviewBases(client)
        let devcontainers = Set(workspaces.filter { !$0.isScratch && $0.runtime == .devcontainer }.map(\.id))
        var statuses: [String: String] = [:]
        if !devcontainers.isEmpty {
            // One call for every devcontainer workspace; the backend probes Docker labels only
            // and never wakes anything. A failed probe answers nothing: every devcontainer
            // stays gated with its last badge rather than risking a wake.
            if let map = try? await WorkspaceActions.runtimeStatuses(devcontainers.sorted(), call: client.call) {
                statuses = map.compactMapValues { $0.string }
            }
        }
        // A devcontainer that left the list drops out of the map with the next probe; a failed
        // probe keeps the last answers rather than hiding Stop on a network hiccup.
        runtimeStatuses = statuses
        await withTaskGroup(of: (String, (Int, Int)?).self) { g in
            for w in workspaces where !w.isScratch {
                // Read the runtime here, not from the ID set captured before the probe: a
                // devcontainer a metadata event added while getRuntimeStatuses ran has no probed
                // status, and an unprobed devcontainer gets no command either.
                if w.runtime == .devcontainer, statuses[w.id] != "running" { continue }
                let script = WorkspaceInfoStore.base(reviewBase: reviewBases[w.projectPath]) + #"; u=$(git ls-files --others --exclude-standard -z | while IFS= read -r -d '' f; do awk 'END {print NR}' "./$f" 2>/dev/null; done | awk '{s+=$1} END {print s+0}'); git diff --numstat "$b" | awk -v u="$u" '{a+=$1;d+=$2} END {print a+u, d+0}'"#
                g.addTask {
                    let r = try? await self.client.call("workspace/executeBash", ["workspaceId": .string(w.id), "script": .string(script), "options": ["timeout_secs": 10]])
                    var out = ""
                    if let o = r?["data"]?["output"]?.string { out = o } else if let o = r?["output"]?.string { out = o }
                    let n = out.split(whereSeparator: \.isWhitespace).compactMap { Int($0) }
                    return (w.id, n.count == 2 ? (n[0], n[1]) : nil)
                }
            }
            for await (id, v) in g { diffStats[id] = v.map { (added: $0.0, removed: $0.1) } }
        }
    }

    /// Re-probes one workspace's runtime status after a stop (getRuntimeStatuses never wakes a
    /// container). An answer without this workspace's string leaves it nil: a stale "running"
    /// must not keep offering Stop, and fail-closed beats fail-open.
    func refreshRuntimeStatus(_ id: String) async {
        guard let map = try? await WorkspaceActions.runtimeStatuses([id], call: client.call) else { return }
        runtimeStatuses[id] = map[id]?.string
    }

    /// WorkspaceMenuBar.handleStopRuntime's workspaceService.stopRuntime, nil while a stop of the
    /// workspace is in flight (a second tap sends nothing). On success the cached "running" is
    /// dropped at once, before the re-probe: the web invalidates the runtime status as soon as
    /// the stop answers (workspaceActionHandlers.ts), and a failed probe must not keep offering
    /// Stop off a stale "running".
    func stopRuntime(_ id: String) async throws -> WorkspaceActions.StopResult? {
        guard stoppingRuntime.insert(id).inserted else { return nil }
        defer { stoppingRuntime.remove(id) }
        let result = try await actions.stopRuntime(id)
        if result.success {
            forgetRuntimeStatus(id)
            await refreshRuntimeStatus(id)
        }
        return result
    }

    /// The web clears the cached running status the moment a stop succeeds
    /// (runtimeStatusStore.invalidateWorkspace), before its next probe.
    func forgetRuntimeStatus(_ id: String) {
        runtimeStatuses[id] = nil
    }

    /// Opening a workspace shows its failure, so that goes; a question or plan stays until the
    /// chat resolves it (the next scan decides).
    func clearAttention(_ id: String) {
        if case .error? = attention[id] { setAttention(id, nil) }
    }

    /// Counts each workspace's attention writes, so a scan can tell one happened while it replayed.
    @ObservationIgnored private var attentionWrites: [String: Int] = [:]

    private func setAttention(_ id: String, _ a: Attention?) {
        attention[id] = a
        attentionWrites[id, default: 0] += 1
    }

    /// The Inbox's three sections, newest first, over the visible rows (docs/03 §2).
    struct InboxSections {
        var waiting: [Workspace] = []
        var stopped: [Workspace] = []
        var finished: [Workspace] = []
        var isEmpty: Bool { waiting.isEmpty && stopped.isEmpty && finished.isEmpty }
    }

    var inbox: InboxSections {
        Self.inboxSections(visibleWorkspaces, attention: attention, activity: activity, isUnread: isUnread)
    }

    static func inboxSections(_ visible: [Workspace], attention: [String: Attention], activity: [String: WorkspaceActivity],
                              isUnread: (String) -> Bool) -> InboxSections {
        var out = InboxSections()
        for w in sortByRecency(visible, activity) {
            switch attention[w.id] {
            case .error?: out.stopped.append(w)
            case let a? where a.isWaiting: out.waiting.append(w)
            default:
                if activity[w.id]?.streaming != true, isUnread(w.id) { out.finished.append(w) }
            }
        }
        return out
    }

    // MARK: - Read state

    /// useWorkspaceUnread: activity newer than the read marker.
    func isUnread(_ id: String) -> Bool { Self.isUnread(recency: activity[id]?.recency, lastRead: lastRead[id]) }

    static func isUnread(recency: Date?, lastRead: Double?) -> Bool {
        guard let lastRead, let recency else { return false }
        return recency.timeIntervalSince1970 * 1000 > lastRead
    }

    func markRead(_ id: String, at date: Date = Date()) { setLastRead(id, date.timeIntervalSince1970 * 1000) }

    /// AgentListItem's "Mark unread": the marker goes back to 0, so any activity is unseen.
    func markUnread(_ id: String) { setLastRead(id, 0) }

    private func setLastRead(_ id: String, _ ms: Double) {
        lastRead[id] = ms
        rowsChanged()
        defaults.set(lastRead, forKey: readKey)
    }

    // MARK: - Actions

    /// WorkspaceTitleEditContext.confirmEdit: trimmed, unchanged titles are not sent.
    func updateTitle(_ w: Workspace, to input: String) async throws {
        switch WorkspaceActions.titleEdit(input, current: w.displayName) {
        case .unchanged: return
        case .empty: throw APIError.rejected("Title cannot be empty")
        case .title(let t): try await actions.updateTitle(w.id, t)
        }
    }

    /// Pins like WorkspaceContext.setWorkspacePinned: the row moves at once (a new pin goes last,
    /// after the newest pinnedAt) and moves back if the server refuses.
    func setPinned(_ id: String, _ pinned: Bool) async throws {
        guard !pinning.contains(id), let i = workspaces.firstIndex(where: { $0.id == id }), workspaces[i].isPinned != pinned else { return }
        // One request at a time: two overlapping refusals would roll back to the first's guess.
        pinning.insert(id)
        defer { pinning.remove(id) }
        let prior = workspaces[i].pinnedAt
        let seq = metadataSeq
        if pinned {
            let newest = workspaces.compactMap { $0.isPinned ? Workspace.ms($0.pinnedAt) : nil }.max() ?? 0
            let ms = max(Date().timeIntervalSince1970 * 1000, newest + 1)
            workspaces[i].pinnedAt = XumTimestamp.string(Date(timeIntervalSince1970: ms / 1000))
        } else {
            workspaces[i].pinnedAt = nil
        }
        do {
            try await actions.setPinned(id, pinned)
        } catch {
            // The server may have applied it and lost only the reply: its event is newer than `prior`.
            let newer = lastSnapshotSeq > seq || (lastEventSeq[id] ?? 0) > seq
            if !newer, let j = workspaces.firstIndex(where: { $0.id == id }) { workspaces[j].pinnedAt = prior }
            throw error
        }
    }

    /// A pin may disappear while the user is arranging the others. Never re-pin it or include
    /// newly arrived chats that were not part of the edit.
    func reorderPinned(_ ids: [String]) async throws {
        let live = Set(workspaces.filter(\.isPinned).map(\.id))
        let order = ids.filter(live.contains)
        guard order.count > 1 else { return }
        guard pinning.isDisjoint(with: order) else { throw APIError.rejected("A pin change is still in progress.") }
        pinning.formUnion(order)
        defer { pinning.subtract(order) }
        try await actions.reorderPinned(order)
    }

    /// useArchiveWorkspaceConfirmation.requestArchive's preflight; nil while an archive of the
    /// workspace is in flight.
    func preflightArchive(_ id: String) async throws -> WorkspaceActions.Preflight? {
        guard archiving.insert(id).inserted else { return nil }
        // performArchive marks it again before its first await, so no second request slips in.
        defer { archiving.remove(id) }
        return try await actions.preflightArchive(id)
    }

    func regenerateTitle(_ id: String) async throws {
        guard !generatingTitle.contains(id) else { return }
        generatingTitle.insert(id)
        defer { generatingTitle.remove(id) }
        try await actions.regenerateTitle(id)
    }

    /// The row's live state, filled from the store now and kept current by `syncRows`.
    func rowState(_ id: String) -> WorkspaceRowState {
        if let state = rowStates[id] { return state }
        let state = WorkspaceRowState()
        fill(state, id)
        rowStates[id] = state
        return state
    }

    private func rowsChanged() {
        guard rowSync == nil else { return }
        rowSync = Task { [weak self] in
            try? await Task.sleep(for: Self.rowSyncInterval)
            guard !Task.isCancelled else { return }
            self?.syncRows()
        }
    }

    /// Brings the list's sections, counts and row states up to date, writing only what differs.
    func syncRows() {
        rowSync?.cancel()
        rowSync = nil
        let sections = sections
        if sections != listSections { listSections = sections }
        delegated = WorkspaceTree.delegatedActivity(workspaces, activity: activity, hideSubAgents: preferences.hideSubAgents)
        let activeById = Dictionary(uniqueKeysWithValues: visibleWorkspaces.compactMap { w in
            ActiveSection.of(w, activity: activity[w.id], delegated: delegated[w.id] ?? DelegatedActivity()).map { (w.id, $0) }
        })
        if activeById != activeSectionById { activeSectionById = activeById }
        let s = ListSummary(active: activeById.count, waiting: waitingCount, badge: inboxBadgeCount)
        if s != summary { summary = s }
        // ui.sidebarHideSubAgents: no sub-agent rows under a root; each says what its hidden ones do
        // instead. Pinned created workspaces stay. A created workspace's own tree is built too, for the
        // Active filter, which lists it as a row of its own.
        let children = WorkspaceTree.build(roots: sections.flatMap(\.filterItems), all: workspaces, activity: activity,
                                           retained: preferences.hideSubAgents ? [] : retention.headers(activity: activity),
                                           hideSubAgents: preferences.hideSubAgents)
        hiddenSummaries = preferences.hideSubAgents ? WorkspaceTree.subAgentsSummary(workspaces, activity: activity) : [:]
        var kept = retention
        kept.update(children, activity: activity)
        if kept != retention { retention = kept }
        if children != listChildren { listChildren = children }
        rowStates = rowStates.filter { workspaceIds.contains($0.key) || activity[$0.key] != nil }
        for (id, state) in rowStates { fill(state, id) }
    }

    private func fill(_ state: WorkspaceRowState, _ id: String) {
        state.update(activity: activity[id], attention: attention[id], diff: diffStats[id],
                     unread: isUnread(id), delegated: delegated[id] ?? DelegatedActivity(),
                     hiddenSubAgents: hiddenSummaries[id]?.text(ownRunIds: activity[id]?.activeWorkflowRunIds ?? []))
    }

    /// Adds a workspace the server just made (a fork) before its metadata event arrives.
    func upsert(_ w: Workspace) {
        if let i = workspaces.firstIndex(where: { $0.id == w.id }) { workspaces[i] = w } else { workspaces.append(w) }
        addProject(of: w)
        taskStatuses[w.id] = w.raw["taskStatus"]?.string
    }
}

/// One Workspaces row's live part (see `WorkspaceListStore.listSections`).
@Observable
final class WorkspaceRowState {
    private(set) var activity: WorkspaceActivity?
    private(set) var attention: Attention?
    private(set) var diff: (added: Int, removed: Int)?
    private(set) var unread = false
    private(set) var delegated = DelegatedActivity()
    /// What the row's hidden sub-agents and workflows do, with `ui.sidebarHideSubAgents` on.
    private(set) var hiddenSubAgents: String?

    fileprivate func update(activity: WorkspaceActivity?, attention: Attention?, diff: (added: Int, removed: Int)?,
                            unread: Bool, delegated: DelegatedActivity, hiddenSubAgents: String?) {
        if self.activity != activity { self.activity = activity }
        if self.attention != attention { self.attention = attention }
        if self.diff?.added != diff?.added || self.diff?.removed != diff?.removed { self.diff = diff }
        if self.unread != unread { self.unread = unread }
        if self.delegated != delegated { self.delegated = delegated }
        if self.hiddenSubAgents != hiddenSubAgents { self.hiddenSubAgents = hiddenSubAgents }
    }
}
