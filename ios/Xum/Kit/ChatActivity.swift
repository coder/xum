import Foundation

/// `auto-retry-scheduled` / `-starting` / `-abandoned` (stream.ts AutoRetry*EventSchema), kept as
/// the web's WorkspaceStore keeps `autoRetryStatus`: a new stream or a clean end clears it.
enum AutoRetryStatus: Hashable, Sendable {
    case scheduled(attempt: Int, retryAt: Date)
    case starting(attempt: Int)
    case abandoned(reason: String)

    init?(event ev: JSONValue) {
        switch ev["type"]?.string {
        case "auto-retry-scheduled":
            let at = (ev["scheduledAt"]?.double ?? Date().timeIntervalSince1970 * 1000) + (ev["delayMs"]?.double ?? 0)
            self = .scheduled(attempt: ev["attempt"]?.int ?? 1, retryAt: Date(timeIntervalSince1970: at / 1000))
        case "auto-retry-starting":
            self = .starting(attempt: ev["attempt"]?.int ?? 1)
        case "auto-retry-abandoned":
            self = .abandoned(reason: ev["reason"]?.string ?? "")
        default:
            return nil
        }
    }

    /// The backend owns the next attempt: the web offers no manual Retry then (RetryBarrier.tsx).
    var isActive: Bool {
        if case .abandoned = self { return false }
        return true
    }

    /// RetryBarrier's ABANDON_REASON_LABELS; error types show as sent.
    static func abandonLabel(_ reason: String) -> String {
        [
            "user_interrupt": "you stopped it", "task_stopped": "the task was stopped", "task_failed": "the task failed",
            "disabled_by_user": "auto-retry is turned off", "context_changed": "the conversation changed",
        ][reason] ?? reason
    }

    /// The line under the error: "Trying again in 20 s, attempt 2."
    func line(now: Date = Date()) -> String {
        switch self {
        case .scheduled(let attempt, let at):
            let s = Int(max(0, at.timeIntervalSince(now)).rounded(.up))
            return s > 0 ? "Trying again in \(s) s, attempt \(attempt)." : "Trying again, attempt \(attempt)."
        case .starting(let attempt):
            return "Trying again, attempt \(attempt)."
        case .abandoned(let reason):
            return "Stopped retrying: \(Self.abandonLabel(reason))"
        }
    }
}

/// A turn's error as the row carries it (`metadata.error` / `errorType`, or a live `stream-error`).
struct StreamFailure: Hashable, Sendable {
    var message: String
    var type: String

    var title: String {
        switch type {
        case "server_error", "network", "stream_truncated", "empty_output", "retry_failed": "The model stopped responding"
        case "rate_limit": "Rate limited"
        case "context_exceeded", "context_budget_blocked": "Context window is full"
        case "model_refusal": "The model refused"
        case "nothing_to_send": "Nothing to send"
        default: "Something went wrong"
        }
    }

    /// RetryBarrier hides itself for a full context: compacting is the way on (retryBarrierDerivation.ts).
    var isContextFull: Bool { type == "context_exceeded" }
}

/// What the status line at the end of the transcript says while a turn runs (docs/02 §4.1).
struct ChatActivity: Equatable {
    var turnActive = false
    /// The transcript shown is from before the connection.
    var catchingUp = false
    var reconnecting = false
    var interrupting = false
    var compacting = false
    var runtimeDetail: String?
    var runningToolName: String?
    var workspaceStatusMessage: String?
    var isReasoning = false
    var isStreamingText = false
    var waitingForAnswer = false
    /// The streaming message has produced nothing yet (or no stream has started).
    var hasOutput = false

    /// Takes priority over both the status line and a background group’s running tool.
    var lifecyclePhrase: String? {
        if catchingUp { return "Catching up…" }
        guard turnActive else { return nil }
        if reconnecting { return "Reconnecting…" }
        if interrupting { return "Stopping…" }
        if compacting { return "Compacting the conversation" }
        if let d = runtimeDetail, !d.isEmpty { return d }
        return nil
    }

    var phrase: String? {
        if let lifecyclePhrase { return lifecyclePhrase }
        guard turnActive else { return nil }
        if let tool = runningToolName { return workspaceStatusMessage ?? "Running \(tool)" }
        if isReasoning { return "Thinking…" }
        if isStreamingText { return "Writing…" }
        if waitingForAnswer { return "Waiting for your answer" }
        return hasOutput ? "Thinking…" : "Starting…"
    }
}

/// The rounded rows above the composer, in display order (docs/02 §4.2).
enum ChatDock: Int, CaseIterable, Hashable, Sendable {
    case connection, queued, notSent

    /// Which one stays when only one fits.
    private var priority: Int {
        switch self {
        case .connection: 0
        case .notSent: 1
        case .queued: 2
        }
    }

    /// The transcript height under which only one dock shows (docs/04 §2).
    static let shortTranscript: CGFloat = 240

    /// Whether only one dock shows, from the transcript's height and the docks' height now and
    /// with every dock shown. Folding the docks gives their room to the transcript, so a rule on
    /// the transcript's height alone could fold them, grow the transcript past the limit, unfold
    /// them and repeat in one layout pass forever: the app froze opening such a chat.
    static func isShort(transcript: CGFloat, docks: CGFloat, expandedDocks: CGFloat?) -> Bool {
        transcript + docks - (expandedDocks ?? docks) < shortTranscript
    }

    /// Every present dock in order, or when the window is short the most important one and how
    /// many others it stands for.
    static func visible(_ present: Set<ChatDock>, short: Bool) -> (shown: [ChatDock], hidden: Int) {
        let ordered = allCases.filter(present.contains)
        guard short, ordered.count > 1, let top = ordered.min(by: { $0.priority < $1.priority }) else { return (ordered, 0) }
        return ([top], ordered.count - 1)
    }
}

/// Reconnect backoff as the store runs it: 1, 2, 4, 8, then 15 s.
enum ReconnectBackoff {
    static func delay(attempt: Int) -> Int { min(1 << min(max(0, attempt - 1), 4), 15) }
}
