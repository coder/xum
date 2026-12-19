import Foundation
import Testing
@testable import Xum

@MainActor
struct SpecialMessagesTests {
    private func store() -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
    }

    private func row(_ id: String, role: String = "user", seq: Int = 1, text: String, metadata: [String: JSONValue] = [:]) -> JSONValue {
        var meta = metadata
        meta["historySequence"] = .number(Double(seq))
        return ["type": "message", "id": .string(id), "role": .string(role),
                "parts": [["type": "text", "text": .string(text)]], "metadata": .object(meta)]
    }

    private let visible: [String: JSONValue] = ["synthetic": true, "uiVisible": true]

    private func special(_ text: String, role: String = "user", metadata: [String: JSONValue]) -> SpecialMessage? {
        let s = store()
        s.apply(row("m", role: role, text: text, metadata: metadata))
        return s.messages.first?.special
    }

    private func report(status: String, lateAfter: String? = nil) -> String {
        var fields: [String: JSONValue] = ["taskId": "t1", "agentType": "explore", "status": .string(status), "title": "Found it",
                                           "reportMarkdown": "## Findings\n- one", "model": "anthropic:claude-opus", "thinkingLevel": "high",
                                           "structuredOutput": ["ok": true]]
        if let lateAfter { fields["lateAfter"] = .string(lateAfter) }
        let json = String(decoding: try! JSONEncoder().encode(JSONValue.object(fields)), as: UTF8.self)
        return "<mux_subagent_report>\n\(json)\n</mux_subagent_report>"
    }

    // MARK: Visibility

    @Test func hiddenRowsFollowTheWeb() {
        let s = store()
        s.apply(row("hiddenUser", seq: 1, text: "<notification>x</notification>", metadata: ["synthetic": true]))
        s.apply(row("hiddenAssistant", role: "assistant", seq: 2, text: "snapshot", metadata: ["synthetic": true]))
        s.apply(row("workflow", seq: 3, text: "The workflow below has finished.", metadata: ["muxMetadata": ["type": "workflow-result"]]))
        s.apply(row("planSnapshot", seq: 4, text: "x", metadata: ["muxMetadata": ["type": "plan-review", "kind": "snapshot"]]))
        s.apply(row("planFeedback", seq: 5, text: "Change step 2", metadata: ["muxMetadata": ["type": "plan-review", "kind": "feedback"]]))
        s.apply(row("human", seq: 6, text: "<notification>typed by me</notification>"))
        #expect(s.messages.map(\.id) == ["planFeedback", "human"])
        #expect(s.messages.allSatisfy { $0.special == nil })
    }

    // MARK: Sub-agent reports

    @Test func syntheticReportBecomesACard() {
        guard case .subagentReport(let r)? = special(report(status: "completed"), metadata: visible) else {
            Issue.record("not a report card"); return
        }
        #expect(r.title == "Found it")
        #expect(r.reportMarkdown == "## Findings\n- one")
        #expect(r.status == .completed)
        #expect(r.thinkingLevel == "high")
        #expect(r.structuredOutput?.contains("\"ok\"") == true)
    }

    @Test func reportStatusDistinguishesUpdatesAndLateReports() {
        #expect(SubagentReport(envelope: report(status: "in_progress"))?.statusLabel == "In progress")
        #expect(SubagentReport(envelope: report(status: "in_progress", lateAfter: "2026-12-05T00:00:00Z"))?.statusLabel == "Late update")
        #expect(SubagentReport(envelope: report(status: "completed", lateAfter: "2026-12-05T00:00:00Z"))?.statusLabel == "Late")
        #expect(SubagentReport(envelope: report(status: "done")) == nil)
    }

    @Test func typedLookalikeReportStaysAnOrdinaryBubble() {
        #expect(special(report(status: "completed"), metadata: [:]) == nil)
    }

    @Test func legacyReportFramingParses() {
        let text = "<mux_subagent_report>\n<task_id>t9</task_id>\n<agent_type>exec</agent_type>\n<title>Old  report</title>\n<report_markdown>\nBody\n</report_markdown>\n</mux_subagent_report>"
        let r = SubagentReport(envelope: text)
        #expect(r?.taskId == "t9")
        #expect(r?.title == "Old report")
        #expect(r?.status == .completed)
        #expect(r?.reportMarkdown == "Body")
    }

    @Test func failureEnvelopeNeedsAKnownFooter() {
        let body = "<mux_subagent_failure>\n<task_id>t2</task_id>\n<agent_type>exec</agent_type>\n<error_type>workspace_turn_superseded</error_type>\n<error_message>\nboom\n</error_message>\n"
        let f = SubagentFailure(envelope: body + MachinePrompts.workspaceTurnFailureFooter + "\n</mux_subagent_failure>")
        #expect(f?.isSuperseded == true)
        #expect(f?.errorMessage == "boom")
        #expect(SubagentFailure(envelope: body + "Something else.\n</mux_subagent_failure>") == nil)
    }

    // MARK: Machine rows

    private func machine(_ text: String, metadata: [String: JSONValue]) -> MachineRow? {
        if case .machine(let r)? = special(text, metadata: metadata) {
            if r.kind != .bashMonitor { #expect(r.records.isEmpty) }
            return r
        }
        return nil
    }

    @Test func turnEndNudgesCollapseOnlyOnExactText() {
        let todo = MachinePrompts.todoNudges[0]
        #expect(machine(todo, metadata: visible)?.kind == .todoNudge)
        let joined = todo + MachinePrompts.nudgeSeparator + MachinePrompts.statusPageNudges[0]
        #expect(TurnEndNudge.statusPageKind(joined) == .withTodo)
        #expect(machine(joined, metadata: visible)?.kind == .statusPageNudge)
        let layout = joined + MachinePrompts.nudgeSeparator + MachinePrompts.layoutNudge
        #expect(TurnEndNudge.layoutParts(layout).map { [$0.todo, $0.statusPage] } == [true, true])
        #expect(TurnEndNudge.todoKind(MachinePrompts.legacyTodoNudges[0]) == .legacy)
        // A plugin's prompt joined to the nudge keeps a full (auto) bubble.
        #expect(special(todo + "\n\nPlugin says hi", metadata: visible) == .labeled(.auto))
    }

    @Test func backgroundWakeMatchesByOpening() {
        let r = machine("\n  Background sub-agent task(s) have completed. Reports follow.", metadata: visible)
        #expect(r?.kind == .backgroundWake)
        #expect(r?.summary == "Background sub-agents finished")
        #expect(special("Heartbeat: check in", metadata: visible) == .labeled(.auto))
    }

    @Test func contextBudgetWarningNeedsValidCounts() {
        let meta: (JSONValue) -> [String: JSONValue] = { mux in ["synthetic": true, "uiVisible": true, "muxMetadata": mux] }
        #expect(machine("w", metadata: meta(["type": "context-budget-warning", "contextTokens": 10, "maxTokens": 100, "final": true]))?.summary
            == "Context window ending: final handoff")
        #expect(machine("w", metadata: meta(["type": "context-budget-warning", "contextTokens": 10, "maxTokens": 100, "handoff": true]))?.summary
            == "Context handoff requested")
        #expect(machine("w", metadata: meta(["type": "context-budget-warning", "contextTokens": 10, "maxTokens": 0])) == nil)
    }

    private func monitor(_ records: [JSONValue]) -> String? {
        BashMonitorRecord.records(["type": "bash-monitor-wake", "records": .array(records)]).map(BashMonitorRecord.summary)
    }

    private func record(_ kind: String = "match", name: String = "build", extra: [String: JSONValue] = [:]) -> JSONValue {
        var r: [String: JSONValue] = ["kind": .string(kind), "displayName": .string(name), "filter": "ERR", "filterExclude": false]
        r.merge(extra) { $1 }
        return .object(r)
    }

    @Test func monitorWakeRetainsIndividualOutcomes() throws {
        let records = [
            record(extra: ["terminal": ["status": "exited", "exitCode": 0]]),
            record(extra: ["terminal": ["status": "exited", "exitCode": 3]]),
            record(extra: ["terminal": ["status": "exited"]]),
            record(extra: ["staleTerminal": ["status": "killed"]]),
            record(extra: ["terminal": ["status": "failed"]]),
            record(extra: ["terminal": ["status": "unknown"]]),
            record(extra: ["terminal": ["status": "exited", "exitCode": "bad"]]),
            record("monitor-lost", extra: ["lostReason": "runtime-failure"]), record("monitor-lost"),
        ]
        let row = try #require(machine("wake", metadata: ["muxMetadata": ["type": "bash-monitor-wake", "records": .array(records)]]))
        #expect(row.records.map(\.outcome) == [.exited(code: 0), .exited(code: 3), .exited(code: nil), .killed,
                                               .failed, .settledUnknown, .matched, .monitorFailed, .monitorStopped])
        #expect(row.records.filter(\.isFailure).map(\.outcome) == [.exited(code: 3), .killed, .failed])
        #expect(row.records.first { $0.outcome == .matched }?.settlement == nil)
    }

    @Test func bashMonitorWakeSummarizesItsRecords() {
        #expect(monitor([record()]) == "build monitor matched")
        #expect(monitor([record(extra: ["terminal": ["status": "exited", "exitCode": 2]])]) == "build exited (code 2)")
        #expect(monitor([record(extra: ["staleTerminal": ["status": "killed"]])]) == "build killed — earlier run, ID re-armed")
        #expect(monitor([record("monitor-lost", extra: ["lostReason": "runtime-failure"])]) == "build monitor failed")
        #expect(monitor([record(extra: ["terminal": ["status": "exited"]]), record(name: "b", extra: ["terminal": ["status": "failed"]])])
            == "2 background processes finished")
        #expect(monitor([record(), record("monitor-lost")]) == "2 background monitor updates")
        // A malformed settlement drops only itself.
        #expect(monitor([record(extra: ["terminal": ["status": "bogus"]])]) == "build monitor matched")
        #expect(monitor([["kind": "match", "displayName": "x"]]) == nil)
    }

    // MARK: Peer messages

    private func envelope(from: String, title: String?, message: String) -> String {
        var fields: [String: JSONValue] = ["from": .string(from), "relationship": "sibling", "message": .string(message)]
        if let title { fields["fromTitle"] = .string(title) }
        let json = String(decoding: try! JSONEncoder().encode(JSONValue.object(fields)), as: UTF8.self)
        return "<\(PeerMessage.envelopeTag)>\n\(json)\n</\(PeerMessage.envelopeTag)>"
    }

    private func peerMeta(title: String) -> [String: JSONValue] {
        ["synthetic": true, "uiVisible": true,
         "muxMetadata": ["type": "agent-peer-message", "fromWorkspaceId": "w2", "fromTitle": .string(title), "relationship": "sibling"]]
    }

    @Test func peerPayloadIsACardOnlyWhenTheSenderMatches() {
        let text = envelope(from: "w2", title: "Reviewer", message: "**Done**")
        #expect(special(text, role: "assistant", metadata: peerMeta(title: "Reviewer"))
            == .peerMessage(PeerMessage(fromWorkspaceId: "w2", fromTitle: "Reviewer", message: "**Done**")))
        #expect(special(text, role: "assistant", metadata: peerMeta(title: "Someone else")) == nil)
    }

    @Test func peerTriggerFoldsIntoItsShownCard() {
        let s = store()
        s.apply(row("payload", role: "assistant", seq: 1, text: envelope(from: "w2", title: "Reviewer", message: "hi"), metadata: peerMeta(title: "Reviewer")))
        let triggerMeta: [String: JSONValue] = ["synthetic": true, "uiVisible": true,
                                                "muxMetadata": ["type": "agent-peer-message", "fromWorkspaceId": "w2", "relationship": "sibling", "payloadMessageId": "payload"]]
        s.apply(row("trigger", seq: 2, text: "Peer agent w2 sent an agent message", metadata: triggerMeta))
        s.apply(row("orphan", seq: 3, text: "Peer agent w2 sent another", metadata: triggerMeta.merging(
            ["muxMetadata": ["type": "agent-peer-message", "fromWorkspaceId": "w2", "relationship": "sibling", "payloadMessageId": "gone"]]) { $1 }))
        let shown = SpecialMessage.foldingPeerTriggers(s.messages)
        #expect(shown.map(\.id) == ["payload", "orphan"])
        #expect(TranscriptItem.build(shown).first?.activity?.events.map(\.id) == ["payload", "orphan"])
        guard case .machine(let r)? = shown.last?.special else { Issue.record("orphan trigger is not a machine row"); return }
        #expect(r.kind == .peerTrigger)
    }

    // MARK: Other labels

    @Test func goalRowsReadTheirObjective() {
        let goal = special("Continue working on the goal.\n\n<untrusted_objective>\nShip &lt;it&gt; &amp;lt;\n</untrusted_objective>",
                           metadata: ["synthetic": true, "uiVisible": true, "kind": "goal_continuation"])
        #expect(goal == .goal(GoalCard(isBudgetLimit: false, description: "Xum is taking the next step automatically.", objective: "Ship <it> &lt;")))
        let limit = special("Budget reached.\n\nWrap up now.", metadata: ["synthetic": true, "uiVisible": true, "kind": "goal_budget_limit"])
        #expect(limit == .goal(GoalCard(isBudgetLimit: true, description: "Budget reached.", objective: nil)))
    }

    @Test func artifactInteractionNeedsTheFullRecord() {
        let full: JSONValue = ["id": "i1", "artifactPath": "a.html", "title": "Plan", "text": "Approve", "action": "send"]
        #expect(special("Approve", metadata: ["muxMetadata": ["type": "normal", "artifactInteraction": full]]) == .labeled(.fromArtifact(title: "Plan")))
        #expect(special("Approve", metadata: ["muxMetadata": ["type": "normal", "artifactInteraction": ["title": "Plan"]]]) == nil)
    }

    @Test func rolloverResetRowIsADivider() {
        let s = store()
        s.apply(["type": "message", "id": "r", "role": "assistant", "parts": [],
                 "metadata": ["historySequence": 1, "contextBoundaryKind": "reset", "muxMetadata": ["type": "context-window-rollover"]]])
        #expect(s.messages.first?.special == .contextBoundary("Context window rollover"))
    }
}
