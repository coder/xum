import Foundation

/// The chat list preferences the web sidebar reads from the server-synced `userPreferences`
/// (src/common/config/schemas/userPreferences.ts), with the web's defaults.
struct ListPreferences: Equatable, Sendable {
    /// `ui.sidebarFlatMode`: one list, "Pinned" then "Recent", instead of project sections.
    var flat = false
    /// `ui.sidebarAgeGrouping`: older rows fold under "Older than 1 / 7 / 30 days".
    var ageGrouping = true
    /// `ui.sidebarHideSubAgents`: no sub-agent rows; parents summarize them instead.
    var hideSubAgents = false
    /// `navigation.projectOrder`: project paths in the order the user dragged them.
    var projectOrder: [String] = []

    init() {}

    init(config: JSONValue?) {
        let prefs = config?["userPreferences"]
        flat = prefs?["ui"]?["sidebarFlatMode"]?.bool ?? false
        ageGrouping = prefs?["ui"]?["sidebarAgeGrouping"]?.bool ?? true
        hideSubAgents = prefs?["ui"]?["sidebarHideSubAgents"]?.bool ?? false
        projectOrder = (prefs?["navigation"]?["projectOrder"]?.array ?? []).compactMap(\.string)
    }
}

/// Rows of a section older than an age threshold (workspaceFiltering.ts partitionWorkspacesByAge).
struct AgeTier: Identifiable, Equatable {
    /// 0, 1, 2 for `WorkspaceListLayout.ageThresholdDays`.
    let index: Int
    let items: [Workspace]
    var id: Int { index }
    var days: Int { WorkspaceListLayout.ageThresholdDays[index] }
    /// formatDaysThreshold.
    var label: String { days == 1 ? "1 day" : "\(days) days" }
}

struct WorkspaceSection: Identifiable, Equatable {
    let id: String
    let title: String
    let projectPath: String?
    /// The rows shown at once: pinned ones and those newer than a day (all rows without age grouping).
    let items: [Workspace]
    /// Older rows, oldest tier last; empty tiers are left out.
    var tiers: [AgeTier] = []

    /// Every root row of the section, in list order.
    var allItems: [Workspace] { items + tiers.flatMap(\.items) }
    /// The rows a filter picks from, in list order: the root rows and the created workspaces their
    /// trees hold (`WorkspaceTree.creatorRoots`), so a filter lists a created workspace that matches.
    var filterItems: [Workspace] = []
}

/// One "Older than" header the list draws, with whether its rows show.
struct AgeTierHeader: Identifiable, Equatable {
    let tier: AgeTier
    let open: Bool
    /// The tier's own rows when open; this and every older tier's while closed.
    let count: Int
    var id: Int { tier.index }
}

/// The web sidebar's list structure (ProjectSidebar.tsx, workspaceFiltering.ts) over the root rows.
enum WorkspaceListLayout {
    /// AGE_THRESHOLDS_DAYS.
    static let ageThresholdDays = [1, 7, 30]

    static func sections(projects: [Project], workspaces: [Workspace], activity: [String: WorkspaceActivity],
                         preferences: ListPreferences, now: Date = Date()) -> [WorkspaceSection] {
        let nested = WorkspaceTree.creatorRoots(workspaces)
        let topLevel = workspaces.filter { $0.parentWorkspaceId == nil }
        let roots = topLevel.filter { nested[$0.id] == nil }
        let nestedByRoot = Dictionary(grouping: topLevel.filter { nested[$0.id] != nil }) { nested[$0.id] ?? "" }
        func section(_ id: String, _ title: String, _ path: String?, _ rows: [Workspace]) -> WorkspaceSection? {
            guard !rows.isEmpty else { return nil }
            let sorted = sortRows(rows, activity)
            let filterItems = sortRows(rows + rows.flatMap { nestedByRoot[$0.id] ?? [] }, activity)
            guard preferences.ageGrouping else {
                return WorkspaceSection(id: id, title: title, projectPath: path, items: sorted, filterItems: filterItems)
            }
            let (recent, tiers) = partitionByAge(sorted, activity, now: now)
            return WorkspaceSection(id: id, title: title, projectPath: path, items: recent, tiers: tiers, filterItems: filterItems)
        }
        if preferences.flat {
            // buildSortedWorkspacesFlat: scratch chats and every project in one list; pinned roots
            // (with their subtrees) form the "Pinned" block above "Recent".
            return [
                section("pinned", "Pinned", nil, roots.filter(\.isPinned)),
                section("recent", "Recent", nil, roots.filter { !$0.isPinned }),
            ].compactMap { $0 }
        }
        // Grouped: "Chats" (scratch) first, then each project in the user's order; pinned rows
        // float to the top of their own section (comparePinnedPlacement).
        var out: [WorkspaceSection?] = [section("scratch", "Chats", nil, roots.filter(\.isScratch))]
        for p in orderedProjects(projects, order: preferences.projectOrder) {
            out.append(section("project:" + p.path, p.name, p.path, roots.filter { $0.projectPath == p.path && !$0.isScratch }))
        }
        return out.compactMap { $0 }
    }

    /// ProjectSidebar renderTier: the first tier's header, and each next one only under an open tier.
    static func tierHeaders(_ tiers: [AgeTier], isOpen: (AgeTier) -> Bool) -> [AgeTierHeader] {
        var out: [AgeTierHeader] = []
        for (i, tier) in tiers.enumerated() {
            let open = isOpen(tier)
            out.append(AgeTierHeader(tier: tier, open: open, count: open ? tier.items.count : tiers[i...].reduce(0) { $0 + $1.items.count }))
            if !open { break }
        }
        return out
    }

    /// sortProjectsByOrder over normalizeOrder: projects missing from the order come first by
    /// path, then the ordered ones; an empty order is plain path order.
    static func orderedProjects(_ projects: [Project], order: [String]) -> [Project] {
        let pos = Dictionary(order.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        return projects.sorted { a, b in
            switch (pos[a.path], pos[b.path]) {
            case let (x?, y?): return x != y ? x < y : a.path < b.path
            case (nil, nil): return a.path < b.path
            case (nil, _?): return true
            case (_?, nil): return false
            }
        }
    }

    /// sortWorkspaceRows: pinned rows first in pin order, then recency descending, createdAt
    /// descending, name and id.
    static func sortRows(_ rows: [Workspace], _ activity: [String: WorkspaceActivity]) -> [Workspace] {
        let pinned = rows.filter(\.isPinned).sorted(by: WorkspaceListStore.pinnedOrder)
        return pinned + WorkspaceListStore.sortByRecency(rows.filter { !$0.isPinned }, activity)
    }

    /// partitionWorkspacesByAge for root rows: pinned rows never age.
    static func partitionByAge(_ rows: [Workspace], _ activity: [String: WorkspaceActivity], now: Date) -> ([Workspace], [AgeTier]) {
        let day = 24.0 * 3600 * 1000
        let nowMs = now.timeIntervalSince1970 * 1000
        var recent: [Workspace] = []
        var buckets = Array(repeating: [Workspace](), count: ageThresholdDays.count)
        for w in rows {
            let age = nowMs - WorkspaceListStore.recencyMs(w, activity)
            if w.isPinned || age < Double(ageThresholdDays[0]) * day {
                recent.append(w)
            } else {
                let tier = ageThresholdDays.indices.dropFirst().first { age < Double(ageThresholdDays[$0]) * day }.map { $0 - 1 }
                buckets[tier ?? ageThresholdDays.count - 1].append(w)
            }
        }
        return (recent, buckets.enumerated().compactMap { $1.isEmpty ? nil : AgeTier(index: $0, items: $1) })
    }
}
