import Foundation

nonisolated extension DemoState {
    // The fixture identifies the owner even after Interrupt or Stop clears the live badge.
    func checkoutRun(_ id: String) -> JSONValue? {
        guard let runId = fixtures.activity[id]?["activeWorkflowRunIds"]?[0], let current = activity[id] else { return nil }
        let running = current["activeWorkflowRunIds"]?[0] == runId
        let start = JSONValue.string(ISO8601DateFormatter.xum.string(from: openedAt.addingTimeInterval(-90)))
        let check = JSONValue.string(ISO8601DateFormatter.xum.string(from: openedAt.addingTimeInterval(-60)))
        let updated = JSONValue.string(ISO8601DateFormatter.xum.string(from: checkoutUpdatedAt ?? openedAt))
        return [
            "id": runId, "workspaceId": .string(id), "status": running ? "running" : "interrupted",
            "createdAt": start, "updatedAt": updated,
            "workflow": ["name": "Checkout stability", "sourceKind": "inline", "phaseManifest": ["phases": [
                ["name": "reproduce", "label": "Reproduce the failure"],
                ["name": "verify", "label": "Verify the fixed date"],
            ]]],
            "events": [
                ["sequence": 1, "type": "phase", "name": "reproduce", "at": start],
                ["sequence": 2, "type": "task", "stepId": "clock", "title": "Compare local time with UTC", "at": start],
                ["sequence": 3, "type": "phase", "name": "verify", "at": check],
                ["sequence": 4, "type": "task", "stepId": "weekend", "title": "Run the weekend discount test across time zones", "at": check],
            ],
            "steps": [
                ["stepId": "clock", "status": "completed", "startedAt": start, "completedAt": check],
                ["stepId": "weekend", "status": running ? "started" : "interrupted", "startedAt": check,
                 "completedAt": running ? .null : updated],
            ],
        ]
    }

    static let buildId = "demo-build"
    static let buildOutput = "Build complete. Bundle size down 6%.\nWatching for file changes...\n"

    func buildProcesses(_ id: String) -> JSONValue {
        let running = activity[id]?["activeBashMonitorCount"]?.int == 1
        let build: JSONValue = [
            "id": .string(Self.buildId), "pid": 421, "script": "npm run build -- --watch", "status": "running",
            "startTime": .number((openedAt.timeIntervalSince1970 - 120) * 1000),
            "monitor": ["filter": "Build failed", "totalMatches": 0, "stopped": false],
        ]
        return ["processes": .array(running ? [build] : []), "foregroundToolCallIds": []]
    }
}

extension DemoServer {
    func updateCheckoutRun(_ body: JSONValue?, resume: Bool) -> Reply {
        guard let id = body?["workspaceId"]?.string, let runId = body?["runId"],
              let run = state.checkoutRun(id), run["id"] == runId else { return .unavailable }
        guard (run["status"] == "interrupted") == resume else { return .badRequest }
        state.checkoutUpdatedAt = Date()
        updateActivity(id, "activeWorkflowRunIds", resume ? [runId] : [])
        guard let updated = state.checkoutRun(id) else { return .unavailable }
        publish(.workflows(id), ["type": "run-changed", "run": updated])
        return resume ? .ok(["runId": runId, "status": "running", "result": .null]) : .ok(updated)
    }

    func buildMonitor(_ body: JSONValue?, terminate: Bool) -> Reply {
        guard let id = body?["workspaceId"]?.string, body?["processId"]?.string == DemoState.buildId,
              state.fixtures.activity[id]?["activeBashMonitorCount"]?.int == 1,
              let count = state.activity[id]?["activeBashMonitorCount"]?.int else { return .unavailable }
        if terminate {
            updateActivity(id, "activeBashMonitorCount", 0)
            publish(.backgroundBashes(id), state.buildProcesses(id))
            return .success()
        }
        let bytes = DemoState.buildOutput.utf8
        let tail = min(bytes.count, max(0, body?["tailBytes"]?.int ?? bytes.count))
        let offset = max(0, body?["fromOffset"]?.int ?? (bytes.count - tail))
        return .success(["output": .string(String(decoding: bytes.dropFirst(offset), as: UTF8.self)),
                         "nextOffset": .number(Double(bytes.count)), "status": count == 0 ? "killed" : "running",
                         "truncatedStart": .bool(tail < bytes.count)])
    }

    private func updateActivity(_ id: String, _ key: String, _ value: JSONValue) {
        guard let activity = state.activity[id]?.setting(key, value) else { return }
        storeActivity(id, activity)
    }

    func storeActivity(_ id: String, _ activity: JSONValue) {
        state.activity[id] = activity
        publish(.activity, ["type": "activity", "workspaceId": .string(id), "activity": activity])
    }
}
