import Foundation

extension ChatMessage {
    fileprivate var activityRowID: String { "activity." + id }

    var isReaderMessage: Bool {
        guard role == .user else { return false }
        switch special {
        case nil, .labeled(.fromArtifact): return true
        default: return false
        }
    }
}

enum TranscriptItem: Equatable {
    case message(Int)
    case group(ActivityGroup)

    var activity: ActivityGroup? {
        if case .group(let group) = self { return group }
        return nil
    }

    static func build(_ messages: [ChatMessage]) -> [TranscriptItem] {
        let lastUser = messages.lastIndex(where: \.isReaderMessage) ?? -1
        var items: [TranscriptItem] = []
        var events: [ActivityEvent] = []
        func flush(before index: Int) {
            guard let first = events.first else { return }
            items.append(.group(ActivityGroup(id: first.trigger.activityRowID, events: events, isLatestTurn: index > lastUser)))
            events = []
        }
        for (index, message) in messages.enumerated() {
            if message.failure == nil, !message.isPartial, let event = ActivityEvent(message) {
                if event.isNudge, !events.isEmpty {
                    events[events.count - 1].foldedNudges.append(message)
                } else {
                    events.append(event)
                }
            } else if !events.isEmpty, message.isActivityWork {
                events[events.count - 1].work.append(message)
            } else {
                flush(before: index)
                items.append(.message(index))
            }
        }
        flush(before: messages.endIndex)
        return items
    }
}

struct ActivityGroup: Identifiable, Hashable {
    let id: String
    let events: [ActivityEvent]
    let isLatestTurn: Bool

    var triggerRowIDs: [String] {
        events.flatMap { [$0.trigger.activityRowID] + $0.foldedNudges.map(\.activityRowID) }
    }

    var running: ToolCall? { events.last?.work.last?.tools.last { $0.state == .running } }
    var isThinking: Bool { running == nil && events.last?.work.last?.isStreaming == true }
    var isLive: Bool { running != nil || isThinking }
    var stepCount: Int { events.reduce(0) { $0 + $1.tools.count + $1.earlierSteps } }
}

struct ActivityEvent: Identifiable, Hashable {
    enum Tone { case neutral, failure, sky, violet, warning }
    enum Result: Hashable {
        case plain(String), pill(String)

        var text: String {
            switch self { case .plain(let text), .pill(let text): text }
        }
    }

    let trigger: ChatMessage
    var id: String { trigger.id }
    var foldedNudges: [ChatMessage] = []
    var work: [ChatMessage] = []
    var tools: [ToolCall] { work.flatMap(\.tools) }
    /// Steps of the work that are not loaded.
    var earlierSteps: Int { work.reduce(0) { $0 + ($1.earlier?.steps ?? 0) } }
    var finishedTools: [ToolCall] { tools.filter { $0.state != .running } }
    let title: String
    let symbol: String
    var tone: Tone = .neutral
    var result: Result?
    private var source: String?
    private var isEarlierRun = false
    private(set) var isNudge = false

    init?(_ message: ChatMessage) {
        guard message.compaction == nil, let special = message.special else { return nil }
        trigger = message
        switch special {
        case .machine(let row):
            let record = row.records.count == 1 ? row.records.first : nil
            title = record?.displayName ?? row.summary
            switch row.kind {
            case .bashMonitor:
                result = record?.result
                isEarlierRun = row.records.contains { $0.terminal == nil && $0.staleTerminal != nil }
                if record?.kind == .monitorLost {
                    symbol = "dot.radiowaves.up.forward"
                    tone = .warning
                } else {
                    symbol = record?.outcome == .matched ? "dot.radiowaves.up.forward" : "terminal"
                    if row.records.contains(where: \.isFailure) { tone = .failure }
                }
            case .backgroundWake:
                symbol = "bell"
                if row.summary == MachinePrompts.failedBackgroundWake {
                    tone = .failure
                    result = .pill("Failed")
                }
            case .contextBudget:
                symbol = "exclamationmark.triangle"
                tone = .warning
            case .peerTrigger:
                symbol = "bubble.left"
                tone = .violet
                source = "Agent message"
            case .todoNudge, .statusPageNudge, .layoutNudge:
                symbol = row.kind == .todoNudge ? "checklist" : "rectangle.3.group"
                isNudge = true
            }
        case .subagentReport(let report):
            title = report.title
            symbol = "person.2"
            tone = .sky
            result = .plain(report.statusLabel)
            source = "Sub-agent · " + report.agentType
        case .subagentFailure(let failure):
            title = failure.title
            symbol = failure.isSuperseded ? "arrow.left.arrow.right" : "person.2"
            source = "Sub-agent · " + failure.agentType
            if !failure.isSuperseded {
                result = .pill("Failed")
                tone = .failure
            }
        case .peerMessage(let peer):
            title = "Message from " + peer.sender
            symbol = "bubble.left"
            source = "Agent message"
            tone = .violet
        case .goal(let goal):
            guard !goal.isBudgetLimit else { return nil }
            title = goal.title
            symbol = "target"
            source = "Goal"
        case .localCommand, .labeled, .contextBoundary: return nil
        }
    }

    var wakePrompt: String? {
        let prompts = ([trigger] + foldedNudges).compactMap { message -> String? in
            guard case .machine(let row) = message.special else { return nil }
            return row.content
        }
        return prompts.isEmpty ? nil : prompts.joined(separator: "\n\n")
    }

    var detail: String {
        var parts = [source].compactMap { $0 }
        let steps = finishedTools
        if !steps.isEmpty {
            let count = steps.count + earlierSteps
            parts.append(count == 1 ? "Ran 1 step" : "Ran \(count) steps")
            if earlierSteps == 0, let span = steps.stepSpan { parts.append(ChatFormat.duration(span)) }
        } else if parts.isEmpty {
            parts.append("Woke the agent")
        }
        if isEarlierRun { parts.append("earlier run") }
        return parts.joined(separator: " · ")
    }
}

private extension ChatMessage {
    var isActivityWork: Bool {
        role == .assistant && special == nil && compaction == nil && failure == nil && !isPartial && !hasVisibleText
            && earlier?.hasText != true && !(tools + (earlier?.calls ?? [])).contains { $0.name == "propose_plan" || AnsweredQuestions(tool: $0) != nil }
    }
}

extension BashMonitorRecord {
    var result: ActivityEvent.Result {
        switch outcome {
        case .exited(let code?): isFailure ? .pill("Exit \(code)") : .plain("Exit 0")
        case .exited(nil): .plain("Exited")
        case .killed: .pill("Killed")
        case .failed: .pill("Failed")
        case .settledUnknown: .plain("Settled")
        case .matched: .plain("Matched")
        case .monitorFailed: .plain("Monitor failed")
        case .monitorStopped: .plain("Monitor stopped")
        }
    }
}

struct ActivityExpansion {
    var groups: [String: Bool] = [:]
    var events: Set<String> = []

    func isExpanded(_ group: ActivityGroup) -> Bool {
        if group.events.count == 1 { return true }
        if let choice = groups[group.id] { return choice }
        if !groups.isEmpty, let previous = group.triggerRowIDs.lazy.compactMap({ groups[$0] }).first { return previous }
        return group.isLatestTurn || group.isLive
    }

    mutating func reveal(messageId: String, in items: [TranscriptItem]) -> (row: String, event: String)? {
        for case .group(let group) in items {
            for event in group.events where event.id == messageId || event.work.contains(where: { $0.id == messageId })
                || event.foldedNudges.contains(where: { $0.id == messageId }) {
                groups[group.id] = true
                events.insert(event.id)
                return (group.id, event.id)
            }
        }
        return nil
    }
}
