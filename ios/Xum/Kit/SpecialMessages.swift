import Foundation

/// Machine-authored transcript rows and how the web presents them (MessageRenderer, UserMessage,
/// displayedMessageBuilder). Presentation comes only from backend-written metadata (`synthetic`,
/// `muxMetadata`, `kind`) or from envelopes inside rows the backend marked synthetic, so a user
/// who types a lookalike envelope still sees an ordinary bubble.
enum SpecialMessage: Hashable, Sendable {
    /// A compact right-aligned row, "summary ›", that expands to the raw prompt.
    case machine(MachineRow)
    case subagentReport(SubagentReport)
    case subagentFailure(SubagentFailure)
    case goal(GoalCard)
    /// Output of a local command, shown as terminal output.
    case localCommand(String)
    /// A user bubble with a label: "from artifact", or "auto" (dimmed) for other machine prompts.
    case labeled(UserRowLabel)
    /// The left-aligned "Message from …" card of an agent peer message.
    case peerMessage(PeerMessage)
    /// A context reset row (a rollover's fresh window): a labelled divider.
    case contextBoundary(String)
}

enum UserRowLabel: Hashable, Sendable {
    case fromArtifact(title: String)
    case auto

    var isDimmed: Bool { self == .auto }
}

struct MachineRow: Hashable, Sendable {
    enum Kind: Hashable, Sendable {
        case contextBudget, bashMonitor, peerTrigger, todoNudge, statusPageNudge, layoutNudge, backgroundWake
    }

    var kind: Kind
    var summary: String
    var content: String
    /// A peer trigger's payload row ("historyId\nfromWorkspaceId"): the trigger hides while that card shows.
    var peerPayloadKey: String?
    var records: [BashMonitorRecord] = []
}

struct SubagentReport: Hashable, Sendable {
    enum Status: String, Sendable { case inProgress = "in_progress", completed }

    var taskId: String
    var agentType: String
    var status: Status
    var title: String
    var reportMarkdown: String
    var lateAfter: String?
    var model: String?
    var thinkingLevel: String?
    var structuredOutput: String?

    /// The status line next to the agent type: a late report must not read as the awaited reply.
    var statusLabel: String {
        switch (status, lateAfter != nil) {
        case (.inProgress, false): "In progress"
        case (.inProgress, true): "Late update"
        case (.completed, true): "Late"
        case (.completed, false): "Completed"
        }
    }
}

struct SubagentFailure: Hashable, Sendable {
    var taskId: String
    var agentType: String
    var errorType: String
    var errorMessage: String
    var executionVersion: String?
    var executionId: String?

    var isSuperseded: Bool { errorType == "workspace_turn_superseded" }

    var title: String {
        if isSuperseded { return "New input took over" }
        return errorType == "workspace_turn_incomplete" ? "Workspace turn incomplete" : "Subagent task failed"
    }

    var body: String {
        isSuperseded ? "The workspace continues with the new input. This delegated turn won’t return a report." : errorMessage
    }
}

struct GoalCard: Hashable, Sendable {
    var isBudgetLimit: Bool
    var description: String
    var objective: String?

    var title: String { isBudgetLimit ? "Goal limit reached" : "Continuing active goal" }
}

struct PeerMessage: Hashable, Sendable {
    var fromWorkspaceId: String
    var fromTitle: String?
    var message: String

    var sender: String { fromTitle ?? fromWorkspaceId }
}

extension SpecialMessage {
    /// Whether the web leaves this persisted row out of the transcript.
    static func isHidden(role: String, meta: JSONValue?) -> Bool {
        let mux = meta?["muxMetadata"]
        let type = mux?["type"]?.string
        if type == "workflow-result" { return true }
        // Plan review snapshot/resolve/reopen records; feedback rows are real user messages.
        if type == "plan-review", mux?["kind"]?.string != "feedback" { return true }
        if role == "user", type == "compaction-request" { return false }
        return meta?["synthetic"]?.bool == true && meta?["uiVisible"]?.bool != true
    }

    /// How a visible row presents, or nil for an ordinary message.
    static func classify(role: String, text: String, meta: JSONValue?) -> SpecialMessage? {
        switch role {
        case "user": userRow(text: text, meta: meta)
        case "assistant": assistantRow(text: text, meta: meta)
        default: nil
        }
    }

    private static func userRow(text: String, meta: JSONValue?) -> SpecialMessage? {
        let synthetic = meta?["synthetic"]?.bool == true
        let mux = meta?["muxMetadata"]
        if synthetic, let row = contextBudgetRow(text: text, mux: mux) { return .machine(row) }
        if let records = BashMonitorRecord.records(mux) {
            return .machine(MachineRow(kind: .bashMonitor, summary: BashMonitorRecord.summary(records),
                                       content: text, records: records))
        }
        if synthetic, let trigger = peerTrigger(mux) {
            return .machine(MachineRow(kind: .peerTrigger, summary: "Agent message notification", content: text,
                                       peerPayloadKey: trigger.payloadMessageId.map { $0 + "\n" + trigger.fromWorkspaceId }))
        }
        if synthetic, let row = TurnEndNudge.row(text) { return .machine(row) }
        if synthetic, let summary = backgroundWakeSummary(text) {
            return .machine(MachineRow(kind: .backgroundWake, summary: summary, content: text))
        }
        if let output = localCommandOutput(text) { return .localCommand(output) }
        switch meta?["kind"]?.string {
        case "goal_continuation": return .goal(GoalCard(text: text, isBudgetLimit: false))
        case "goal_budget_limit": return .goal(GoalCard(text: text, isBudgetLimit: true))
        default: break
        }
        if synthetic, let report = SubagentReport(envelope: text) { return .subagentReport(report) }
        if synthetic, let failure = SubagentFailure(envelope: text) { return .subagentFailure(failure) }
        if let title = artifactInteractionTitle(mux) { return .labeled(.fromArtifact(title: title)) }
        return synthetic ? .labeled(.auto) : nil
    }

    private static func assistantRow(text: String, meta: JSONValue?) -> SpecialMessage? {
        if meta?["contextBoundaryKind"]?.string == "reset" {
            return .contextBoundary(meta?["muxMetadata"]?["type"]?.string == "context-window-rollover" ? "Context window rollover" : "Context reset")
        }
        // Authentic only when the envelope's sender matches the backend-written metadata.
        guard meta?["synthetic"]?.bool == true, let attribution = peerAttribution(meta?["muxMetadata"], requireType: true),
              let envelope = PeerMessage.parse(text),
              envelope.fromWorkspaceId == attribution.fromWorkspaceId, envelope.fromTitle == attribution.fromTitle,
              envelope.relationship == attribution.relationship
        else { return nil }
        return .peerMessage(PeerMessage(fromWorkspaceId: attribution.fromWorkspaceId, fromTitle: attribution.fromTitle, message: envelope.message))
    }

    /// Drops peer-message triggers whose payload card is among `messages`
    /// (StreamingMessageAggregator.foldAgentPeerTriggers): the trigger only repeats the card.
    static func foldingPeerTriggers(_ messages: [ChatMessage]) -> [ChatMessage] {
        let cards = peerCardMap(messages)
        guard !cards.isEmpty else { return messages }
        return messages.filter { m in
            guard case .machine(let row)? = m.special, let key = row.peerPayloadKey else { return true }
            return cards[key] == nil
        }
    }

    /// Maps a message folded out by `foldingPeerTriggers` to its rendered peer-message payload card,
    /// returning `message` unchanged when it is rendered directly.
    static func resolvedRenderedMessage(_ message: ChatMessage, in messages: [ChatMessage]) -> ChatMessage {
        guard case .machine(let row)? = message.special,
              let key = row.peerPayloadKey,
              let payload = peerCardMap(messages)[key] else {
            return message
        }
        return payload
    }

    private static func peerCardMap(_ messages: [ChatMessage]) -> [String: ChatMessage] {
        var cards: [String: ChatMessage] = [:]
        for m in messages {
            if case .peerMessage(let p)? = m.special {
                cards[m.id + "\n" + p.fromWorkspaceId] = m
            }
        }
        return cards
    }

    // MARK: - Rows

    private static func contextBudgetRow(text: String, mux: JSONValue?) -> MachineRow? {
        guard mux?["type"]?.string == "context-budget-warning",
              let used = mux?["contextTokens"]?.double, used.isFinite, used >= 0,
              let max = mux?["maxTokens"]?.double, max.isFinite, max > 0
        else { return nil }
        let summary = mux?["final"]?.bool == true ? "Context window ending: final handoff"
            : mux?["handoff"]?.bool == true ? "Context handoff requested" : "Context budget warning"
        return MachineRow(kind: .contextBudget, summary: summary, content: text)
    }

    private static func backgroundWakeSummary(_ text: String) -> String? {
        let t = text.drop(while: \.isWhitespace)
        for (opening, summary) in MachinePrompts.backgroundWakes where t.hasPrefix(opening) { return summary }
        return nil
    }

    private static func localCommandOutput(_ text: String) -> String? {
        let open = "<local-command-stdout>", close = "</local-command-stdout>"
        guard text.hasPrefix(open), text.hasSuffix(close), text.count >= open.count + close.count else { return nil }
        return String(text.dropFirst(open.count).dropLast(close.count)).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The "from artifact" label needs the full backend-written record (toArtifactInteractionDisplay).
    private static func artifactInteractionTitle(_ mux: JSONValue?) -> String? {
        guard let a = mux?["artifactInteraction"], a["id"]?.string != nil, a["artifactPath"]?.string != nil,
              a["text"]?.string != nil, a["action"]?.string == "send", let title = a["title"]?.string
        else { return nil }
        return title
    }

    // MARK: - Peer attribution

    struct PeerAttribution {
        var fromWorkspaceId: String
        var fromTitle: String?
        var relationship: String
        var payloadMessageId: String?
    }

    static let peerRelationships: Set<String> = ["sibling", "descendant", "ancestor", "unrelated", "main_chat", "side_chat", "tagged"]

    /// getValidAgentPeerMessageMeta / getValidAgentPeerTriggerMeta: corrupted attribution fails closed.
    static func peerAttribution(_ value: JSONValue?, requireType: Bool) -> PeerAttribution? {
        guard let v = value, v.object != nil else { return nil }
        if requireType, v["type"]?.string != "agent-peer-message" { return nil }
        guard let from = v["fromWorkspaceId"]?.string, !from.isEmpty,
              let rel = v["relationship"]?.string, peerRelationships.contains(rel) else { return nil }
        let title = v["fromTitle"]
        if let title, !title.isNull, title.string == nil { return nil }
        let payload = v["payloadMessageId"]?.string
        return PeerAttribution(fromWorkspaceId: from, fromTitle: title?.string, relationship: rel,
                               payloadMessageId: payload?.isEmpty == false ? payload : nil)
    }

    private static func peerTrigger(_ mux: JSONValue?) -> PeerAttribution? {
        switch mux?["type"]?.string {
        case "agent-peer-message": peerAttribution(mux, requireType: true)
        case "workspace-turn-task": peerAttribution(mux?["agentPeerMessageTrigger"], requireType: false)
        default: nil
        }
    }
}

// MARK: - Envelopes

extension SubagentReport {
    private static let thinkingLevels: Set<String> = ["off", "low", "medium", "high", "xhigh", "max"]

    /// parseSubagentReportEnvelope: JSON framing, else the legacy tag framing.
    init?(envelope content: String) {
        let open = "<mux_subagent_report>\n", close = "\n</mux_subagent_report>"
        guard content.hasPrefix(open), content.hasSuffix(close), content.count >= open.count + close.count else { return nil }
        let inner = String(content.dropFirst(open.count).dropLast(close.count))
        if let r = Self(json: inner) ?? Self(legacy: inner) { self = r } else { return nil }
    }

    private init?(json inner: String) {
        guard let v = JSONValue.parse(Data(inner.utf8)), v.object != nil,
              let taskId = v["taskId"]?.string, !taskId.isEmpty,
              let agentType = v["agentType"]?.string, !agentType.isEmpty,
              let status = v["status"]?.string.flatMap(Status.init(rawValue:)),
              let title = v["title"]?.string, !title.isEmpty,
              let report = v["reportMarkdown"]?.string, !report.isEmpty
        else { return nil }
        func optional(_ key: String) -> String? { v[key]?.string.flatMap { $0.isEmpty ? nil : $0 } }
        self.init(taskId: taskId, agentType: agentType, status: status, title: title, reportMarkdown: report,
                  lateAfter: optional("lateAfter"), model: optional("model"),
                  thinkingLevel: v["thinkingLevel"]?.string.flatMap { Self.thinkingLevels.contains($0) ? $0 : nil },
                  structuredOutput: v["structuredOutput"].map { $0.string ?? $0.prettyString })
    }

    /// Reports persisted before JSON framing.
    private init?(legacy inner: String) {
        var envelope = inner
        var structured: String?
        let soStart = "\n<structured_output_json>\n", soEnd = "\n</structured_output_json>"
        if envelope.hasSuffix(soEnd), let r = envelope.range(of: soStart, options: .backwards) {
            structured = String(envelope[r.upperBound...].dropLast(soEnd.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            envelope = String(envelope[..<r.lowerBound])
        }
        let reportEnd = "\n</report_markdown>", separator = "</title>\n<report_markdown>\n"
        guard envelope.hasSuffix(reportEnd) else { return nil }
        let body = String(envelope.dropLast(reportEnd.count))
        guard let sep = body.range(of: separator) else { return nil }
        let head = String(body[..<sep.lowerBound])
        let pattern = #"^<task_id>([^\n]*)</task_id>\n<agent_type>([^\n]*)</agent_type>\n(?:<status>([^\n]*)</status>\n)?<title>([\s\S]*)$"#
        guard let re = try? NSRegularExpression(pattern: pattern),
              let m = re.firstMatch(in: head, range: NSRange(head.startIndex..., in: head)) else { return nil }
        func group(_ i: Int) -> String? { Range(m.range(at: i), in: head).map { String(head[$0]) } }
        let taskId = group(1)?.trimmingCharacters(in: .whitespaces) ?? ""
        let agentType = group(2)?.trimmingCharacters(in: .whitespaces) ?? ""
        let rawStatus = group(3).map { $0.trimmingCharacters(in: .whitespaces) }.flatMap { $0.isEmpty ? nil : $0 } ?? "completed"
        let title = (group(4) ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let report = String(body[sep.upperBound...])
        guard !taskId.isEmpty, !agentType.isEmpty, let status = Status(rawValue: rawStatus), !title.isEmpty, !report.isEmpty else { return nil }
        self.init(taskId: taskId, agentType: agentType, status: status, title: title, reportMarkdown: report,
                  structuredOutput: structured.map(Self.legacyStructuredOutput))
    }

    private static func legacyStructuredOutput(_ block: String) -> String {
        var json = block
        if json.hasPrefix("```json"), json.hasSuffix("```") {
            json = String(json.dropFirst(7).dropLast(3)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard let v = JSONValue.parse(Data(json.utf8)) else { return json }
        return v.string ?? v.prettyString
    }
}

extension SubagentFailure {
    private static let footers: Set<String> = [MachinePrompts.subagentFailureFooter, MachinePrompts.workspaceTurnFailureFooter]

    /// parseSubagentFailureEnvelope: the whole producer envelope, else nothing.
    init?(envelope content: String) {
        let pattern = #"^<mux_subagent_failure>\n<task_id>([^\n<>]+)</task_id>\n(?:<execution_version>([^\n<>]+)</execution_version>\n)?(?:<execution_id>([^\n<>]+)</execution_id>\n)?<agent_type>([^\n<>]+)</agent_type>\n<error_type>([^\n<>]+)</error_type>\n<error_message>\n([\s\S]+)\n</error_message>\n([^\n]+)\n</mux_subagent_failure>$"#
        guard let re = try? NSRegularExpression(pattern: pattern),
              let m = re.firstMatch(in: content, range: NSRange(content.startIndex..., in: content)) else { return nil }
        func group(_ i: Int) -> String? { Range(m.range(at: i), in: content).map { String(content[$0]) } }
        guard let taskId = group(1), let agentType = group(4), let errorType = group(5), let message = group(6),
              let footer = group(7), Self.footers.contains(footer),
              [taskId, agentType, errorType, message].allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
        else { return nil }
        self.init(taskId: taskId, agentType: agentType, errorType: errorType, errorMessage: message,
                  executionVersion: group(2), executionId: group(3))
    }
}

extension PeerMessage {
    /// The wrapper's tag name. The tag is built from it, never written out whole, because
    /// agent tooling rewrites the literal tag in text it reads and writes.
    static let envelopeTag = "mux_agent_message"

    struct Envelope {
        var fromWorkspaceId: String
        var fromTitle: String?
        var relationship: String
        var message: String
    }

    /// parseAgentMessageEnvelope.
    static func parse(_ content: String) -> Envelope? {
        let open = "<\(envelopeTag)>\n", close = "\n</\(envelopeTag)>"
        guard content.hasPrefix(open), content.hasSuffix(close), content.count >= open.count + close.count else { return nil }
        let inner = String(content.dropFirst(open.count).dropLast(close.count))
        guard let v = JSONValue.parse(Data(inner.utf8)), v.object != nil,
              let from = v["from"]?.string, !from.isEmpty,
              let rel = v["relationship"]?.string, SpecialMessage.peerRelationships.contains(rel),
              let message = v["message"]?.string, !message.isEmpty
        else { return nil }
        return Envelope(fromWorkspaceId: from, fromTitle: v["fromTitle"]?.string.flatMap { $0.isEmpty ? nil : $0 },
                        relationship: rel, message: message)
    }
}

extension GoalCard {
    /// GoalSyntheticMessageContent: the objective between its tags; a budget limit's reason is
    /// the prompt's short first paragraph.
    init(text: String, isBudgetLimit: Bool) {
        self.isBudgetLimit = isBudgetLimit
        objective = Self.objective(text)
        if isBudgetLimit {
            description = Self.firstParagraph(text) ?? "Xum is wrapping up the current goal."
        } else {
            description = "Xum is taking the next step automatically."
        }
    }

    private static let openTag = "<untrusted_objective>", closeTag = "</untrusted_objective>"

    private static func objective(_ text: String) -> String? {
        guard let start = text.range(of: openTag), let end = text.range(of: closeTag, range: start.upperBound..<text.endIndex) else { return nil }
        let value = text[start.upperBound..<end.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return nil }
        // &amp; last so an escaped entity such as &amp;lt; decodes once.
        return [("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&apos;", "'"), ("&amp;", "&")]
            .reduce(value) { $0.replacingOccurrences(of: $1.0, with: $1.1) }
    }

    private static func firstParagraph(_ text: String) -> String? {
        guard let r = text.range(of: "\n\n") else { return nil }
        let p = text[..<r.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !p.isEmpty, p.count <= 160, !p.contains(openTag) else { return nil }
        return p
    }
}

// MARK: - Bash monitor wakes

struct BashMonitorRecord: Hashable, Sendable {
    enum Kind: String { case match, monitorLost = "monitor-lost" }
    struct Settlement: Hashable, Sendable { var status: String; var exitCode: Int? }

    var kind: Kind
    var displayName: String
    var lostReason: String?
    var terminal: Settlement?
    var staleTerminal: Settlement?

    var settlement: Settlement? { terminal ?? staleTerminal }

    enum Outcome: Equatable {
        case exited(code: Int?), killed, failed, settledUnknown, matched, monitorFailed, monitorStopped
    }

    var outcome: Outcome {
        if kind == .monitorLost { return lostReason == "runtime-failure" ? .monitorFailed : .monitorStopped }
        guard let settlement else { return .matched }
        switch settlement.status {
        case "exited": return .exited(code: settlement.exitCode)
        case "killed": return .killed
        case "failed": return .failed
        default: return .settledUnknown
        }
    }

    var isFailure: Bool {
        switch outcome {
        case .exited(let code): (code ?? 0) != 0
        case .killed, .failed: true
        case .settledUnknown, .matched, .monitorFailed, .monitorStopped: false
        }
    }

    /// getValidBashMonitorWakeRecords: every record valid, else the row is ordinary; a malformed
    /// settlement drops only that field.
    static func records(_ mux: JSONValue?) -> [BashMonitorRecord]? {
        guard mux?["type"]?.string == "bash-monitor-wake", let raw = mux?["records"]?.array, !raw.isEmpty else { return nil }
        var out: [BashMonitorRecord] = []
        for r in raw {
            guard r.object != nil, let kind = r["kind"]?.string.flatMap(Kind.init(rawValue:)),
                  let name = r["displayName"]?.string, r["filter"]?.string != nil, r["filterExclude"]?.bool != nil
            else { return nil }
            out.append(BashMonitorRecord(kind: kind, displayName: name, lostReason: r["lostReason"]?.string,
                                         terminal: settlement(r["terminal"]), staleTerminal: settlement(r["staleTerminal"])))
        }
        return out
    }

    private static func settlement(_ v: JSONValue?) -> Settlement? {
        guard let v, let status = v["status"]?.string, ["exited", "killed", "failed", "unknown"].contains(status) else { return nil }
        let code = v["exitCode"]
        if let code, code.double == nil { return nil }
        return Settlement(status: status, exitCode: code?.int)
    }

    /// BashMonitorWakeMessage's summarizeRecords.
    static func summary(_ records: [BashMonitorRecord]) -> String {
        if records.count == 1, let r = records.first {
            if r.kind == .monitorLost {
                return r.lostReason == "runtime-failure" ? "\(r.displayName) monitor failed" : "\(r.displayName) monitor stopped after restart"
            }
            return r.terminalSummary
        }
        let n = records.count
        let matches = records.filter { $0.kind == .match }
        let runtime = records.filter { $0.kind == .monitorLost && $0.lostReason == "runtime-failure" }
        let restart = records.filter { $0.kind == .monitorLost && $0.lostReason != "runtime-failure" }
        if matches.count == n {
            if matches.allSatisfy({ $0.settlement != nil }) { return "\(n) background processes finished" }
            if matches.contains(where: { $0.settlement != nil }) { return "\(n) background monitor updates" }
            return "\(n) background monitors matched"
        }
        if runtime.count == n { return "\(n) background monitors failed" }
        if restart.count == n { return "\(n) background monitors stopped after restart" }
        return "\(n) background monitor updates"
    }

    private var terminalSummary: String {
        guard let s = settlement else { return "\(displayName) monitor matched" }
        // A stale settlement belongs to the earlier run of a re-armed process ID.
        let suffix = terminal == nil ? " — earlier run, ID re-armed" : ""
        switch s.status {
        case "exited": return s.exitCode.map { "\(displayName) exited (code \($0))\(suffix)" } ?? "\(displayName) exited\(suffix)"
        case "killed": return "\(displayName) killed\(suffix)"
        case "failed": return "\(displayName) failed\(suffix)"
        default: return "\(displayName) settled\(suffix)"
        }
    }
}

// MARK: - Turn-end nudges

enum TurnEndNudge {
    /// classifyTodo/StatusPage/LayoutTurnEndNudgePrompt: exact texts only, so a nudge joined to a
    /// plugin's prompt keeps its bubble.
    static func row(_ text: String) -> MachineRow? {
        if let todo = todoKind(text) {
            let summary = todo == .current ? "Asked the agent to update its TODO list and finish open items" : "Asked the agent to update its TODO list"
            return MachineRow(kind: .todoNudge, summary: summary, content: text)
        }
        if let status = statusPageKind(text) {
            let summary = status == .withTodo ? "Asked the agent to update its TODO list and status page" : "Asked the agent to update its status page"
            return MachineRow(kind: .statusPageNudge, summary: summary, content: text)
        }
        if let parts = layoutParts(text) {
            let summary = switch (parts.todo, parts.statusPage) {
            case (false, false): "Asked the agent to re-publish HTML artifacts and fix layout issues"
            case (true, false): "Asked the agent to update its TODO list and fix HTML artifact layout issues"
            case (false, true): "Asked the agent to update its status page and fix HTML artifact layout issues"
            case (true, true): "Asked the agent to update its TODO list and status page, and fix HTML artifact layout issues"
            }
            return MachineRow(kind: .layoutNudge, summary: summary, content: text)
        }
        return nil
    }

    enum TodoKind { case current, legacy }
    enum StatusKind { case alone, withTodo }

    static func todoKind(_ text: String) -> TodoKind? {
        if MachinePrompts.todoNudges.contains(text) { return .current }
        return MachinePrompts.legacyTodoNudges.contains(text) ? .legacy : nil
    }

    static func statusPageKind(_ text: String) -> StatusKind? {
        if MachinePrompts.statusPageNudges.contains(text) { return .alone }
        for nudge in MachinePrompts.statusPageNudges {
            let suffix = MachinePrompts.nudgeSeparator + nudge
            if text.hasSuffix(suffix), todoKind(String(text.dropLast(suffix.count))) == .current { return .withTodo }
        }
        return nil
    }

    static func layoutParts(_ text: String) -> (todo: Bool, statusPage: Bool)? {
        if text == MachinePrompts.layoutNudge { return (false, false) }
        let suffix = MachinePrompts.nudgeSeparator + MachinePrompts.layoutNudge
        guard text.hasSuffix(suffix) else { return nil }
        let before = String(text.dropLast(suffix.count))
        if todoKind(before) == .current { return (true, false) }
        guard let status = statusPageKind(before) else { return nil }
        return (status == .withTodo, true)
    }
}

/// Xum's machine prompt texts (src/common/utils/machineTurnPrompts.ts and friends), byte for byte:
/// rows are recognized by exact text or opening.
enum MachinePrompts {
    static let todoNudges: [String] = [
        "<notification>\nYou ended your turn, but your TODO list still has pending or in-progress items. First finish the open items that are still in scope and that you can do now. Do not start an item that you said waits on something. Then update the list with todo_write so it matches what you actually did: mark finished items completed and remove items you dropped. If an item stays open on purpose, for example because it waits for the user, keep it and say why in one sentence.\n</notification>",
        "<notification>\nYou ended your turn, but your TODO list still has pending or in-progress items. First finish the open items that are still in scope and that you can do now. Then update the list with todo_write so it matches what you actually did: mark finished items completed and remove items you dropped. If an item stays open on purpose, for example because it waits for the user, keep it and say why in one sentence.\n</notification>",
    ]
    static let legacyTodoNudges: [String] = [
        "<notification>\nYou ended your turn, but your TODO list still has pending or in-progress items. Update it now with todo_write so it matches what you actually did: mark finished items completed and remove items you dropped. If an item is still open on purpose, keep it and say why in one sentence. Do not start new work.\n</notification>",
    ]
    static let statusPageNudges: [String] = [
        "<notification>\nYou ended your turn, but the status page the user sees instead of this chat is blank, still shows Xum's placeholder, or did not change this turn. Update $XUM_SCRATCH_DIR/artifacts/status.html in place now so it shows the current status, progress and results, and anything that waits on the user. Do not redo work you already did.\n</notification>",
        "<notification>\nYou ended your turn without a status update, and the status page the user sees instead of this chat is blank, still shows Xum's placeholder, or did not change this turn. Call status_update now with the current status, progress and results, and anything that waits on the user. Do not redo work you already did.\n</notification>",
    ]
    static let layoutNudge = "<notification>\nYou ended your turn, but Xum checked the layout of a published HTML artifact that changed since you last published it and found an issue that no publish result has shown you. Publish each HTML artifact that changed since you last published it again with the artifact tool: its result lists the layout issues. Fix the ones that matter and publish again to confirm. Do not redo work you already did.\n</notification>"
    static let nudgeSeparator = "\n\n"
    static let failedBackgroundWake = "Background sub-agents failed"
    /// getBackgroundWorkWakeSummary, in its order.
    static let backgroundWakes: [(opening: String, summary: String)] = [
        ("Background workspace turn(s) have reached a terminal state:", "Background workspace turn finished"),
        ("You have active background ", "Waiting for background work"),
        ("Background sub-agent task(s) have completed.", "Background sub-agents finished"),
        ("Background sub-agent task(s) failed terminally and will not produce reports.", failedBackgroundWake),
        ("The workflow below has finished.", "Background workflow finished"),
    ]
    static let subagentFailureFooter = "This sub-agent task failed terminally and will not produce a report. Do not re-await it."
    static let workspaceTurnFailureFooter = "This delegated workspace turn ended without a final report. Do not re-await this execution. Other workspace activity can continue."
}
