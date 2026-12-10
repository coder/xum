import Foundation
import Testing
@testable import Xum

@MainActor
struct GoalActivityTests {
    private func store() -> WorkspaceListStore {
        let s = WorkspaceListStore(client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                                   defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!)
        [workspaceJSON("w")].compactMap(Workspace.init(json:)).forEach(s.upsert)
        return s
    }

    /// WorkspaceStore.applyWorkspaceActivitySnapshot: a transientGoalOnly event carries a live goal
    /// overlay on a stale baseline, so only its goal may replace what the row already shows.
    @Test func aTransientGoalEventUpdatesOnlyTheGoal() async {
        let s = store()
        await s.applyActivity(["type": "activity", "workspaceId": "w", "activity": ["recency": 5, "streaming": true]])
        let goal: JSONValue = ["goalId": "c256f9f3-b42a-4e3f-b2bf-b64c25bee476", "status": "active", "objective": "Ship it",
                               "budgetCents": 500, "costCents": 12, "turnsUsed": 2, "turnCap": .null, "startedAtMs": 1]
        await s.applyActivity(["type": "activity", "workspaceId": "w",
                               "activity": ["recency": 1, "streaming": false, "goal": goal, "transientGoalOnly": true]])
        #expect(s.activity["w"]?.streaming == true)
        #expect(s.activity["w"]?.recency == Date(timeIntervalSince1970: 0.005))
    }
}

/// Records the unary calls a GoalStore sends and answers each with `reply`.
@MainActor
private final class GoalServer {
    private(set) var calls: [(procedure: String, body: JSONValue?)] = []
    var reply: (String) -> String = { _ in "{\"success\":true}" }

    var client: APIClient {
        APIClient(baseURL: URL(string: "http://127.0.0.1:1/")!, credential: nil,
                  transport: HTTPTransport(send: { req in await self.answer(req) }))
    }

    private func answer(_ req: URLRequest) -> (Data, URLResponse) {
        let procedure = (req.url?.path() ?? "").replacingOccurrences(of: "/api/", with: "")
        calls.append((procedure, req.httpBody.flatMap(JSONValue.parse)))
        return (Data(reply(procedure).utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }

    func body(_ procedure: String) -> JSONValue? { calls.last { $0.procedure == procedure }?.body }
}

@MainActor
struct GoalStoreTests {
    private func goal(_ status: String = "active", pending: Bool = false) -> GoalSnapshot {
        GoalSnapshot(json: ["goalId": "c256f9f3-b42a-4e3f-b2bf-b64c25bee476", "status": .string(status), "objective": "Ship it",
                            "budgetCents": 500, "costCents": 0, "turnsUsed": 0, "turnCap": .null, "startedAtMs": 0,
                            "pendingPersistence": .bool(pending)])!
    }

    @Test func budgetAndTurnCapInputsParseAsTheWebDoes() {
        #expect(GoalFormat.budget("$5") == .value(500))
        #expect(GoalFormat.budget("5.2") == .value(520))
        #expect(GoalFormat.budget("500c") == .value(500))
        #expect(GoalFormat.budget(" ") == .value(nil))
        #expect(GoalFormat.budget("5.255") == .invalid)
        #expect(GoalFormat.budget("five") == .invalid)
        #expect(GoalFormat.budget("100000000000000000") == .invalid)
        #expect(GoalFormat.defaultBudget("100000000000000000") == nil)
        #expect(GoalFormat.turnCap("12") == .value(12))
        #expect(GoalFormat.turnCap("") == .value(nil))
        #expect(GoalFormat.turnCap("0") == .invalid)
        #expect(GoalFormat.turnCap("1.5") == .invalid)
    }

    /// GoalTab: Resume is for a paused goal only; a budget-limited one resumes when its budget grows.
    @Test func controlsFollowTheGoalStatus() {
        #expect(goal("active").canPause && !goal("active").canResume)
        #expect(goal("paused").canResume && !goal("paused").canPause)
        #expect(!goal("budget_limited").canResume && !goal("budget_limited").canPause && goal("budget_limited").canComplete)
        #expect(goal("complete").canReopen && !goal("complete").canClear && !goal("complete").canComplete)
        let queued = goal("active", pending: true)
        #expect(!queued.canPause && !queued.canComplete && !queued.canClear)
    }

    @Test func budgetRemainingSaysOverOnlyPastTheBudget() {
        var g = goal()
        g.costCents = 500
        #expect(g.budgetRemaining?.cents == 0 && g.budgetRemaining?.over == false)
        g.costCents = 525
        #expect(g.budgetRemaining?.cents == 25 && g.budgetRemaining?.over == true)
    }

    /// setGoalForIntendedGoal: an edit names the goal the tab showed, so a replaced goal refuses it.
    @Test func anEditTargetsTheShownGoal() async {
        let server = GoalServer()
        let store = GoalStore(workspaceId: "w", client: server.client)
        #expect(await store.setStatus(.paused, shown: goal()))
        #expect(server.body("workspace/setGoal")?["expectedGoalId"]?.string == "c256f9f3-b42a-4e3f-b2bf-b64c25bee476")
        #expect(server.body("workspace/setGoal")?["status"]?.string == "paused")
        // A queued goal has no saved id to target.
        #expect(await store.setStatus(.paused, shown: goal(pending: true)))
        #expect(server.body("workspace/setGoal")?.object?.keys.contains("expectedGoalId") == false)
    }

    @Test func aConflictSaysTheGoalChangedElsewhere() async {
        let server = GoalServer()
        server.reply = { _ in #"{"success":false,"error":{"type":"goal_conflict","expectedGoalId":null,"actualGoalId":null}}"# }
        let store = GoalStore(workspaceId: "w", client: server.client)
        #expect(await store.setStatus(.paused, shown: goal()) == false)
        #expect(store.error == "Goal changed in another window. Please try again.")
    }

    /// handleGoalCreate + resolveGoalSetIntent: blank fields take the merged defaults, a typed
    /// budget wins, and a new goal expects that there is none.
    @Test func createTakesTheEffectiveDefaults() async {
        let server = GoalServer()
        server.reply = { p in
            switch p {
            case "config/getConfig": #"{"goalDefaults":{"defaultBudgetCents":300,"defaultTurnCap":null,"alwaysRequireExplicitBudget":true}}"#
            case "workspace/goalDefaults/get": #"{"defaultBudgetCents":null,"defaultTurnCap":8,"alwaysRequireExplicitBudget":null}"#
            default: #"{"success":true}"#
            }
        }
        let store = GoalStore(workspaceId: "w", client: server.client)
        await store.loadDefaults()
        #expect(await store.create(objective: "Ship it", budget: nil, turnCap: nil))
        var body = server.body("workspace/setGoal")
        #expect(body?["budgetCents"]?.int == 300 && body?["turnCap"]?.int == 8)
        #expect(body?["expectedGoalId"]?.isNull == true)
        #expect(await store.create(objective: "Ship it", budget: .some(0), turnCap: .some(nil)))
        body = server.body("workspace/setGoal")
        #expect(body?["budgetCents"]?.isNull == true && body?.object?.keys.contains("turnCap") == false)
    }

    /// A create sent before the tab loaded the defaults still resolves against the saved ones.
    @Test func createBeforeDefaultsLoadUsesTheSavedDefaults() async {
        let server = GoalServer()
        server.reply = { p in
            switch p {
            case "config/getConfig": #"{"goalDefaults":{"defaultBudgetCents":5000,"defaultTurnCap":3,"alwaysRequireExplicitBudget":true}}"#
            case "workspace/goalDefaults/get": "null"
            default: #"{"success":true}"#
            }
        }
        let store = GoalStore(workspaceId: "w", client: server.client)
        #expect(await store.create(objective: "Ship it", budget: nil, turnCap: nil))
        let body = server.body("workspace/setGoal")
        #expect(body?["budgetCents"]?.int == 5000 && body?["turnCap"]?.int == 3)
    }

    /// A refused defaults write leaves the saved defaults in effect for the next create.
    @Test func aRefusedDefaultsWriteKeepsTheSavedDefaults() async {
        let server = GoalServer()
        server.reply = { p in
            p == "config/updateGoalDefaults" ? #"{"success":false,"error":"disk full"}"# : #"{"success":true}"#
        }
        let store = GoalStore(workspaceId: "w", client: server.client)
        let saved = store.defaults
        var next = saved
        next.alwaysRequireExplicitBudget = false
        await store.setGlobalDefaults(next)
        #expect(store.defaults == saved)
        #expect(store.error != nil)
    }

    /// GoalOverrideWriter: a refused workspace override write restores the override it replaced.
    @Test func aRefusedOverrideWriteRestoresTheSavedOverride() async {
        let server = GoalServer()
        server.reply = { p in
            switch p {
            case "workspace/goalDefaults/get": #"{"defaultBudgetCents":700}"#
            case "workspace/goalDefaults/set": #"{"success":false,"error":"disk full"}"#
            default: "null"
            }
        }
        let store = GoalStore(workspaceId: "w", client: server.client)
        await store.loadDefaults()
        await store.setOverride(GoalDefaultsOverride(defaultBudgetCents: 900))?.value
        #expect(store.override == GoalDefaultsOverride(defaultBudgetCents: 700))
        #expect(store.error == "disk full")
    }

    private func upcoming(budget: Int? = 500, turnCap: Int? = nil) -> GoalSnapshot {
        GoalSnapshot(json: ["goalId": "7d0c5b2e-3f43-4a8e-9a55-1f0b6f3c2a10", "status": "paused", "objective": "Next",
                            "budgetCents": budget.map { .number(Double($0)) } ?? .null,
                            "turnCap": turnCap.map { .number(Double($0)) } ?? .null])!
    }

    /// UpcomingAdder: blank fields take the effective defaults, and the board is read again.
    @Test func queueingAGoalTakesTheDefaultsAndReloadsTheBoard() async {
        let server = GoalServer()
        server.reply = { p in
            switch p {
            case "config/getConfig": #"{"goalDefaults":{"defaultBudgetCents":300,"defaultTurnCap":6,"alwaysRequireExplicitBudget":true}}"#
            case "workspace/goalDefaults/get": "null"
            case "workspace/getGoalBoard": #"{"entries":[{"section":"upcoming","goal":{"goalId":"g","status":"paused","objective":"Next"}}]}"#
            default: #"{"goalId":"g","status":"paused","objective":"Next"}"#
            }
        }
        let store = GoalStore(workspaceId: "w", client: server.client)
        #expect(await store.addUpcoming(objective: "Next", budget: nil, turnCap: nil))
        let body = server.body("workspace/addUpcomingGoal")
        #expect(body?["objective"]?.string == "Next" && body?["budgetCents"]?.int == 300 && body?["turnCap"]?.int == 6)
        #expect(store.entries(.upcoming).map(\.id) == ["g"])
        #expect(await store.addUpcoming(objective: "Next", budget: .some(0), turnCap: .some(2)))
        let typed = server.body("workspace/addUpcomingGoal")
        #expect(typed?["budgetCents"]?.isNull == true && typed?["turnCap"]?.int == 2)
    }

    /// UpcomingRowEditor: only changed fields are sent, a blank limit clears it, and an edit that
    /// changes nothing makes no call.
    @Test func editingAnUpcomingGoalSendsOnlyWhatChanged() async {
        let server = GoalServer()
        server.reply = { p in p == "workspace/getGoalBoard" ? #"{"entries":[]}"# : "null" }
        let store = GoalStore(workspaceId: "w", client: server.client)
        let goal = upcoming()
        #expect(await store.updateUpcoming(goal, objective: "Next", budget: nil, turnCap: 4))
        let body = server.body("workspace/updateUpcomingGoal")?.object
        #expect(body?["goalId"]?.string == goal.goalId)
        #expect(body?.keys.contains("objective") == false)
        #expect(body?["budgetCents"]?.isNull == true && body?["turnCap"]?.int == 4)
        #expect(server.calls.last?.procedure == "workspace/getGoalBoard")
        let sent = server.calls.count
        #expect(await store.updateUpcoming(goal, objective: "Next", budget: 500, turnCap: nil))
        #expect(server.calls.count == sent)
    }

    /// A refused upcoming-goal change keeps the server's reason for the tab to show.
    @Test func aRefusedPromoteSaysWhy() async {
        let server = GoalServer()
        server.reply = { p in
            p == "workspace/promoteUpcomingGoal" ? #"{"success":false,"error":"Switch to a priced model first."}"# : #"{"entries":[]}"#
        }
        let store = GoalStore(workspaceId: "w", client: server.client)
        #expect(await store.promote("g") == false)
        #expect(server.body("workspace/promoteUpcomingGoal")?["goalId"]?.string == "g")
        #expect(store.error == "Switch to a priced model first.")
    }

    /// Moving an upcoming goal sends the whole new order, like the web's drag reorder.
    @Test func movingAnUpcomingGoalSendsTheNewOrder() async {
        let server = GoalServer()
        let entries = ["a", "b", "c"].map { #"{"section":"upcoming","goal":{"goalId":"\#($0)","status":"paused","objective":"\#($0)"}}"# }
        server.reply = { p in p == "workspace/getGoalBoard" ? #"{"entries":[\#(entries.joined(separator: ","))]}"# : "null" }
        let store = GoalStore(workspaceId: "w", client: server.client)
        await store.loadBoard()
        #expect(await store.moveUpcoming("c", by: -1))
        #expect(server.body("workspace/reorderUpcomingGoals")?["upcomingIds"] == ["a", "c", "b"])
        #expect(await store.moveUpcoming("a", by: -1) == false)
    }
}

/// The demo server queues, edits, reorders, promotes and removes upcoming goals as the server does.
@MainActor
struct GoalDemoTests {
    @Test func upcomingGoalsRoundTripThroughTheDemo() async throws {
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: DemoServer(pace: .instant).transport)
        let store = GoalStore(workspaceId: "4b1e9a70c2", client: client)
        #expect(await store.create(objective: "Now", budget: .some(nil), turnCap: .some(nil)))
        #expect(await store.addUpcoming(objective: "First", budget: .some(500), turnCap: .some(nil)))
        #expect(await store.addUpcoming(objective: "Second", budget: .some(nil), turnCap: .some(3)))
        #expect(store.entries(.upcoming).map(\.goal.objective) == ["First", "Second"])

        let second = try #require(store.entries(.upcoming).last?.goal)
        #expect(await store.updateUpcoming(second, objective: "Second, sooner", budget: 200, turnCap: nil))
        #expect(await store.moveUpcoming(second.goalId, by: -1))
        let edited = try #require(store.entries(.upcoming).first?.goal)
        #expect(edited.objective == "Second, sooner" && edited.budgetCents == 200 && edited.turnCap == nil)

        // The promoted goal takes the slot and the current one goes back to the head of the queue.
        #expect(await store.promote(edited.goalId))
        let current = try await client.call("workspace/getGoal", ["workspaceId": "4b1e9a70c2"])
        #expect(current["goal"]?["objective"]?.string == "Second, sooner" && current["goal"]?["status"]?.string == "active")
        #expect(store.entries(.upcoming).map(\.goal.objective) == ["Now", "First"])

        let first = try #require(store.entries(.upcoming).last?.goal)
        #expect(await store.archive(first.goalId))
        #expect(store.entries(.upcoming).map(\.goal.objective) == ["Now"])
        #expect(store.entries(.archived).map(\.goal.objective) == ["First"])

        #expect(await store.updateUpcoming(store.entries(.upcoming)[0].goal, objective: " ", budget: nil, turnCap: nil) == false)
        #expect(store.error == "Goal objective cannot be empty.")
    }
}
