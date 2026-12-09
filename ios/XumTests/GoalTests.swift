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
