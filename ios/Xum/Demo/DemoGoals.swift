import Foundation

/// The goal routes the Goal tab calls (workspaceGoalService): one current goal per workspace,
/// published on the activity stream as the server does, and a board of the goals it ended.
extension DemoServer {
    func goalReply(_ procedure: String, _ body: JSONValue?) -> Reply? {
        guard procedure.hasPrefix("workspace/") else { return nil }
        let id = body?["workspaceId"]?.string ?? ""
        let exists = state.workspace(id) != nil
        switch procedure {
        case "workspace/getGoal": return .ok(["goal": state.goals[id] ?? .null])
        case "workspace/setGoal": return exists ? setGoal(id, body?.object ?? [:]) : .badRequest
        case "workspace/clearGoal":
            let cleared = state.goals[id] != nil
            endGoal(id)
            return .ok(["cleared": .bool(cleared)])
        case "workspace/getGoalBoard":
            let active: [JSONValue] = state.goals[id].map { [["section": "active", "goal": $0]] } ?? []
            return .ok(["entries": .array(active + (state.goalBoards[id] ?? []))])
        case "workspace/archiveGoal", "workspace/reviveArchivedGoal":
            guard let goalId = body?["goalId"]?.string else { return .badRequest }
            let archive = procedure == "workspace/archiveGoal"
            if archive, state.goals[id]?["goalId"]?.string == goalId, state.goals[id]?["status"]?.string == "complete" { endGoal(id) }
            state.goalBoards[id] = state.goalBoards[id]?.map { e in
                guard e["goal"]?["goalId"]?.string == goalId else { return e }
                return e.setting("section", .string(archive ? "archived" : "upcoming"))
            }
            return .ok(.null)
        case "workspace/goalDefaults/get": return .ok(state.goalOverrides[id] ?? .null)
        case "workspace/goalDefaults/set":
            var o = body?.object ?? [:]
            o["workspaceId"] = nil
            state.goalOverrides[id] = o.values.allSatisfy(\.isNull) ? nil : .object(o)
            return .success()
        default: return nil
        }
    }

    private func setGoal(_ id: String, _ input: [String: JSONValue]) -> Reply {
        let current = state.goals[id]
        if let expected = input["expectedGoalId"], expected.string != current?["goalId"]?.string {
            return .failure(["type": "goal_conflict", "expectedGoalId": expected, "actualGoalId": current?["goalId"] ?? .null])
        }
        let now = Date().timeIntervalSince1970 * 1000
        var goal: [String: JSONValue]
        if let objective = input["objective"]?.string, current == nil || input["editInPlace"]?.bool != true {
            if current != nil { endGoal(id) }
            goal = ["version": 1, "goalId": .string(UUID().uuidString.lowercased()), "objective": .string(objective), "status": "active",
                    "budgetCents": .null, "turnCap": .null, "costCents": 0, "turnsUsed": 0, "createdAtMs": .number(now)]
        } else if let existing = current?.object {
            goal = existing
            if let objective = input["objective"]?.string { goal["objective"] = .string(objective) }
        } else {
            return .failure(["type": "invalid_transition", "message": "No goal is set for this workspace."])
        }
        for key in ["status", "budgetCents", "turnCap", "completionSummary"] where input.keys.contains(key) { goal[key] = input[key] }
        goal["updatedAtMs"] = .number(now)
        state.goals[id] = .object(goal)
        publishGoal(id)
        return .success(.object(goal))
    }

    /// The current goal leaves the slot: a completed one moves to the board's Completed list.
    private func endGoal(_ id: String) {
        guard let goal = state.goals[id] else { return }
        state.goals[id] = nil
        if goal["status"]?.string == "complete" {
            let entry: JSONValue = ["section": "complete", "goal": goal, "endedAtMs": .number(Date().timeIntervalSince1970 * 1000)]
            state.goalBoards[id, default: []].insert(entry, at: 0)
        }
        publishGoal(id)
    }

    private func publishGoal(_ id: String) {
        let snapshot: JSONValue = state.goals[id].map { g in
            ["goalId": g["goalId"] ?? .null, "status": g["status"] ?? "active", "objective": g["objective"] ?? "",
             "budgetCents": g["budgetCents"] ?? .null, "costCents": g["costCents"] ?? 0, "turnsUsed": g["turnsUsed"] ?? 0,
             "turnCap": g["turnCap"] ?? .null, "completionSummary": g["completionSummary"] ?? .null, "startedAtMs": g["createdAtMs"] ?? 0]
        } ?? .null
        let activity = (state.activity[id] ?? ["streaming": false]).setting("goal", snapshot)
        state.activity[id] = activity
        publish(.activity, ["type": "activity", "workspaceId": .string(id), "activity": activity])
    }
}
