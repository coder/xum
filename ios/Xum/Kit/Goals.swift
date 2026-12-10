import Foundation
import Observation

/// A workspace goal (`GoalSnapshotSchema` in the activity stream, `GoalRecordV1Schema` on the
/// board), with what the Goal tab shows and its controls depend on.
struct GoalSnapshot: Hashable, Sendable {
    enum Status: String, Sendable {
        case active, paused, budgetLimited = "budget_limited", complete

        /// goalStatusLabel.
        var label: String {
            switch self {
            case .active: "Active"
            case .paused: "Active (paused)"
            case .budgetLimited: "Active (budget limited)"
            case .complete: "Complete"
            }
        }
    }

    var goalId: String
    var status: Status
    var objective: String
    var budgetCents: Int?
    var costCents: Int
    var turnsUsed: Int
    var turnCap: Int?
    var completionSummary: String?
    var startedAtMs: Double
    /// Queued while the current stream finishes; editable once saved.
    var pendingPersistence: Bool

    init?(json j: JSONValue?) {
        guard let j, let goalId = j["goalId"]?.string, let objective = j["objective"]?.string,
              let status = j["status"]?.string.flatMap(Status.init(rawValue:)) else { return nil }
        self.goalId = goalId
        self.status = status
        self.objective = objective
        budgetCents = j["budgetCents"]?.int
        costCents = j["costCents"]?.int ?? 0
        turnsUsed = j["turnsUsed"]?.int ?? 0
        turnCap = j["turnCap"]?.int
        completionSummary = j["completionSummary"]?.string
        startedAtMs = j["startedAtMs"]?.double ?? j["createdAtMs"]?.double ?? 0
        pendingPersistence = j["pendingPersistence"]?.bool == true
    }

    // GoalTab: every control waits for a queued goal to be saved.
    var canEdit: Bool { !pendingPersistence }
    var canPause: Bool { canEdit && status == .active }
    var canResume: Bool { canEdit && status == .paused }
    var canComplete: Bool { canEdit && status != .complete }
    var canReopen: Bool { canEdit && status == .complete }
    var canClear: Bool { canEdit && status != .complete }

    /// BudgetTile: "left" until the cost strictly exceeds the budget.
    var budgetRemaining: (cents: Int, over: Bool)? {
        budgetCents.map { costCents > $0 ? (costCents - $0, true) : ($0 - costCents, false) }
    }
    var budgetFraction: Double? {
        guard let b = budgetCents, b > 0 else { return nil }
        return min(1, Double(costCents) / Double(b))
    }
    var turnsRemaining: (count: Int, over: Bool)? {
        turnCap.map { turnsUsed > $0 ? (turnsUsed - $0, true) : ($0 - turnsUsed, false) }
    }
}

nonisolated enum GoalFormat {
    /// formatGoalCents.
    static func cents(_ c: Int) -> String { String(format: "$%.2f", Double(c) / 100) }

    /// formatGoalElapsed.
    static func elapsed(since startedAtMs: Double, now: Date = .now) -> String {
        let minutes = Int(max(0, now.timeIntervalSince1970 * 1000 - startedAtMs) / 60_000)
        if minutes < 1 { return "<1m" }
        return minutes < 60 ? "\(minutes)m" : "\(minutes / 60)h \(minutes % 60)m"
    }

    enum Parsed: Equatable { case value(Int?), invalid }

    /// parseGoalBudgetInputCents: "$5", "5.25", "500c"; blank means no budget.
    static func budget(_ raw: String) -> Parsed {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { return .value(nil) }
        if let m = s.wholeMatch(of: /(\d+)[cC]/) { return Int(m.1).map { .value($0) } ?? .invalid }
        guard let m = s.wholeMatch(of: /\$?(\d+)(?:\.(\d{1,2}))?/), let dollars = Int(m.1) else { return .invalid }
        let cents = m.2.map { Int(String($0).padding(toLength: 2, withPad: "0", startingAt: 0)) ?? 0 } ?? 0
        let (scaled, overflow) = dollars.multipliedReportingOverflow(by: 100)
        return overflow ? .invalid : .value(scaled + cents)
    }

    /// parseGoalTurnCapInput: a positive whole number; blank means no cap.
    static func turnCap(_ raw: String) -> Parsed {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { return .value(nil) }
        guard s.wholeMatch(of: /\d+/) != nil, let n = Int(s), n > 0 else { return .invalid }
        return .value(n)
    }

    /// GoalsSection parseBudgetDollars, for the defaults: dollars only.
    static func defaultBudget(_ raw: String) -> Int? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let n = s.hasPrefix("$") ? String(s.dropFirst()) : s
        guard n.wholeMatch(of: /\d+(?:\.\d{0,2})?/) != nil, let d = Double(n) else { return nil }
        return Int(exactly: (d * 100).rounded())
    }

    static let budgetError = "Enter a budget like $5 or 500c. Use 0 or blank for no budget."
    static let turnCapError = "Enter a positive whole-number turn cap, or leave blank for no cap."
}

/// `config.goalDefaults` (normalizeGoalDefaults).
struct GoalDefaults: Hashable, Sendable {
    static let fallback = GoalDefaults(defaultBudgetCents: 200, defaultTurnCap: nil, alwaysRequireExplicitBudget: true)

    var defaultBudgetCents: Int
    var defaultTurnCap: Int?
    var alwaysRequireExplicitBudget: Bool

    init(defaultBudgetCents: Int, defaultTurnCap: Int?, alwaysRequireExplicitBudget: Bool) {
        self.defaultBudgetCents = defaultBudgetCents
        self.defaultTurnCap = defaultTurnCap
        self.alwaysRequireExplicitBudget = alwaysRequireExplicitBudget
    }

    init(json j: JSONValue?) {
        let f = Self.fallback
        defaultBudgetCents = j?["defaultBudgetCents"]?.int.flatMap { $0 >= 0 ? $0 : nil } ?? f.defaultBudgetCents
        let cap = j?["defaultTurnCap"]
        defaultTurnCap = cap == nil || cap?.isNull == true ? nil : cap?.int.flatMap { $0 > 0 ? $0 : nil } ?? f.defaultTurnCap
        alwaysRequireExplicitBudget = j?["alwaysRequireExplicitBudget"]?.bool ?? f.alwaysRequireExplicitBudget
    }

    var json: JSONValue {
        ["defaultBudgetCents": .number(Double(defaultBudgetCents)), "defaultTurnCap": defaultTurnCap.map { .number(Double($0)) } ?? .null,
         "alwaysRequireExplicitBudget": .bool(alwaysRequireExplicitBudget)]
    }

    /// loadGoalDefaults: the global defaults under the workspace's override; either one that
    /// cannot be read falls back.
    static func load(workspaceId: String, call: ComposerDraft.Call) async -> GoalDefaults {
        let config = try? await call("config/getConfig", nil)
        let override = try? await call("workspace/goalDefaults/get", ["workspaceId": .string(workspaceId)])
        return GoalDefaults(json: config?["goalDefaults"]).merged(GoalDefaultsOverride(json: override))
    }

    /// mergeGoalDefaults: each non-nil override field wins.
    func merged(_ o: GoalDefaultsOverride) -> GoalDefaults {
        GoalDefaults(defaultBudgetCents: o.defaultBudgetCents ?? defaultBudgetCents, defaultTurnCap: o.defaultTurnCap ?? defaultTurnCap,
                     alwaysRequireExplicitBudget: o.alwaysRequireExplicitBudget ?? alwaysRequireExplicitBudget)
    }

    /// resolveGoalSetIntent: a blank budget is the default only when budgets are required, and a
    /// zero budget is no budget.
    func resolve(budget: Int??, turnCap: Int??) -> (budgetCents: Int?, turnCap: Int?) {
        let b: Int? = switch budget {
        case .some(let typed): typed
        case .none: alwaysRequireExplicitBudget ? defaultBudgetCents : nil
        }
        return (b.flatMap { $0 > 0 ? $0 : nil }, turnCap ?? defaultTurnCap)
    }
}

/// The workspace's override of the global defaults (`workspace.goalDefaults`); nil fields inherit.
struct GoalDefaultsOverride: Hashable, Sendable {
    var defaultBudgetCents: Int?
    var defaultTurnCap: Int?
    var alwaysRequireExplicitBudget: Bool?

    init(defaultBudgetCents: Int? = nil, defaultTurnCap: Int? = nil, alwaysRequireExplicitBudget: Bool? = nil) {
        self.defaultBudgetCents = defaultBudgetCents
        self.defaultTurnCap = defaultTurnCap
        self.alwaysRequireExplicitBudget = alwaysRequireExplicitBudget
    }

    init(json j: JSONValue?) {
        self.init(defaultBudgetCents: j?["defaultBudgetCents"]?.int, defaultTurnCap: j?["defaultTurnCap"]?.int,
                  alwaysRequireExplicitBudget: j?["alwaysRequireExplicitBudget"]?.bool)
    }
}

/// One goal on the board (`GoalBoardEntrySchema`).
struct GoalBoardEntry: Identifiable, Hashable, Sendable {
    enum Section: String, Sendable { case active, upcoming, complete, archived }

    var id: String { goal.goalId }
    var section: Section
    var goal: GoalSnapshot
    var endedAtMs: Double?

    init?(json j: JSONValue) {
        guard let section = j["section"]?.string.flatMap(Section.init(rawValue:)), let goal = GoalSnapshot(json: j["goal"]) else { return nil }
        self.section = section
        self.goal = goal
        endedAtMs = j["endedAtMs"]?.double
    }
}

/// The Goal tab's requests. The live goal itself comes from the activity stream
/// (WorkspaceListStore.activity); these calls change it and the board, and read the defaults.
@Observable
final class GoalStore {
    let workspaceId: String
    private let client: APIClient

    private(set) var board: [GoalBoardEntry] = []
    private(set) var busy = false
    private(set) var error: String?
    private(set) var globalDefaults = GoalDefaults.fallback
    private(set) var override = GoalDefaultsOverride()
    private(set) var defaultsLoaded = false
    /// Override writes run one at a time, in order, like the web's GoalOverrideWriter.
    private var overrideWrite: Task<Void, Never>?

    init(workspaceId: String, client: APIClient) {
        self.workspaceId = workspaceId
        self.client = client
    }

    var defaults: GoalDefaults { globalDefaults.merged(override) }
    private var ws: [String: JSONValue] { ["workspaceId": .string(workspaceId)] }

    func entries(_ section: GoalBoardEntry.Section) -> [GoalBoardEntry] { board.filter { $0.section == section } }

    func clearError() { error = nil }

    func loadBoard() async {
        guard let r = try? await client.call("workspace/getGoalBoard", .object(ws)) else { return }
        board = (r["entries"]?.array ?? []).compactMap(GoalBoardEntry.init(json:))
    }

    func loadDefaults() async {
        async let config = try? client.call("config/getConfig")
        let o = try? await client.call("workspace/goalDefaults/get", .object(ws))
        if let config = await config { globalDefaults = GoalDefaults(json: config["goalDefaults"]) }
        override = GoalDefaultsOverride(json: o)
        defaultsLoaded = true
    }

    /// setGoalForIntendedGoal: targets the goal the tab showed, so a goal replaced since then
    /// refuses the edit instead of receiving it. A queued goal has no id to target yet.
    @discardableResult
    func setGoal(_ fields: [String: JSONValue], shown: GoalSnapshot?) async -> Bool {
        var body = ws.merging(fields) { $1 }
        if shown?.pendingPersistence != true { body["expectedGoalId"] = shown.map { .string($0.goalId) } ?? .null }
        return await run { _ = try await self.client.call("workspace/setGoal", .object(body)) }
    }

    func setStatus(_ status: GoalSnapshot.Status, summary: String? = nil, shown: GoalSnapshot) async -> Bool {
        var f: [String: JSONValue] = ["status": .string(status.rawValue)]
        if let summary { f["completionSummary"] = .string(summary) }
        return await setGoal(f, shown: shown)
    }

    /// handleGoalCreate: blank fields take the effective defaults.
    func create(objective: String, budget: Int??, turnCap: Int??) async -> Bool {
        if !defaultsLoaded { await loadDefaults() }
        let r = defaults.resolve(budget: budget, turnCap: turnCap)
        var f: [String: JSONValue] = ["objective": .string(objective), "budgetCents": r.budgetCents.map { .number(Double($0)) } ?? .null]
        if let cap = r.turnCap { f["turnCap"] = .number(Double(cap)) }
        return await setGoal(f, shown: nil)
    }

    func clear() async -> Bool {
        await run { _ = try await self.client.call("workspace/clearGoal", .object(self.ws)) }
    }

    func archive(_ goalId: String) async -> Bool {
        await boardCall("workspace/archiveGoal", goalId)
    }

    func revive(_ goalId: String) async -> Bool {
        await boardCall("workspace/reviveArchivedGoal", goalId)
    }

    /// UpcomingAdder: queues a goal behind the current one; blank fields take the effective defaults.
    func addUpcoming(objective: String, budget: Int??, turnCap: Int??) async -> Bool {
        if !defaultsLoaded { await loadDefaults() }
        let r = defaults.resolve(budget: budget, turnCap: turnCap)
        return await boardCall("workspace/addUpcomingGoal", ["objective": .string(objective), "budgetCents": Self.number(r.budgetCents),
                                                             "turnCap": Self.number(r.turnCap)])
    }

    /// UpcomingRowEditor: sends only the fields that changed (nil clears a limit); no change makes no call.
    func updateUpcoming(_ goal: GoalSnapshot, objective: String, budget: Int?, turnCap: Int?) async -> Bool {
        var patch: [String: JSONValue] = [:]
        if objective != goal.objective { patch["objective"] = .string(objective) }
        if budget != goal.budgetCents { patch["budgetCents"] = Self.number(budget) }
        if turnCap != goal.turnCap { patch["turnCap"] = Self.number(turnCap) }
        guard !patch.isEmpty else { return true }
        patch["goalId"] = .string(goal.goalId)
        return await boardCall("workspace/updateUpcomingGoal", patch)
    }

    /// promoteUpcomingGoal: the server moves a live current goal back to the head of the queue.
    func promote(_ goalId: String) async -> Bool {
        await boardCall("workspace/promoteUpcomingGoal", goalId)
    }

    /// The web reorders by drag; a move sends the same whole order. A move off either end is refused.
    func moveUpcoming(_ goalId: String, by offset: Int) async -> Bool {
        var ids = entries(.upcoming).map(\.id)
        guard let from = ids.firstIndex(of: goalId), ids.indices.contains(from + offset) else { return false }
        ids.swapAt(from, from + offset)
        return await boardCall("workspace/reorderUpcomingGoals", ["upcomingIds": .array(ids.map(JSONValue.string))])
    }

    private func boardCall(_ procedure: String, _ goalId: String) async -> Bool {
        await boardCall(procedure, ["goalId": .string(goalId)])
    }

    private func boardCall(_ procedure: String, _ fields: [String: JSONValue]) async -> Bool {
        let ok = await run { _ = try await self.client.call(procedure, .object(self.ws.merging(fields) { $1 })) }
        if ok { await loadBoard() }
        return ok
    }

    private static func number(_ n: Int?) -> JSONValue { n.map { .number(Double($0)) } ?? .null }

    @discardableResult
    func setOverride(_ next: GoalDefaultsOverride) -> Task<Void, Never>? {
        guard defaultsLoaded else { return nil }
        let prior = override
        override = next
        let previous = overrideWrite
        let body: JSONValue = .object(ws.merging([
            "defaultBudgetCents": next.defaultBudgetCents.map { .number(Double($0)) } ?? .null,
            "defaultTurnCap": next.defaultTurnCap.map { .number(Double($0)) } ?? .null,
            "alwaysRequireExplicitBudget": next.alwaysRequireExplicitBudget.map(JSONValue.bool) ?? .null,
        ]) { $1 })
        overrideWrite = Task {
            await previous?.value
            let ok = await run { _ = try await self.client.call("workspace/goalDefaults/set", body) }
            // A refused write must not leave unsaved defaults for the next create; a later
            // edit that already replaced this value keeps its own.
            if !ok, self.override == next { self.override = prior }
        }
        return overrideWrite
    }

    func setGlobalDefaults(_ next: GoalDefaults) async {
        let prior = globalDefaults
        globalDefaults = next
        let ok = await run { _ = try await self.client.call("config/updateGoalDefaults", ["goalDefaults": next.json]) }
        if !ok, globalDefaults == next { globalDefaults = prior }
    }

    private func run(_ body: @escaping () async throws -> Void) async -> Bool {
        busy = true
        error = nil
        defer { busy = false }
        do {
            try await body()
            return true
        } catch {
            self.error = Self.message(error)
            return false
        }
    }

    /// getGoalSetErrorMessage: a conflict reads as a goal changed elsewhere.
    static func message(_ e: Error) -> String {
        if case APIError.rejected("goal conflict") = e { return "Goal changed in another window. Please try again." }
        return e.localizedDescription
    }
}
