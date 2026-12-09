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
}
