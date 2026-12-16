import Foundation
import Observation

/// `interrupted`: cut short by Stop or a stream abort, not a tool failure (docs/02 §3.2).
enum ToolState: Hashable, Sendable { case running, done, failed, interrupted }

struct ToolCall: Identifiable, Hashable, Sendable {
    var id: String
    var name: String
    var input: JSONValue
    var output: JSONValue?
    var state: ToolState
    var startedAt: Date?
    var endedAt: Date?
    var liveOutput: String = ""
    /// The result's attachment cards (web: AttachFileToolCall's previews), computed once when
    /// the output arrives: the parser scans megabytes of base64, which must not rerun per render.
    var attachmentCards: [ToolAttachmentCard] = []

    /// Nil for a finished call whose end time is unknown (persisted parts carry no end time).
    var duration: TimeInterval? {
        guard let s = startedAt, state == .running || endedAt != nil else { return nil }
        return (endedAt ?? Date()).timeIntervalSince(s)
    }
}

enum ChatPart: Hashable, Sendable, Identifiable {
    case text(id: String, String)
    case reasoning(id: String, String)
    case tool(ToolCall)

    var id: String {
        switch self {
        case .text(let id, _), .reasoning(let id, _): id
        case .tool(let t): t.id
        }
    }
}

enum ChatRole: String, Sendable { case user, assistant, system }

/// Compaction rows: the `/compact` request (a user row whose text is the long summarization
/// prompt) and the summary that replaces the history before it.
enum CompactionKind: Hashable, Sendable {
    /// `parsed` is `muxMetadata.parsed` (model, maxOutputTokens, followUpContent): the settings a
    /// failed compaction is retried with (the web's retryWithCompaction keeps them).
    case request(command: String, parsed: JSONValue?)
    /// `source` is the server's `compacted` value: "user", "idle", "heartbeat" (or "auto").
    case summary(source: String)
}

struct ChatMessage: Identifiable, Hashable, Sendable {
    var id: String
    var role: ChatRole
    var parts: [ChatPart]
    var model: String?
    var agentId: String?
    var timestamp: Date?
    var historySequence: Int?
    var isStreaming = false
    var reasoningStartedAt: Date?
    var reasoningEndedAt: Date?
    /// When each text part began (its first delta), by part id.
    var textStartedAt: [String: Date] = [:]
    /// The server time (ms) of each streamed part's first event, by part id (`stream-rewind`).
    var partStampedAt: [String: Double] = [:]
    var compaction: CompactionKind?
    /// `file` parts (attachments, review images): shown by name, their data is not loaded.
    var files: [AttachedFile] = []
    /// Question tool calls this row answers (`muxMetadata.askUserQuestionAnswer`).
    var answersQuestionIds: [String] = []
    /// The turn ended on an error (`metadata.error`, or a live `stream-error`).
    var failure: StreamFailure?
    /// The row's original `muxMetadata` (skill and slash-command refs), kept so a retry can
    /// re-send them (the web's buildFollowUpFromSource preserves the skill metadata).
    var muxMetadata: JSONValue?
    /// The turn was cut short (`metadata.partial`, or a `stream-abort`).
    var isPartial = false
    /// A machine-authored row's presentation (sub-agent report, wake, nudge, peer message).
    var special: SpecialMessage?
    /// A local row for this send, shown until the server's row for it arrives.
    var sendingId: String?
    /// What Edit puts back in the composer; nil for a row that cannot be edited.
    var editText: String?
    /// Review notes the message carries (`muxMetadata.reviews`), shown as cards, not as its text.
    var reviews: [JSONValue] = []

    var text: String {
        parts.compactMap { if case .text(_, let t) = $0 { return t }; return nil }.joined()
    }
    var tools: [ToolCall] { parts.compactMap { if case .tool(let t) = $0 { return t }; return nil } }
}

struct AttachedFile: Hashable, Sendable {
    var name: String
    var mediaType: String
    /// The part's `data:` URL (images show as thumbnails).
    var url: String?
}

extension AttachedFile {
    init?(part: JSONValue) {
        guard part["type"]?.string == "file" else { return nil }
        let mediaType = part["mediaType"]?.string ?? ""
        self.init(name: part["filename"]?.string ?? Self.unnamed(mediaType), mediaType: mediaType, url: part["url"]?.string)
    }

    init(_ part: FilePart) {
        self.init(name: part.filename ?? Self.unnamed(part.mediaType), mediaType: part.mediaType, url: part.url)
    }

    private static func unnamed(_ mediaType: String) -> String { mediaType.hasPrefix("image/") ? "Image" : "File" }

    var isImage: Bool { mediaType.hasPrefix("image/") && url != nil }
    var filePart: FilePart? { url.map { FilePart(url: $0, mediaType: mediaType, filename: name) } }
}

/// The queued follow-up as the web's WorkspaceStore builds it from `queued-message-changed`:
/// the backend's visible queue joined into one message.
struct QueuedMessage: Equatable, Sendable {
    enum DispatchMode: String, Sendable, CaseIterable {
        /// "Send after step": delivered at the next tool boundary.
        case toolEnd = "tool-end"
        /// "Send after turn": waits for the turn to end.
        case turnEnd = "turn-end"

        var menuLabel: String { self == .toolEnd ? "Send after step" : "Send after turn" }
        var statusLabel: String { self == .toolEnd ? "Sends after this step" : "Sends after this turn" }
    }

    /// Changes whenever the visible projection does, so a per-card action (Send now) resets.
    var id: String
    var text: String
    var fileParts: [FilePart]
    /// ReviewNoteData, as sent: Edit puts them back in the composer.
    var reviews: [JSONValue]
    var sendIds: [String]
    var dispatchMode: DispatchMode
    var isCompaction: Bool
    /// A message sent from an artifact: the artifact's, not a draft, so it has no Edit.
    var isArtifactSend: Bool

    init?(event ev: JSONValue) {
        let texts = ev["queuedMessages"]?.array ?? []
        let parts = (ev["fileParts"]?.array ?? []).compactMap(FilePart.init(json:))
        let reviews = ev["reviews"]?.array ?? []
        guard !texts.isEmpty || !parts.isEmpty || !reviews.isEmpty else { return nil }
        text = ev["displayText"]?.string ?? ""
        fileParts = parts
        self.reviews = reviews
        sendIds = (ev["sendIds"]?.array ?? []).compactMap(\.string)
        dispatchMode = DispatchMode(rawValue: ev["queueDispatchMode"]?.string ?? "") ?? .toolEnd
        isCompaction = ev["hasCompactionRequest"]?.bool == true
        isArtifactSend = ev["artifactInteraction"].map { !$0.isNull } ?? false
        let key: JSONValue = [
            .string(text), .array(parts.map { [.string($0.mediaType), .string($0.filename ?? ""), .number(Double($0.url.count))] }),
            .array(reviews.map { [$0["filePath"] ?? .null, $0["lineRange"] ?? .null] }),
            .string(dispatchMode.rawValue), .bool(isCompaction), ev["artifactInteraction"]?["id"] ?? .null,
        ]
        id = "queued-\(ev["workspaceId"]?.string ?? "")-\(key.prettyString)"
    }

    /// What the card shows: review blocks are left out when the message carries reviews.
    var preview: String {
        let shown = !reviews.isEmpty
            ? text.replacing(/<review>[\s\S]*?<\/review>\s*/, with: "").replacing(/<artifact_annotation\b[^>]*>[\s\S]*?<\/artifact_annotation>\s*/, with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            : text
        return shown.isEmpty ? "Queued message ready" : shown
    }
}

struct TodoItem: Hashable, Sendable {
    var content: String
    var status: String
    var waitingOn: String? = nil
}

/// Open `ask_user_question` call: the question card replaces the composer.
struct PendingQuestion: Hashable, Sendable {
    struct Option: Hashable, Sendable { var label: String; var description: String }
    struct Question: Hashable, Sendable {
        var question: String
        var header: String
        var options: [Option]
        var multiSelect: Bool
    }
    var toolCallId: String
    var questions: [Question]
    /// Non-blocking questions returned at once and take their answer as a normal message.
    var answerByMessage: Bool

    init?(tool: ToolCall) {
        guard tool.name == "ask_user_question", let qs = tool.input["questions"]?.array else { return nil }
        let async = tool.output?["ui_only"]?["ask_user_question"]?["answerDelivery"]?.string == "message"
        guard async || (tool.output == nil && tool.state == .running) else { return nil }
        answerByMessage = async
        toolCallId = tool.id
        questions = qs.compactMap { q in
            guard let text = q["question"]?.string else { return nil }
            let opts = (q["options"]?.array ?? []).compactMap { o -> Option? in
                guard let l = o["label"]?.string else { return nil }
                return Option(label: l, description: o["description"]?.string ?? "")
            }
            return Question(question: text, header: q["header"]?.string ?? "", options: opts, multiSelect: q["multiSelect"]?.bool ?? false)
        }
        if questions.isEmpty { return nil }
    }
}

/// A bash call the sandbox blocked, waiting for the user to let it run once outside
/// (`bash-sandbox-approval`, answered with `workspace.answerSandboxApproval`).
struct SandboxApproval: Hashable, Sendable {
    var toolCallId: String
    var script: String
    var reason: String
}

/// Input the server returned instead of running it (Stop with a queued follow-up, a refused
/// queued send): `held-inputs-changed` lists it until a composer takes or discards it.
struct HeldInput: Hashable, Sendable {
    var id: String
    var text: String
}

/// A one-shot `restore-to-input`; `seq` tells repeated restores of the same text apart.
struct RestoredInput: Equatable, Sendable {
    var seq: Int
    var text: String
    var fileParts: [FilePart] = []
    var heldInputIds: [String]
    /// Review notes cannot be put back in this composer, so such an input stays held.
    var textOnly: Bool
}

/// One workspace's chat: replays `workspace.onChat` (full) then applies live events, mirroring the
/// web client's StreamingMessageAggregator closely enough for the phone UI. Unknown events are
/// ignored so newer servers never break the app.
@Observable
final class ChatStore {
    let workspaceId: String
    let voice: VoiceAssistant
    @ObservationIgnored private var spokenStream: String?

    func toggleListening() {
        // Tokens already received before the tap belong to the muted interval.
        flushDeltas()
        if voice.listening { voice.mute() } else { voice.listen() }
    }

    private func interruptSpeech() {
        spokenStream = nil
        if voice.listening { voice.interrupt() }
    }

    /// The replay being built. While a reconnect replays, `heldTranscript` keeps the last complete
    /// transcript on screen and is swapped out at `caught-up` (docs/02 §3.3).
    ///
    /// Until the replay catches up, changes to it notify no one: the transcript is hidden until
    /// then, yet each replayed row re-rendered the chat and applied a snapshot, so a chat with a
    /// few hundred rows took over ten seconds to open at 5 fps. `caught-up` (or a failed replay)
    /// publishes the whole replay at once.
    private(set) var rows: [ChatMessage] {
        get {
            access(keyPath: \.rows)
            return rowStorage
        }
        set {
            if !keepsRowPositions { rowPositions = nil }
            if holdsRowUpdates {
                rowStorage = newValue
            } else {
                withMutation(keyPath: \.rows) { rowStorage = newValue }
            }
            transcriptChanged()
        }
        _modify {
            access(keyPath: \.rows)
            if !keepsRowPositions { rowPositions = nil }
            if holdsRowUpdates {
                yield &rowStorage
            } else {
                _$observationRegistrar.willSet(self, keyPath: \.rows)
                defer { _$observationRegistrar.didSet(self, keyPath: \.rows) }
                yield &rowStorage
            }
            transcriptChanged()
        }
    }
    @ObservationIgnored private var rowStorage: [ChatMessage] = []
    /// Where each message ID sits in `rows`. A replay looks every row up, and scanning `rows` for
    /// it made opening a long chat quadratic. Any change to `rows` but `upsert` and `mutate`
    /// drops it, and the next lookup rebuilds it.
    @ObservationIgnored private var rowPositions: [String: Int]?
    @ObservationIgnored private var keepsRowPositions = false
    private var holdsRowUpdates: Bool { !caughtUp && !replayFailed }
    private func publishReplay() {
        withMutation(keyPath: \.rows) {}
        structureVersion &+= 1
    }
    private(set) var heldTranscript: [ChatMessage]? { didSet { transcriptChanged() } }
    var messages: [ChatMessage] { heldTranscript ?? rows }
    /// Sends that start a turn, shown after `messages` from the tap until their rows arrive: on a
    /// slow link the row can come seconds after the composer clears.
    private(set) var sendingMessages: [ChatMessage] = []
    /// Sends whose rows a replay brought before it caught up: their local rows go at `caught-up`,
    /// when the replay is on screen.
    @ObservationIgnored private var replayedSendIds: Set<String> = []
    /// New-chat first messages still being sent outside the draft (AppModel.startFirstSend).
    @ObservationIgnored private var firstSendIds: Set<String> = []

    /// `messages` for readers that do not show streamed text (open questions, plans, todos, the
    /// inspected call): it changes with every event except text and reasoning deltas, so their
    /// views do not re-render on each delta.
    var structuralMessages: [ChatMessage] {
        _ = structureVersion
        // Read untracked, and never kept: a kept copy shared the rows' buffer, so the next change
        // to `rows` copied every row, once per replayed event.
        return heldTranscript ?? rowStorage
    }
    private(set) var structureVersion = 0
    @ObservationIgnored private var applyingTextDelta = false

    private func transcriptChanged() {
        if !applyingTextDelta, !holdsRowUpdates { structureVersion &+= 1 }
    }
    /// A transcript is on screen: the first replay caught up, or a reconnect keeps the last one.
    var hasLoaded: Bool { caughtUp || heldTranscript != nil }
    private(set) var caughtUp = false { didSet { if caughtUp, !oldValue, !replayFailed { publishReplay() } } }
    /// The server ended the replay with `historyReplayStatus: "failed"`: the rows are incomplete.
    private(set) var replayFailed = false { didSet { if replayFailed, !oldValue, !caughtUp { publishReplay() } } }
    private(set) var streamingMessageId: String?
    private(set) var lastError: String? { didSet { lastErrorFromStream = false } }
    /// `lastError` is a replayed or live `stream-error`, which a full replay re-sends while it is
    /// still the outcome; a local error (a refused send, the first message) is not replayed.
    private var lastErrorFromStream = false
    private(set) var contextTokens: Int?
    private var streamUsage: (messageId: String, usage: ModelUsage)?
    /// The running turn's cumulative usage (the web's liveCostUsage); nil once the turn ends.
    var liveUsage: ModelUsage? { streamUsage.flatMap { $0.messageId == streamingMessageId ? $0.usage : nil } }
    private(set) var hasQueued = false
    private(set) var queued: QueuedMessage?
    /// The last queued action's failure, shown on the card it belongs to.
    private(set) var queuedActionError: (queuedId: String, message: String)?
    /// Send now went out for this queued message: blocked until the queue changes.
    private(set) var sendingQueuedNowId: String?
    /// Rows exist before the oldest loaded one (an earlier compaction epoch).
    private(set) var hasOlder = false
    private(set) var loadingOlder = false
    private(set) var autoCompacting = false
    var connectionError: String?

    private var client: APIClient
    private var task: Task<Void, Never>?
    @ObservationIgnored private let clock: StreamClock
    @ObservationIgnored private let stream: WatchedStream
    /// The composer's draft and its sends (the web client's DraftStore, for this workspace).
    let draft: ComposerDraft
    /// Unary calls of the composer actions (a test answers them).
    private let call: ComposerDraft.Call

    init(workspaceId: String, client: APIClient, call injected: ComposerDraft.Call? = nil, clock: StreamClock = .live) {
        self.workspaceId = workspaceId
        self.client = client
        voice = VoiceAssistant(client: client)
        self.clock = clock
        stream = WatchedStream(clock: clock)
        call = injected ?? { try await client.call($0, $1) }
        draft = injected.map { ComposerDraft(workspaceId: workspaceId, call: $0) } ?? ComposerDraft(workspaceId: workspaceId, client: client)
        draft.onNotAccepted = { [weak self] reason, sendId in self?.reportNotSent(reason, sendId: sendId) }
        draft.onUnconfirmed = { [weak self] sendIds in
            // Nothing is in flight for it: the status line must not stay on "Starting…".
            if let self, let id = startingSendId, sendIds.contains(id) { endStartingTurn() }
        }
        draft.onReturned = { [weak self] sendIds in
            guard let self else { return }
            if let id = startingSendId, sendIds.contains(id) { endStartingTurn() }
            dropSending(Array(sendIds))
        }
    }

    /// A turn is running: streaming, or still being prepared (runtime startup on SSH or Coder can
    /// take a while before `stream-start`), so the composer offers Stop, not a second Send.
    /// `awaitingStart` covers the gap from Send to the server's first lifecycle event, so the
    /// status line and Stop are there from the first moment (docs/02 §4.1).
    var isStreaming: Bool { streamingMessageId != nil || preparing || awaitingStart }
    private(set) var preparing = false
    private(set) var awaitingStart = false
    /// The send that set `awaitingStart` has not reached the server: a replay's snapshot predates
    /// it, so only that send's own fate (its row, its refusal, a live event) ends the wait.
    private var startingTurn = false
    private var startingSendId: String?
    /// Stop was sent and the stream has not ended yet ("Stopping…").
    private(set) var interrupting = false
    /// `runtime-status` detail while the runtime starts ("Starting Coder workspace…").
    private(set) var runtimeDetail: String?
    /// The last `stream-lifecycle` phase and abort reason (`user`, `startup`, `system`).
    private(set) var lifecyclePhase: String?
    private(set) var lastAbortReason: String?
    private(set) var autoRetry: AutoRetryStatus?
    /// When the running turn started, for the status line's elapsed time.
    private(set) var turnStartedAt: Date?
    /// The effective thinking level the server reported in the last `stream-start`, with its model.
    private(set) var streamThinking: (model: String?, agentId: String?, level: ThinkingLevel)?
    /// A refused send's reason, shown as the Not sent dock (the text is back in the field).
    private(set) var notSent: (id: Int, reason: String)?
    private var notSentSeq = 0

    /// The subscription is down: 0 while connected, else the attempt about to run.
    private(set) var reconnectAttempt = 0
    private(set) var nextAttemptAt: Date?
    private var sleeper: Task<Void, Never>?
    /// Question answers known when the held transcript was taken (the replay rebuilds its own).
    private var heldAnsweredQuestionIds: Set<String> = []
    /// Replayed `stream-error`s whose rows have not arrived yet.
    private var replayedFailures: [String: StreamFailure] = [:]

    var todos: [TodoItem] {
        for m in structuralMessages.reversed() {
            for t in m.tools.reversed() where t.name == "todo_write" {
                return (t.input["todos"]?.array ?? []).compactMap {
                    guard let c = $0["content"]?.string else { return nil }
                    let reason = $0["waitingOn"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines)
                    return TodoItem(content: c, status: $0["status"]?.string ?? "pending",
                                    waitingOn: reason?.isEmpty == false ? reason : nil)
                }
            }
        }
        return []
    }

    /// The activity line's TODO list: `todos`, until a user turn starts after it finished.
    var lineTodos: [TodoItem] {
        let todos = todos
        guard !todos.isEmpty else { return [] }
        var userSpokeSince = false
        for m in structuralMessages.reversed() {
            if m.tools.contains(where: { $0.name == "todo_write" }) { break }
            if m.role == .user { userSpokeSince = true }
        }
        return TodoLine.shown(todos, userSpokeSince: userSpokeSince)
    }

    private(set) var sandboxApprovals: [SandboxApproval] = []
    /// The approval to show, once the replay is caught up (a replayed request may be answered later in it).
    var openApproval: SandboxApproval? { caughtUp ? sandboxApprovals.first : nil }
    private(set) var heldInputs: [HeldInput] = []
    /// Held inputs a composer took: off the dock until the server drops them, back on it if that
    /// fails (WorkspaceStore.acceptRestoredHeldInputs).
    private var takenHeldIds: Set<String> = []
    var visibleHeldInputs: [HeldInput] { takenHeldIds.isEmpty ? heldInputs : heldInputs.filter { !takenHeldIds.contains($0.id) } }
    private(set) var restoredInput: RestoredInput?
    private var restoreSeq = 0

    /// Tool call IDs answered by a later user message (`muxMetadata.askUserQuestionAnswer`).
    private(set) var answeredQuestionIds: Set<String> = []
    /// Answers this store sent that no row shows yet: a replay without that row keeps them answered.
    private var sentAnswers: Set<String> = []
    /// Approvals and blocking questions (by tool call id) whose answer is on its way: one answer
    /// each, whichever card (panel, dock, a remount) asks.
    private(set) var answersInFlight: Set<String> = []
    /// Approvals the server took: a replay of their request does not reopen them.
    private var answeredApprovals: Set<String> = []
    /// The question cards' choices by tool call id, kept while a card moves between panel and dock.
    var questionForms: [String: QuestionForm] = [:]

    /// The docked question card's collapse (web `useChainExpansion`): the row ids that were open
    /// when the user collapsed the card; nil while the card is expanded.
    var questionCollapsedOver: Set<String>?

    /// The open question rows' ids, for the card's collapse decision.
    var openQuestionIds: Set<String> { Set(openQuestions.map(\.toolCallId)) }

    var openQuestions: [PendingQuestion] {
        guard hasLoaded else { return [] }
        var laterUserRow = false
        var found: [PendingQuestion] = []
        for m in structuralMessages.reversed() {
            if m.role == .user { laterUserRow = true; continue }
            for t in m.tools.reversed() where t.name == "ask_user_question" {
                guard let q = PendingQuestion(tool: t), !(heldTranscript != nil ? heldAnsweredQuestionIds : answeredQuestionIds).contains(q.toolCallId) else { continue }
                if laterUserRow && !q.answerByMessage { continue }
                found.append(q)
            }
        }
        return found
    }

    /// Collapses the card over the rows open now, or re-expands it (the header's toggle).
    func toggleQuestionCollapse() {
        let open = openQuestionIds
        questionCollapsedOver = QuestionCardExpansion.isExpanded(collapsedOver: questionCollapsedOver, openRowIds: open) ? open : nil
    }

    /// The newest open question. A later user row ends a blocking question's turn, but a
    /// message-delivered question stays open until a message carries its answer, so answering
    /// one moves on to the next open one.
    /// Nil until the replay is caught up: a later row may still show the question answered.
    var pendingQuestion: PendingQuestion? {
        openQuestions.first
    }

    /// The last proposed plan, when it is the newest output and no message answered it yet (so
    /// the card shows Implement).
    var latestPlanToolId: String? {
        guard let last = structuralMessages.last(where: { $0.role != .system }), last.role == .assistant else { return nil }
        // A failed call saved no plan, so there is nothing to implement.
        guard let plan = last.tools.last(where: { $0.name == "propose_plan" }), plan.state == .done else { return nil }
        return plan.id
    }

    var lastModel: String? { structuralMessages.last(where: { $0.role == .assistant && $0.model != nil })?.model }

    func start() {
        guard task == nil else { return }
        task = Task { [weak self] in await self?.run() }
        draft.start()
        Task { [draft] in await draft.load() }
    }

    /// Chat screens showing this store. A size class change (the Duo unfolding or folding) builds the
    /// new screen and runs its onAppear before the old screen's onDisappear, so stopping on the first
    /// disappear left the shown chat with no stream and the composer on "Loading…".
    @ObservationIgnored private(set) var viewers = 0

    func viewerAppeared() {
        viewers += 1
        start()
    }

    func viewerDisappeared() {
        viewers = max(0, viewers - 1)
        if viewers == 0 { stop() }
    }

    func stop() {
        voice.mute()
        task?.cancel()
        task = nil
        flushDeltas()
        draft.stop()
    }

    /// Stop for good (evicted, server switched): a store opened later knows nothing of the
    /// auto-retry this one turned on for a resumed attempt, so turn it back off now.
    func close() {
        stop()
        closed = true
        spawnRollback()
    }

    private func run() async {
        let watchdog = clock.watchdog { [weak self] in self?.checkStream() }
        defer { watchdog.cancel() }
        while !Task.isCancelled {
            var fresh = true
            do {
                for try await ev in stream.attach(client.subscribe("workspace/onChat", ["workspaceId": .string(workspaceId), "mode": ["type": "full"]])) {
                    // Reset on the first event, not before subscribing: while the server is away
                    // the last transcript, docks and turn state stay on screen.
                    if fresh {
                        fresh = false
                        beginReplay()
                    }
                    // Observation notifies on every write, equal or not, and this runs per event.
                    if connectionError != nil { connectionError = nil }
                    if reconnectAttempt != 0 { reconnectAttempt = 0 }
                    if nextAttemptAt != nil { nextAttemptAt = nil }
                    receive(ev)
                    if replayFailed { break }
                }
                if replayFailed { connectionError = "The server could not load this chat's history." }
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                connectionError = error.localizedDescription
            }
            if Task.isCancelled { return }
            interruptSpeech()
            stream.detach()
            reconnectAttempt += 1
            let delay = ReconnectBackoff.delay(attempt: reconnectAttempt)
            nextAttemptAt = Date().addingTimeInterval(TimeInterval(delay))
            let s = Task { [clock] in await clock.sleep(.seconds(delay)) }
            sleeper = s
            await s.value
            // The sleeper does not inherit cancellation: a stopped run must not clear the countdown of the run after it.
            if Task.isCancelled { return }
            nextAttemptAt = nil
        }
    }

    /// Ends a subscription that has been silent for longer than the server's heartbeats allow,
    /// so the run reconnects and replays what it missed. Runs every `StreamWatchdog.checkInterval`
    /// and when the app returns to the foreground, where the wait would otherwise still be ahead.
    func checkStream() {
        stream.endIfSilent()
    }

    /// The connection dock's Try Now: ends the wait before the next attempt.
    func retryConnectionNow() {
        sleeper?.cancel()
        if task == nil { start() }
    }

    /// A new replay starts: the transcript on screen stays until it reaches `caught-up`.
    func beginReplay() {
        interruptSpeech()
        if caughtUp {
            heldTranscript = rows
            heldAnsweredQuestionIds = answeredQuestionIds
        }
        resetForReplay()
    }

    private func resetForReplay() {
        // The replay sends them again.
        pendingDeltas = []
        deltaFlush?.cancel()
        deltaFlush = nil
        // Another client may have retried or truncated the failed turn while this one was away.
        if lastErrorFromStream { lastError = nil }
        rows = []
        evidence.removeAll()
        replayedFailures = [:]
        answeredQuestionIds = sentAnswers
        sandboxApprovals = []
        heldInputs = []
        queued = nil
        hasQueued = false
        caughtUp = false
        replayFailed = false
        hasOlder = false
        autoCompacting = false
        preparing = false
        awaitingStart = startingTurn
        interrupting = false
        runtimeDetail = nil
        lifecyclePhase = nil
        lastAbortReason = nil
        autoRetry = nil
        streamingMessageId = nil
    }

    /// Keeps `turnStartedAt` in step with whether a turn runs.
    private func updateTurnClock(start: Date? = nil) {
        if isStreaming {
            if turnStartedAt == nil { turnStartedAt = start ?? Date() }
        } else {
            if turnStartedAt != nil { turnStartedAt = nil }
            if interrupting { interrupting = false }
        }
    }

    // MARK: - Event application

    /// Live text and reasoning deltas that are not in `rows` yet.
    @ObservationIgnored private var pendingDeltas: [JSONValue] = []
    @ObservationIgnored private var deltaFlush: Task<Void, Never>?
    /// Every applied delta re-renders the transcript and re-measures the growing row; a few
    /// chats streaming at once kept the main thread busy. Like the web's WorkspaceStore
    /// (scheduleIdleStateBump), deltas reach the UI at most this often.
    static let deltaInterval: Duration = .milliseconds(50)

    /// A live event: text and reasoning deltas are applied together, at most every
    /// `deltaInterval`; any other event applies the held deltas first, so the order holds.
    func receive(_ ev: JSONValue) {
        let type = ev["type"]?.string
        if type == "stream-delta" || type == "reasoning-delta" {
            pendingDeltas.append(ev)
            if deltaFlush == nil {
                deltaFlush = Task { [weak self] in
                    try? await Task.sleep(for: Self.deltaInterval)
                    guard !Task.isCancelled else { return }
                    self?.flushDeltas()
                }
            }
            return
        }
        flushDeltas()
        apply(ev)
    }

    /// Applies the held deltas now.
    func flushDeltas() {
        deltaFlush?.cancel()
        deltaFlush = nil
        guard !pendingDeltas.isEmpty else { return }
        let held = pendingDeltas
        pendingDeltas = []
        for ev in held { apply(ev) }
    }

    func apply(_ ev: JSONValue) {
        applyEvent(ev)
        if caughtUp, ["caught-up", "stream-end", "stream-abort", "stream-error", "error"].contains(ev["type"]?.string) { settleSending() }
        updateTurnClock(start: ev["type"]?.string == "stream-start" ? date(ev["startTime"]) : nil)
    }

    private func applyEvent(_ ev: JSONValue) {
        let type = ev["type"]?.string
        if type == nil || type == "message", ev["role"] != nil {
            upsertPersisted(ev)
            return
        }
        switch type {
        case "message-batch":
            for m in ev["messages"]?.array ?? [] { applyEvent(m) }
        case "caught-up":
            if ev["historyReplayStatus"]?.string == "failed" {
                replayFailed = true
                return
            }
            caughtUp = true
            catchUps += 1
            // The send kept waiting through the replay arrived and its turn already ended.
            if !startingTurn, streamingMessageId == nil, let p = lifecyclePhase, p != "preparing" { awaitingStart = false }
            heldTranscript = nil
            heldAnsweredQuestionIds = []
            settleUnconfirmedAfterReplay()
            // A cut-short turn that is not running any more: its open calls will not finish.
            for i in rows.indices where rows[i].isPartial && rows[i].id != streamingMessageId {
                rows[i].parts = Self.interruptingRunningTools(rows[i].parts)
            }
            // A reconnect: pending sends may have settled while the stream was down.
            draft.triggerResolution(afterStop: true)
            // Servers send hasOlderHistory only to windowed clients; otherwise the replay holds
            // the active epoch, and rows before a compaction boundary are older pages.
            if let older = ev["hasOlderHistory"]?.bool {
                hasOlder = older
            } else if let first = rows.first {
                hasOlder = (first.historySequence ?? 0) > 0
            }
            recaptureEdit()
        case "stream-lifecycle":
            let phase = ev["phase"]?.string
            lifecyclePhase = phase
            if phase == "interrupted" || phase == "failed" { interruptSpeech() }
            // The server reports `streaming` just before `stream-start`: until it arrives the turn
            // is still starting, or the chat looks idle for a frame (#8346).
            preparing = phase == "preparing" || (phase == "streaming" && streamingMessageId == nil)
            if phase == "preparing" || phase == "streaming" || caughtUp { startingSendArrived() }
            if phase != nil, phase != "preparing", !startingTurn { awaitingStart = false }
            if phase == "interrupted" || phase == "failed" || phase == "idle" { runtimeDetail = nil }
            if let r = ev["abortReason"]?.string { lastAbortReason = r } else if phase == "preparing" || phase == "streaming" { lastAbortReason = nil }
        case "runtime-status":
            runtimeDetail = ev["phase"]?.string == "ready" ? nil : ev["detail"]?.string
        case "auto-retry-scheduled", "auto-retry-starting":
            autoRetry = AutoRetryStatus(event: ev)
        case "auto-compaction-triggered":
            autoCompacting = true
        case "auto-compaction-completed":
            autoCompacting = false
        case "stream-start":
            guard let id = ev["messageId"]?.string else { return }
            var m = ChatMessage(id: id, role: .assistant, parts: [], model: ev["model"]?.string, agentId: ev["agentId"]?.string,
                                timestamp: date(ev["startTime"]), historySequence: ev["historySequence"]?.int)
            m.isStreaming = true
            if m.agentId == "compact" || ev["mode"]?.string == "compact" {
                m.compaction = .summary(source: autoCompacting ? "auto" : "user")
            }
            upsert(m)
            evidence.streamStarted(id: id, historySequence: ev["historySequence"])
            streamingMessageId = id
            let meta = ev["metadata"] ?? ev
            let kind = meta["muxMetadata"]?["type"]?.string
            let maintenance = ["context-budget-warning", "context-window-lead-in", "compaction-request", "workflow-result"].contains(kind)
            let hidden = SpecialMessage.isHidden(role: "assistant", meta: meta)
            spokenStream = m.compaction == nil && !maintenance && !hidden ? id : nil
            startingSendArrived()
            awaitingStart = false
            preparing = false
            runtimeDetail = nil
            autoRetry = nil
            lastAbortReason = nil
            if let level = ev["thinkingLevel"]?.string.flatMap(ThinkingLevel.init(rawValue:)) {
                streamThinking = (m.model, m.agentId, level)
            }
            if lastErrorFromStream { lastError = nil }
        case "stream-delta":
            if caughtUp, voice.listening, let spokenStream, spokenStream == ev["messageId"]?.string,
               ev["replay"]?.bool != true, (ev["workspaceId"]?.string ?? workspaceId) == workspaceId,
               let delta = ev["delta"]?.string {
                voice.append(delta)
            }
            applyingTextDelta = true
            defer { applyingTextDelta = false }
            mutate(ev["messageId"]?.string) { m in
                let delta = ev["delta"]?.string ?? ""
                if case .text(let pid, let t)? = m.parts.last {
                    m.parts[m.parts.count - 1] = .text(id: pid, t + delta)
                } else {
                    let id = "\(m.id)-t\(m.parts.count)"
                    m.parts.append(.text(id: id, delta))
                    m.textStartedAt[id] = date(ev["timestamp"]) ?? Date()
                    m.partStampedAt[id] = ev["timestamp"]?.double
                }
                if m.reasoningStartedAt != nil, m.reasoningEndedAt == nil { m.reasoningEndedAt = Date() }
            }
        case "reasoning-delta":
            applyingTextDelta = true
            defer { applyingTextDelta = false }
            mutate(ev["messageId"]?.string) { m in
                let delta = ev["delta"]?.string ?? ""
                if m.reasoningStartedAt == nil { m.reasoningStartedAt = date(ev["timestamp"]) ?? Date() }
                if case .reasoning(let pid, let t)? = m.parts.last {
                    m.parts[m.parts.count - 1] = .reasoning(id: pid, t + delta)
                } else {
                    let id = "\(m.id)-r\(m.parts.count)"
                    m.parts.append(.reasoning(id: id, delta))
                    m.partStampedAt[id] = ev["timestamp"]?.double
                }
            }
        case "reasoning-end":
            mutate(ev["messageId"]?.string) { m in m.reasoningEndedAt = m.reasoningEndedAt ?? Date() }
        case "stream-rewind":
            if voice.listening { voice.interrupt() }
            // A refused response's output, discarded before the turn retried on a fallback model:
            // the parts first stamped from `fromTimestamp` up to this event's `timestamp`.
            guard let from = ev["fromTimestamp"]?.double, let until = ev["timestamp"]?.double else { return }
            mutate(ev["messageId"]?.string) { m in
                let taken = Set(m.partStampedAt.filter { $0.value >= from && $0.value < until }.keys)
                m.parts.removeAll { taken.contains($0.id) }
                for id in taken { m.partStampedAt[id] = nil }
            }
        case "tool-call-start":
            if let spokenStream, spokenStream == ev["messageId"]?.string { voice.flush() }
            mutate(ev["messageId"]?.string) { m in
                guard let tid = ev["toolCallId"]?.string else { return }
                // `timestamp` is when the model emitted the call; parallel calls run one at a time,
                // so the timer starts at execution (here on replay, else tool-call-execution-start).
                let t = ToolCall(id: tid, name: ev["toolName"]?.string ?? "tool", input: ev["args"] ?? .null, output: nil,
                                 state: .running, startedAt: date(ev["executionStartedAt"]), endedAt: nil)
                if let i = m.parts.firstIndex(where: { $0.id == tid }) { m.parts[i] = .tool(t) } else {
                    m.parts.append(.tool(t))
                    m.partStampedAt[tid] = ev["timestamp"]?.double
                }
            }
        case "tool-call-execution-start":
            mutate(ev["messageId"]?.string) { m in
                guard let tid = ev["toolCallId"]?.string, let i = m.parts.firstIndex(where: { $0.id == tid }),
                      case .tool(var t) = m.parts[i] else { return }
                t.startedAt = date(ev["timestamp"]) ?? Date()
                m.parts[i] = .tool(t)
            }
        case "tool-call-end":
            if let tid = ev["toolCallId"]?.string { sandboxApprovals.removeAll { $0.toolCallId == tid } }
            mutate(ev["messageId"]?.string) { m in
                guard let tid = ev["toolCallId"]?.string, let i = m.parts.firstIndex(where: { $0.id == tid }),
                      case .tool(var t) = m.parts[i] else { return }
                t.output = ev["result"]
                t.attachmentCards = ToolAttachments.cards(ev["result"])
                t.endedAt = date(ev["timestamp"]) ?? Date()
                t.state = Self.failed(t.output) ? .failed : .done
                m.parts[i] = .tool(t)
            }
        case "bash-output":
            guard let tid = ev["toolCallId"]?.string, let text = ev["text"]?.string else { return }
            for mi in rows.indices.reversed() {
                if let pi = rows[mi].parts.firstIndex(where: { $0.id == tid }), case .tool(var t) = rows[mi].parts[pi] {
                    t.liveOutput += text
                    rows[mi].parts[pi] = .tool(t)
                    return
                }
            }
        case "stream-end":
            if let spokenStream, spokenStream == ev["messageId"]?.string {
                if ev["metadata"]?["partial"]?.bool == true || ev["metadata"]?["error"]?.string != nil {
                    voice.interrupt()
                } else {
                    voice.flush()
                }
                self.spokenStream = nil
            }
            mutate(ev["messageId"]?.string) { m in
                if let parts = ev["parts"]?.array {
                    // Keep the end times measured live; the persisted parts have none.
                    var live: [String: ToolCall] = [:]
                    for case .tool(let t) in m.parts { live[t.id] = t }
                    let parsed = Self.parseTimedParts(parts, messageId: m.id)
                    m.textStartedAt = parsed.textStartedAt
                    m.partStampedAt = [:]
                    m.parts = parsed.parts.map { p in
                        guard case .tool(var t) = p, let l = live[t.id], l.endedAt != nil else { return p }
                        t.startedAt = l.startedAt ?? t.startedAt
                        t.endedAt = l.endedAt
                        return .tool(t)
                    }
                }
                m.isStreaming = false
                m.model = ev["metadata"]?["model"]?.string ?? m.model
                if let ctx = ev["metadata"]?["contextUsage"]?["inputTokens"]?.int { contextTokens = ctx }
                if m.reasoningStartedAt != nil, m.reasoningEndedAt == nil { m.reasoningEndedAt = Date() }
            }
            evidence.streamEnded(ev, aborted: false)
            if streamingMessageId == ev["messageId"]?.string { streamingMessageId = nil }
            autoRetry = nil
            draft.onSendEvent()
            spawnRollback()
        case "restore-to-input":
            draft.onSendEvent()
            // Per send: one this composer's draft still retains comes back through the draft
            // (not accepted) instead, so inserting it here would show it twice.
            var restored = ev["text"]?.string ?? ""
            var parts = (ev["fileParts"]?.array ?? []).compactMap(FilePart.init(json:))
            var textOnly = (ev["reviews"]?.array ?? []).isEmpty
            if let inputs = ev["inputs"]?.array {
                let rest = inputs.filter { !($0["sendIds"]?.array ?? []).compactMap(\.string).contains(where: draft.retains) }
                restored = rest.compactMap { $0["text"]?.string }.filter { !$0.isEmpty }.joined(separator: "\n\n")
                parts = rest.flatMap { ($0["fileParts"]?.array ?? []).compactMap(FilePart.init(json:)) }
                textOnly = rest.allSatisfy { ($0["reviews"]?.array ?? []).isEmpty }
            }
            restoreSeq += 1
            restoredInput = RestoredInput(seq: restoreSeq, text: restored, fileParts: parts,
                                          heldInputIds: (ev["heldInputIds"]?.array ?? []).compactMap(\.string),
                                          textOnly: textOnly)
        case "held-inputs-changed":
            heldInputs = (ev["heldInputs"]?.array ?? []).compactMap { h in
                guard let id = h["id"]?.string else { return nil }
                return HeldInput(id: id, text: h["displayText"]?.string ?? "")
            }
            // A released held input is no longer pending: its send resolves.
            draft.onSendEvent()
        case "bash-sandbox-approval":
            guard let tid = ev["toolCallId"]?.string else { return }
            sandboxApprovals.removeAll { $0.toolCallId == tid }
            if ev["pending"]?.bool == true, !answeredApprovals.contains(tid) {
                sandboxApprovals.append(SandboxApproval(toolCallId: tid, script: ev["script"]?.string ?? "", reason: ev["reason"]?.string ?? ""))
            }
        case "stream-abort":
            interruptSpeech()
            sandboxApprovals = []
            spawnRollback()
            lastAbortReason = ev["abortReason"]?.string ?? lastAbortReason
            mutate(ev["messageId"]?.string) { m in
                m.isStreaming = false
                m.isPartial = true
                m.parts = Self.interruptingRunningTools(m.parts)
            }
            evidence.streamEnded(ev, aborted: true)
            if streamingMessageId == ev["messageId"]?.string { streamingMessageId = nil }
        case "auto-retry-abandoned":
            autoRetry = AutoRetryStatus(event: ev)
            // The retries ended without another stream-end or stream-abort.
            spawnRollback()
        case "stream-error", "error":
            interruptSpeech()
            let failure = StreamFailure(message: ev["error"]?.string ?? "Stream failed", type: ev["errorType"]?.string ?? "unknown")
            if let id = ev["messageId"]?.string {
                if !caughtUp, position(of: id) == nil {
                    // A replay sends the turn's error before the history: its row comes later.
                    replayedFailures[id] = failure
                } else {
                    mutate(id) { m in
                        m.isStreaming = false
                        m.failure = failure
                        m.parts = Self.interruptingRunningTools(m.parts)
                    }
                }
            } else {
                lastError = failure.message
                lastErrorFromStream = true
            }
            streamingMessageId = nil
            if caughtUp { startingSendArrived() }
            if !startingTurn { awaitingStart = false }
            preparing = false
        case "usage-delta":
            if let n = ev["usage"]?["inputTokens"]?.int { contextTokens = n }
            if let id = ev["messageId"]?.string, let u = ev["cumulativeUsage"], let model = position(of: id).flatMap({ rows[$0].model }) {
                streamUsage = (id, ModelUsage(model: model, streamUsage: u, providerMetadata: ev["cumulativeProviderMetadata"]))
            }
        case "delete":
            let seqs = Set((ev["historySequences"]?.array ?? []).compactMap(\.int))
            let deleted = rows.filter { $0.historySequence.map(seqs.contains) ?? false }
            rows.removeAll { $0.historySequence.map(seqs.contains) ?? false }
            evidence.remove(sequences: seqs)
            // An edited or truncated answer reopens its question.
            answeredQuestionIds.subtract(deleted.flatMap(\.answersQuestionIds))
            sentAnswers.subtract(deleted.flatMap(\.answersQuestionIds))
        case "queued-message-changed":
            queued = QueuedMessage(event: ev)
            hasQueued = ev["hasQueuedMessages"]?.bool ?? (queued != nil)
            if sendingQueuedNowId != queued?.id { sendingQueuedNowId = nil }
            if queuedActionError?.queuedId != queued?.id { queuedActionError = nil }
            let queuedIds = (ev["sendIds"]?.array ?? []).compactMap(\.string)
            if let id = startingSendId, queuedIds.contains(id) { startingSendArrived() }
            dropSending(queuedIds)
            draft.onQueuedSends(queuedIds)
        default:
            break
        }
    }

    private func upsertPersisted(_ ev: JSONValue) {
        // The row that accepts a send carries its id: resolve that send's draft entry.
        if ev["role"]?.string == "user", let ids = ev["metadata"]?["sendIds"]?.array {
            let rowIds = ids.compactMap(\.string)
            if let id = startingSendId, rowIds.contains(id) { startingSendArrived() }
            if caughtUp { draft.onSendEvent(rowSendIds: rowIds) }
            // In the step that adds the row, so the transcript swaps one for the other.
            if !holdsRowUpdates {
                dropSending(rowIds)
            } else if !sendingMessages.isEmpty {
                replayedSendIds.formUnion(rowIds)
            }
        }
        evidence.record(ev)
        guard let m = persistedMessage(ev) else { return }
        let i = position(of: m.id)
        if caughtUp, m.role == .user, i == nil { interruptSpeech() }
        if m.parts.isEmpty, m.role == .assistant, i != nil { return }
        var merged = m
        if let i {
            let existing = rows[i]
            merged.isStreaming = existing.isStreaming && streamingMessageId == m.id
            merged.reasoningStartedAt = existing.reasoningStartedAt
            merged.reasoningEndedAt = existing.reasoningEndedAt
        }
        upsert(merged)
    }

    /// One persisted history row as a chat message; nil for rows the UI hides.
    private func persistedMessage(_ ev: JSONValue) -> ChatMessage? {
        guard let id = ev["id"]?.string, let roleS = ev["role"]?.string else { return nil }
        let meta = ev["metadata"]
        let muxType = meta?["muxMetadata"]?["type"]?.string
        let isCompactionRequest = roleS == "user" && muxType == "compaction-request"
        if SpecialMessage.isHidden(role: roleS, meta: meta) { return nil }
        let answered = (meta?["muxMetadata"]?["askUserQuestionAnswer"]).map { a in (a.array ?? [a]).compactMap { $0["toolCallId"]?.string } } ?? []
        answeredQuestionIds.formUnion(answered)
        sentAnswers.subtract(answered)
        let role = ChatRole(rawValue: roleS) ?? .system
        guard role != .system else { return nil }
        let parsed = Self.parseTimedParts(ev["parts"]?.array ?? [], messageId: id)
        var m = ChatMessage(id: id, role: role, parts: parsed.parts,
                            model: meta?["model"]?.string, agentId: meta?["agentId"]?.string,
                            timestamp: date(meta?["timestamp"]), historySequence: meta?["historySequence"]?.int)
        m.textStartedAt = parsed.textStartedAt
        m.files = (ev["parts"]?.array ?? []).compactMap(AttachedFile.init(part:))
        if role == .assistant {
            m.isPartial = meta?["partial"]?.bool == true
            if let e = meta?["error"]?.string, !e.isEmpty { m.failure = StreamFailure(message: e, type: meta?["errorType"]?.string ?? "unknown") }
            if m.failure == nil, let f = replayedFailures.removeValue(forKey: id) { m.failure = f }
            if m.isPartial || m.failure != nil, caughtUp, id != streamingMessageId { m.parts = Self.interruptingRunningTools(m.parts) }
        }
        m.answersQuestionIds = answered
        if role == .user { m.reviews = meta?["muxMetadata"]?["reviews"]?.array ?? [] }
        m.muxMetadata = meta?["muxMetadata"]
        if !isCompactionRequest { m.special = SpecialMessage.classify(role: roleS, text: m.text, meta: meta) }
        if role == .assistant, let ctx = meta?["contextUsage"]?["inputTokens"]?.int { contextTokens = ctx }
        if isCompactionRequest {
            let raw = meta?["muxMetadata"]?["commandPrefix"]?.string ?? meta?["muxMetadata"]?["rawCommand"]?.string
            m.compaction = .request(command: raw.map(ChatFormat.firstLine) ?? "/compact", parsed: meta?["muxMetadata"]?["parsed"])
        } else if role == .assistant, let c = meta?["compacted"], c.bool != false, !c.isNull {
            m.compaction = .summary(source: c.string ?? "user")
        } else if role == .assistant, muxType == "compaction-summary" {
            m.compaction = .summary(source: "user")
        }
        // chatEditing.ts canEditDisplayedUserMessage: a machine-authored row, plan-review
        // feedback (re-sent through its own route) and command output are not the user's text.
        if role == .user, m.special == nil, m.compaction == nil, m.historySequence != nil, muxType != "plan-review",
           !(m.text.hasPrefix("<local-command-stdout>") && m.text.hasSuffix("</local-command-stdout>")) {
            let raw = muxType == "normal" || muxType == "agent-skill" ? meta?["muxMetadata"]?["rawCommand"]?.string : nil
            m.editText = raw ?? ReviewNote.typedText(m.text, reviews: m.reviews)
        }
        return m
    }

    /// Prepends the page of history before the oldest loaded row (`workspace.history.loadMore`).
    func loadOlder() async {
        guard hasOlder, !loadingOlder, let first = rows.first, let seq = first.historySequence else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            let res = try await call("workspace/history/loadMore", [
                "workspaceId": .string(workspaceId),
                "cursor": ["beforeHistorySequence": .number(Double(seq)), "beforeMessageId": .string(first.id)],
            ])
            // A replay that began meanwhile rebuilt the rows: this page no longer joins the oldest one.
            guard rows.first?.id == first.id else { return }
            let known = Set(rows.map(\.id))
            let page = res["messages"]?.array ?? []
            for row in page where !known.contains(row["id"]?.string ?? "") { evidence.record(row) }
            let older = page.compactMap(persistedMessage).filter { !known.contains($0.id) }
            rows.insert(contentsOf: older, at: 0)
            hasOlder = res["hasOlder"]?.bool ?? false
            // A retried page can bring an unfenced edit's message back.
            recaptureEdit()
        } catch {
            lastError = error.localizedDescription
        }
    }

    private func position(of id: String) -> Int? {
        if rowPositions == nil {
            rowPositions = Dictionary(rowStorage.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first })
        }
        return rowPositions?[id]
    }

    /// Changes `rows` without dropping `rowPositions`: the change keeps or updates them itself.
    private func keepingRowPositions(_ change: () -> Void) {
        keepsRowPositions = true
        defer { keepsRowPositions = false }
        change()
    }

    private func upsert(_ m: ChatMessage) {
        if let i = position(of: m.id) {
            keepingRowPositions { rows[i] = m }
        } else {
            keepingRowPositions { rows.append(m) }
            rowPositions?[m.id] = rowStorage.count - 1
        }
    }

    private func mutate(_ id: String?, _ f: (inout ChatMessage) -> Void) {
        guard let id else { return }
        if position(of: id) == nil {
            var m = ChatMessage(id: id, role: .assistant, parts: [])
            m.isStreaming = true
            upsert(m)
        }
        guard let i = position(of: id) else { return }
        keepingRowPositions { f(&rows[i]) }
        if rowStorage[i].id != id { rowPositions = nil }
    }

    private func date(_ v: JSONValue?) -> Date? { Self.date(v) }
    private static func date(_ v: JSONValue?) -> Date? { v?.double.map { Date(timeIntervalSince1970: $0 / 1000) } }

    /// A call still marked running in a turn that ended will not finish: Interrupted, not Failed.
    static func interruptingRunningTools(_ parts: [ChatPart]) -> [ChatPart] {
        parts.map { p in
            if case .tool(var t) = p, t.state == .running, t.name != "ask_user_question" { t.state = .interrupted; t.endedAt = t.endedAt ?? Date(); return .tool(t) }
            return p
        }
    }

    static func failed(_ output: JSONValue?) -> Bool {
        guard let o = output else { return false }
        if o["success"]?.bool == false { return true }
        if let code = o["exitCode"]?.int, code != 0 { return true }
        return isMCPError(o)
    }

    /// mcpErrorResult.ts isMCPErrorResult: a text-only MCP error keeps `isError`, and one with
    /// binary parts starts with the marker text instead.
    static func isMCPError(_ o: JSONValue) -> Bool {
        if o["isError"]?.bool == true { return true }
        return o["type"]?.string == "content" && o["value"]?[0]?["type"]?.string == "text"
            && o["value"]?[0]?["text"]?.string == "[Tool reported an error]"
    }

    static func parseParts(_ parts: [JSONValue], messageId: String) -> [ChatPart] {
        parseTimedParts(parts, messageId: messageId).parts
    }

    static func parseTimedParts(_ parts: [JSONValue], messageId: String) -> (parts: [ChatPart], textStartedAt: [String: Date]) {
        var out: [ChatPart] = []
        var textStartedAt: [String: Date] = [:]
        for (i, p) in parts.enumerated() {
            switch p["type"]?.string {
            case "text":
                let t = p["text"]?.string ?? ""
                if case .text(let pid, let prev)? = out.last { out[out.count - 1] = .text(id: pid, prev + t) }
                else {
                    out.append(.text(id: "\(messageId)-t\(i)", t))
                    textStartedAt["\(messageId)-t\(i)"] = date(p["timestamp"])
                }
            case "reasoning":
                // History stores one reasoning part per streamed delta; adjacent ones are one block,
                // joined with no separator (web: mergeAdjacentParts in displayedMessageBuilder.ts).
                let t = p["text"]?.string ?? ""
                if case .reasoning(let pid, let prev)? = out.last { out[out.count - 1] = .reasoning(id: pid, prev + t) }
                else { out.append(.reasoning(id: "\(messageId)-r\(i)", t)) }
            case "dynamic-tool":
                let state = p["state"]?.string
                let output = p["output"]
                // `output-redacted` is terminal too: its output was dropped and `failed` keeps the outcome.
                let failedCall = state == "output-redacted" ? p["failed"]?.bool == true : failed(output)
                var t = ToolCall(id: p["toolCallId"]?.string ?? "\(messageId)-x\(i)", name: p["toolName"]?.string ?? "tool",
                                 input: p["input"] ?? .null, output: output,
                                 state: state == "output-available" || state == "output-redacted" ? (failedCall ? .failed : .done) : .running,
                                 startedAt: date(p["executionStartedAt"]) ?? date(p["timestamp"]), endedAt: nil)
                t.attachmentCards = ToolAttachments.cards(output)
                // A persisted part has no end time; the next call the model emitted came after this result.
                if let prev = out.lastIndex(where: { if case .tool = $0 { true } else { false } }),
                   case .tool(var pt) = out[prev], pt.state != .running, pt.endedAt == nil,
                   let s = pt.startedAt, let next = date(p["timestamp"]), next >= s {
                    pt.endedAt = next
                    out[prev] = .tool(pt)
                }
                out.append(.tool(t))
            default:
                break
            }
        }
        return (out, textStartedAt)
    }

    // MARK: - Actions

    /// A composer send, as the web composer makes it: recorded in the draft, then sent; the
    /// draft reports whether the backend took it (ComposerDraft).
    /// `attachments` are the composer's (provider ones go as file parts, staged ones as the
    /// message's `<attached-files>` notice); `dispatch` is the web's "Send after turn" choice
    /// while a turn runs (the default, after step, sends no mode).
    /// `message` and `metadata` replace the text and the `normal` metadata for a skill invocation.
    /// `reviews` (ReviewNoteData) go before the text and in the metadata, as the web sends them.
    /// True when the send was taken. `settled` learns, later, whether the backend took it too
    /// (the web's point for checking the sent reviews: a refused send's text comes back, so must
    /// they); a send that starts a turn is answered only when the turn ends, so the composer
    /// does not wait for it.
    @discardableResult
    func send(_ text: String, message: String? = nil, metadata: JSONValue? = nil, attachments: [DraftAttachment] = [],
reviews: [JSONValue] = [], model: String, agentId: String, thinking: ThinkingLevel?,
              dispatch: QueuedMessage.DispatchMode = .toolEnd, oneShot: SlashCommands.OneShot? = nil,
              selection: [String: JSONValue] = [:], aiSelectionIntent: JSONValue? = nil,
              taken: (@MainActor () -> Void)? = nil,
              settled: (@MainActor (Bool) async -> Void)? = nil) async throws -> Bool {
        // prepareMessagePayload.ts: a one-shot pins the model and/or level for this turn only.
        let model = oneShot?.model ?? model
        let thinking = oneShot?.thinking?.resolve(for: model) ?? thinking
        var meta = metadata?.object ?? ["type": "normal"]
        meta["requestedModel"] = .string(model)
        var options: [String: JSONValue] = selection.merging(["model": .string(model), "agentId": .string(agentId)]) { _, new in new }
        if let thinking { options["thinkingLevel"] = .string(thinking.rawValue) }
        if let oneShot {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let prefix = String(trimmed.dropLast(oneShot.message.count)).replacing(/\s+$/, with: "")
            if !prefix.isEmpty {
                meta["rawCommand"] = .string(StagedAttachmentNotice.append(trimmed, attachments))
                meta["commandPrefix"] = .string(prefix)
            }
            options["skipAiSettingsPersistence"] = true
            if oneShot.model != nil { options["autoModelRouting"] = false }
            if oneShot.thinking != nil { options["autoThinkingLevel"] = false }
        } else if let aiSelectionIntent {
            // aiSelectionIntent.ts: deliberate picks ride the send so the backend pins them
            // on agent-task workspaces; a one-shot does not persist settings, so it skips it.
            options["aiSelectionIntent"] = aiSelectionIntent
        }
        // Pending files (a first send's stage failure handed them back) stage here, as the web's
        // workspace composer does: a send never goes out without the file its composer shows,
        // and the notice would misrepresent the workspace contents without it. A staging failure
        // keeps the draft (the chips stay pending, the text is untouched) and reports, so the
        // retry can stage again once connectivity recovers.
        var attachments = attachments
        let pending = attachments.filter { if case .pendingFile = $0.kind { true } else { false } }
        if !pending.isEmpty {
            let (staged, failures) = await FirstSend.stage(call, workspaceId: workspaceId, pending)
            // A file that staged keeps its result even when another one fails: the successful
            // chips swap now, so a retry re-stages only the failures instead of duplicating
            // the staged ones in the workspace.
            for s in staged { draft.replaceAttachment(s) }
            attachments = attachments.map { a in staged.first { $0.id == a.id } ?? a }
            if !failures.isEmpty {
                reportNotSent(FirstSend.stagingError(failures))
                return false
            }
        }
        let authored = StagedAttachmentNotice.append(message ?? oneShot?.message ?? ComposerDraft.messageText(text), attachments)
        if !reviews.isEmpty {
            meta["reviews"] = .array(reviews)
            options["authoredText"] = .string(authored)
        }
        options["muxMetadata"] = .object(meta)
        let parts = attachments.compactMap(\.filePart)
        // An edit without fileParts keeps the original message's files: one that removed them all says so.
        if !parts.isEmpty || editing != nil { options["fileParts"] = .array(parts.map(\.json)) }
        let sent = ReviewNote.message(reviews, text: authored)
        if let editing {
            let ok = await sendEdit(editing, message: sent, options: options, taken: taken)
            if ok, let settled { await settled(true) }
            return ok
        }
        if dispatch == .turnEnd { options["queueDispatchMode"] = .string(dispatch.rawValue) }
        let startsTurn = !isStreaming
        if startsTurn { beginStartingTurn() }
        var shownId: String?
        do {
            // A send while a turn runs is queued: the queued dock shows it, not the transcript.
            let id = try await draft.send(text: text, message: sent, attachments: attachments, options: options) { sendId in
                taken?()
                // This send stands in for the refused one; its own refusal shows a notice again.
                notSent = nil
                guard startsTurn else { return }
                shownId = sendId
                var row = ChatMessage(id: "sending." + sendId, role: .user, parts: [.text(id: "text", sent)],
                                      timestamp: Date(), files: parts.map(AttachedFile.init), sendingId: sendId)
                row.reviews = reviews
                sendingMessages.append(row)
            }
            if startsTurn, startingTurn {
                if let id { startingSendId = id } else { endStartingTurn() }
            }
            guard let id else { return false }
            if let settled { Task { [draft] in await settled(await draft.accepted(id)) } }
            return true
        } catch {
            if let shownId { dropSending([shownId]) }
            if startsTurn, startingTurn { endStartingTurn() }
            reportNotSent(error.localizedDescription)
            throw error
        }
    }

    /// A send that starts a turn: "Starting…" from the tap until the server reports the turn.
    private func beginStartingTurn(sendId: String? = nil, at tap: Date? = nil) {
        interruptSpeech()
        awaitingStart = true
        startingTurn = true
        startingSendId = sendId
        updateTurnClock(start: tap)
    }

    private func startingSendArrived() {
        startingTurn = false
        startingSendId = nil
    }

    private func endStartingTurn() {
        startingSendArrived()
        awaitingStart = false
        updateTurnClock()
    }

    /// A refused send: its text is back in the field, its reason shows as the Not sent dock. Only
    /// the send that started the wait for a turn ends it: another may still be on its way.
    func reportNotSent(_ reason: String, sendId: String? = nil) {
        if let sendId, sendId == startingSendId { endStartingTurn() }
        if let sendId { dropSending([sendId]) }
        updateTurnClock()
        notSentSeq += 1
        notSent = (notSentSeq, reason)
    }

    func dismissNotSent() { notSent = nil }

    private func dropSending(_ sendIds: [String]) {
        guard sendingMessages.contains(where: { $0.sendingId.map(sendIds.contains) ?? false }) else { return }
        sendingMessages.removeAll { $0.sendingId.map(sendIds.contains) ?? false }
    }

    /// A replay or a turn's end has brought every row the server holds: a local row whose send the
    /// draft no longer retains will not get one.
    private func settleSending() {
        dropSending(Array(replayedSendIds))
        replayedSendIds = []
        let gone = sendingMessages.compactMap(\.sendingId).filter { !draft.retains($0) && !firstSendIds.contains($0) }
        dropSending(gone)
    }

    /// A new chat's first message, which AppModel sends without the draft: shown as sending
    /// from the moment the chat opens until its row arrives, and starting a turn as `send` does,
    /// with the clock from the New Chat sheet's Send tap.
    func showFirstSend(_ sendId: String, text: String, tappedAt: Date) {
        firstSendIds.insert(sendId)
        sendingMessages.append(ChatMessage(id: "sending." + sendId, role: .user, parts: [.text(id: "text", text)],
                                           timestamp: Date(), sendingId: sendId))
        if !isStreaming { beginStartingTurn(sendId: sendId, at: tappedAt) }
    }

    /// The first send's request ended. A refused one's row goes (its text goes back to the
    /// composer); an accepted one's stays until its row arrives, as a draft send's does.
    func endFirstSend(_ sendId: String, accepted: Bool) {
        firstSendIds.remove(sendId)
        guard !accepted else { return }
        if sendId == startingSendId { endStartingTurn() }
        dropSending([sendId])
    }

    func report(_ error: String) { lastError = error }
    func dismissError() { lastError = nil }

    // MARK: - Editing a sent message (the web's ChatInput edit mode)

    /// A sent message open in the composer: Send replaces it and every row after it.
    struct MessageEdit: Equatable {
        let messageId: String
        let historySequence: Int
        /// The fence the send carries (HistoryEdit). Nil after a `history-changed` refusal, until
        /// the re-read transcript catches up and it is captured again: no send goes unfenced.
        var precondition: JSONValue?
        /// A compaction summary or context reset comes after the row: the send discards it, so Send asks first.
        var crossesBoundary: Bool
        /// The composer's draft from before the edit, back after the send or Cancel.
        let preEditText: String
        let preEditAttachments: [DraftAttachment]
        /// The message's review notes (ReviewNoteData), sent again with the edit unless removed,
        /// as the web's edit draft keeps them; the Changes tab's attached notes wait meanwhile.
        var reviews: [JSONValue] = []
    }

    private(set) var editing: MessageEdit?
    /// No other edit starts while one is sending (the web's editSendPending).
    private(set) var editSending = false
    /// A recapture paging older history back to the edited message.
    @ObservationIgnored private var pagingToEdit = false
    /// The raw rows the edit fence is computed from.
    @ObservationIgnored private var evidence = HistoryEvidence()

    var isCompacting: Bool {
        autoCompacting || streamingMessageId.flatMap(position(of:)).map { rows[$0].compaction != nil } == true
    }

    /// Edit: the row's text and files replace the composer's draft, which is kept to come back.
    /// The rows it would replace are fenced now, as the client holds them.
    func beginEdit(_ m: ChatMessage) {
        guard let text = m.editText, let seq = m.historySequence, !editSending else { return }
        guard caughtUp, draft.hydrated else { return report(Self.transcriptLoading) }
        guard let precondition = evidence.precondition(editing: m.id, streamingId: streamingMessageId) else {
            return report(HistoryEdit.notHeld)
        }
        let crossesBoundary = boundary(after: seq)
        // Switching to another message keeps the draft from before the first edit.
        editing = MessageEdit(messageId: m.id, historySequence: seq, precondition: precondition, crossesBoundary: crossesBoundary,
                              preEditText: editing?.preEditText ?? draft.text,
                              preEditAttachments: editing?.preEditAttachments ?? draft.visibleAttachments,
                              reviews: m.reviews)
        let shown = StagedAttachmentNotice.parse(text)
        draft.setText(shown.text)
        draft.setAttachments(m.files.compactMap(\.filePart).map { DraftAttachment(filePart: $0) } + shown.attachments)
    }

    private func boundary(after seq: Int) -> Bool {
        rows.contains { row in
            guard (row.historySequence ?? -1) > seq else { return false }
            if case .summary? = row.compaction { return true }
            if case .contextBoundary? = row.special { return true }
            return false
        }
    }

    func removeEditReview(at index: Int) {
        guard editing?.reviews.indices.contains(index) == true else { return }
        editing?.reviews.remove(at: index)
    }

    func cancelEdit() {
        guard let e = editing, !editSending else { return }
        editing = nil
        draft.setText(e.preEditText)
        draft.setAttachments(e.preEditAttachments)
    }

    /// The edit send goes straight to `sendMessage`, not through the draft's pending sends (which
    /// do not carry an edit, see ComposerDraft.send): the composer gives its text back on any
    /// refusal. A `history-changed` one keeps the edit open and re-reads the transcript.
    @discardableResult
    private func sendEdit(_ e: MessageEdit, message: String, options: [String: JSONValue], taken: (@MainActor () -> Void)? = nil) async -> Bool {
        guard let precondition = e.precondition else { report(HistoryEdit.historyChanged); return false }
        editSending = true
        defer { editSending = false }
        // Dismissed while it sends (the web's optimisticallyDismissedEditId): the request lasts
        // until the turn ends, and a follow-up typed meanwhile is a new message, not this edit.
        editing = nil
        let typed = draft.text, attached = draft.visibleAttachments
        draft.setText("")
        draft.setAttachments([])
        taken?()
        let sendId = UUID().uuidString.lowercased()
        var options = options
        options["sendId"] = .string(sendId)
        options["editMessageId"] = .string(e.messageId)
        options["historyEditPrecondition"] = precondition
        beginStartingTurn(sendId: sendId)
        var refusal: String?
        do {
            _ = try await call("workspace/sendMessage", ["workspaceId": .string(workspaceId), "message": .string(message), "options": .object(options)])
        } catch APIError.rejected(let reason) {
            // Other refusals can come after the server already replaced the history (a later
            // step failed): the send's status decides, as for a lost reply.
            if reason == "history-changed" { refusal = reason } else if !(await sendAccepted(sendId)) { refusal = reason }
        } catch {
            if !(await sendAccepted(sendId)) { refusal = error.localizedDescription }
        }
        guard let refusal else {
            // A refusal of this edit said to send again: it was.
            notSent = nil
            draft.setText(ComposerDraft.join(e.preEditText, draft.text))
            draft.setAttachments(e.preEditAttachments + draft.visibleAttachments)
            return true
        }
        editing = e
        draft.setText(ComposerDraft.join(typed, draft.text))
        draft.setAttachments(attached + draft.visibleAttachments)
        if refusal == "history-changed" {
            editing?.precondition = nil
            reportNotSent(HistoryEdit.historyChanged, sendId: sendId)
            rereadTranscript()
        } else {
            reportNotSent(refusal, sendId: sendId)
        }
        return false
    }

    private func sendAccepted(_ sendId: String) async -> Bool {
        guard let v = try? await call("workspace/getSendStatus", ["workspaceId": .string(workspaceId), "sendIds": [.string(sendId)]]) else { return false }
        return ((v["data"] ?? v)["statuses"]?.array ?? []).contains { $0["status"]?.string == "accepted" }
    }

    private func rereadTranscript() {
        guard task != nil else { return }
        task?.cancel()
        task = Task { [weak self] in await self?.run() }
    }

    /// A transcript that caught up after a `history-changed` refusal: the edit is fenced again
    /// against it, or ends if its message is gone (its text stays in the composer).
    private func recaptureEdit() {
        guard caughtUp, let e = editing, e.precondition == nil, !pagingToEdit else { return }
        if let p = evidence.precondition(editing: e.messageId, streamingId: streamingMessageId) {
            editing?.precondition = p
            // A compaction or reset that came meanwhile is in the new fence: Send asks again.
            editing?.crossesBoundary = boundary(after: e.historySequence)
            return
        }
        // The replay holds the latest epoch only: an edit of an older one pages back to it first.
        if hasOlder, let first = rows.first?.id, (rows.first?.historySequence ?? -1) > e.historySequence {
            pagingToEdit = true
            Task { [weak self] in
                guard let self else { return }
                await loadOlder()
                pagingToEdit = false
                // A failed page leaves the edit unfenced until the next catch-up tries again.
                if rows.first?.id != first { recaptureEdit() }
            }
            return
        }
        editing = nil
        draft.setText(ComposerDraft.join(e.preEditText, draft.text))
        draft.setAttachments(e.preEditAttachments + draft.visibleAttachments)
        report(HistoryEdit.targetGone)
    }

    // MARK: - Queued message (ChatPane's queued card handlers)

    /// Edit: the queue is cleared, then its content goes back into the composer.
    /// The clear races the dispatch and its reply can be lost, so the sends' status decides:
    /// one the agent already got is not restored, one the clear took is restored either way.
    func editQueued() async {
        // The queued text would land in a sent message's edit, under its target and fence.
        guard let q = queued, !q.isArtifactSend, editing == nil, !editSending else { return }
        let failure = await clearQueue()
        if let failure, case APIError.rejected = failure {
            queuedActionError = (q.id, failure.localizedDescription)
            return
        }
        let fate = await queuedFate(q)
        if fate == .sent { return }
        if let failure, fate != .gone {
            queuedActionError = (q.id, failure.localizedDescription)
            return
        }
        // The queue shows the sent text, review blocks included; the notes come back as notes.
        draft.restoreQueued(text: ReviewNote.typedText(q.text, reviews: q.reviews), fileParts: q.fileParts, sendIds: q.sendIds)
        // restoreDraft's setDraftReviews: the queued notes were checked when sent, so they come
        // back as the composer's own until the next send takes them.
        // An empty list too: nil would let the notes attached meanwhile ride along.
        restoredReviews = q.reviews
    }

    /// The web's draftReviews override: a taken-back queued message's notes, which the composer
    /// shows and sends instead of the attached ones. Nil: the attached notes.
    private(set) var restoredReviews: [JSONValue]?

    func removeRestoredReview(at index: Int) {
        guard restoredReviews?.indices.contains(index) == true else { return }
        // An empty override stays until the send: nil would let the attached notes take its place.
        restoredReviews?.remove(at: index)
    }

    /// Notes a send took that the backend has not taken yet: left out of the composer and the
    /// next send, so it does not carry them again, and back if the send is refused.
    private(set) var heldReviewIds: Set<String> = []
    private var heldRestoredReviews: [JSONValue]?

    func holdReviews(_ ids: [String], restored: Bool) {
        heldReviewIds.formUnion(ids)
        guard restored else { return }
        heldRestoredReviews = restoredReviews
        restoredReviews = nil
    }

    func releaseReviews(_ ids: [String], restored: Bool, refused: Bool) {
        heldReviewIds.subtract(ids)
        guard restored else { return }
        if refused, restoredReviews == nil { restoredReviews = heldRestoredReviews }
        heldRestoredReviews = nil
    }

    /// Remove: the queue is cleared and its text is dropped. The web offers only Edit, which makes
    /// the same `clearQueue` call and then restores the text (ChatPane.tsx restoreQueuedDraft);
    /// here the draft drops the sends it would get back.
    func removeQueued() async {
        guard let q = queued else { return }
        queuedActionError = nil
        // Before the clear: its queue event can resolve the sends before the reply arrives.
        draft.discardQueued(q.sendIds)
        guard let failure = await clearQueue() else { return }
        if case APIError.rejected = failure {} else if let fate = await queuedFate(q), fate != .held { return }
        draft.keepQueued(q.sendIds)
        queuedActionError = (q.id, failure.localizedDescription)
    }

    private func clearQueue() async -> Error? {
        do {
            _ = try await call("workspace/clearQueue", ["workspaceId": .string(workspaceId)])
            return nil
        } catch {
            return error
        }
    }

    private enum QueuedFate { case sent, held, gone }

    /// Where a queued message's sends are now; nil when that cannot be told.
    private func queuedFate(_ q: QueuedMessage) async -> QueuedFate? {
        guard !q.sendIds.isEmpty,
              let v = try? await call("workspace/getSendStatus", ["workspaceId": .string(workspaceId), "sendIds": .array(q.sendIds.map { .string($0) })])
        else { return nil }
        let statuses = ((v["data"] ?? v)["statuses"]?.array ?? []).compactMap { $0["status"]?.string }
        if statuses.contains("accepted") { return .sent }
        if statuses.contains("pending") { return .held }
        return statuses.contains("not-accepted") ? .gone : nil
    }

    func setQueueDispatchMode(_ mode: QueuedMessage.DispatchMode) async {
        guard let q = queued else { return }
        queuedActionError = nil
        do {
            let r = try await call("workspace/setQueuedMessageDispatchMode", ["workspaceId": .string(workspaceId), "queueDispatchMode": .string(mode.rawValue)])
            if r["data"]?.bool == false { queuedActionError = (q.id, "The queued message is no longer available.") }
        } catch {
            queuedActionError = (q.id, error.localizedDescription)
        }
    }

    /// Send now: interrupts the turn so the queue runs at once. Only while a turn runs, once per
    /// queued message (the interrupt can answer before the queue change arrives).
    func sendQueuedNow() async {
        guard let q = queued, isStreaming, sendingQueuedNowId != q.id else { return }
        queuedActionError = nil
        sendingQueuedNowId = q.id
        interruptSpeech()
        do {
            _ = try await call("workspace/interruptStream", ["workspaceId": .string(workspaceId), "options": ["sendQueuedImmediately": true]])
        } catch {
            if sendingQueuedNowId == q.id { sendingQueuedNowId = nil }
            queuedActionError = (q.id, error.localizedDescription)
        }
    }

    // MARK: - Slash commands

    private(set) var skills: [InvocableSkill] = []
    private(set) var pluginCommands: [PluginSlashCommand] = []

    /// The slash menu's sources, as the web composer loads them for a workspace.
    func loadSlashSources() async {
        if let r = try? await call("agentSkills/list", ["workspaceId": .string(workspaceId)]) {
            skills = InvocableSkill.list(r)
        }
        if let r = try? await call("workspace/plugins/slashCommands/list", ["workspaceId": .string(workspaceId)]) {
            pluginCommands = (r.array ?? []).compactMap(PluginSlashCommand.init(json:))
        }
    }

    /// What the web's toast would say after a command ran.
    enum NoticeKind: Equatable, Sendable {
        /// A command's result (the web's success toast).
        case success
        /// Information, not a result (the web's info toast).
        case info
    }

    private(set) var commandNotice: (id: Int, text: String, kind: NoticeKind)?
    private var noticeSeq = 0

    /// A command's success also ends the error a failed command left (not a turn's failure);
    /// an informational notice is no result and leaves the error alone.
    func notice(_ text: String, kind: NoticeKind = .success) {
        if kind == .success, !lastErrorFromStream { lastError = nil }
        noticeSeq += 1
        commandNotice = (noticeSeq, text, kind)
    }

    func dismissNotice(_ id: Int) {
        if commandNotice?.id == id { commandNotice = nil }
    }

    /// /clear: `workspace.truncateHistory` of all of it, or with --soft `workspace.resetContext`.
    /// The composer is cleared first and gets its text back on a failure (the web's restore).
    func clear(soft: Bool, typed: String) async {
        guard caughtUp else {
            lastError = Self.transcriptLoading
            return
        }
        draft.setText("")
        do {
            if soft {
                let r = try await call("workspace/resetContext", ["workspaceId": .string(workspaceId)])
                if r["data"]?.string == "reset" { draft.setAttachments([]) }
                notice(r["data"]?.string == "noop" ? "No context to reset" : "Context reset; history preserved")
            } else {
                _ = try await call("workspace/truncateHistory", ["workspaceId": .string(workspaceId), "percentage": .number(1)])
                draft.setAttachments([])
                notice("Chat history cleared")
            }
        } catch {
            draft.restore(typed)
            lastError = error.localizedDescription
        }
    }

    static let transcriptLoading = "Transcript is still loading. Wait until it is up to date before sending or editing."

    /// The web's clear-input, then the route; a success shows `done`'s notice and a failure
    /// puts the typed text back with the error (complete("restore")).
    private func runCommand(typed: String, _ done: () async throws -> String) async {
        draft.setText("")
        do {
            notice(try await done())
        } catch {
            draft.restore(typed)
            lastError = error.localizedDescription
        }
    }

    /// /idle: the project's idle compaction hours (`projects.idleCompaction.set`).
    func setIdle(hours: Int?, projectPath: String, typed: String) async {
        await runCommand(typed: typed) {
            let c = CompactionSettings.setIdle(projectPath, hours: hours)
            _ = try await call(c.procedure, c.body)
            return hours.map { "Idle compaction set to \($0) hours" } ?? "Idle compaction disabled"
        }
    }

    /// /heartbeat: turning it off keeps the saved interval, and the saved message is sent back
    /// so the set does not drop it.
    func setHeartbeat(minutes: Int?, typed: String) async {
        await runCommand(typed: typed) {
            let current = try? await call("workspace/heartbeat/get", ["workspaceId": .string(workspaceId)])
            var body: [String: JSONValue] = ["workspaceId": .string(workspaceId), "enabled": .bool(minutes != nil)]
            if let minutes { body["intervalMs"] = .number(Double(minutes * 60_000)) }
            if let message = current?["message"], !message.isNull { body["message"] = message }
            _ = try await call("workspace/heartbeat/set", .object(body))
            return minutes.map { "Heartbeat set to every \($0) minutes" } ?? "Heartbeat disabled"
        }
    }

    /// /workflow: started in the background; the server records the invocation in the chat and
    /// continues the agent with `options` when the run ends.
    func startWorkflow(scriptPath: String, args: JSONValue, options: [String: JSONValue], typed: String) async {
        await runCommand(typed: typed) {
            _ = try await call("workflows/start", [
                "workspaceId": .string(workspaceId), "scriptPath": .string(scriptPath), "runInBackground": true, "args": args,
                "continuationOptions": .object(options), "rawCommand": .string(typed.trimmingCharacters(in: .whitespacesAndNewlines)),
            ])
            return "Workflow \(scriptPath) started"
        }
    }

    /// /dream: the command is consumed either way; a failure is the toast's error.
    func dream() async {
        draft.setText("")
        do {
            let r = try await call("memory/consolidate", ["workspaceId": .string(workspaceId)])
            let applied = (r["data"]?["ops"]?.array ?? []).filter { $0["applied"]?.bool == true }.count
            notice(applied == 0 ? "Memory consolidation: no changes needed" : "Memory consolidated: \(applied) change(s)")
        } catch {
            lastError = "Memory consolidation failed: \(error.localizedDescription)"
        }
    }

    /// /goal asks the chat to open the Goal tab, with its completion summary editor for a bare
    /// `/goal complete` (the web's OPEN_GOAL_TAB event).
    struct GoalTabRequest: Equatable {
        var id: Int
        var completeInput: Bool
    }

    private(set) var goalTabRequest: GoalTabRequest?

    private var goalTabSeq = 0

    func takeGoalTabRequest() -> GoalTabRequest? {
        defer { goalTabRequest = nil }
        return goalTabRequest
    }

    /// The workspace menu's "Configure goal" uses this too: Workspace info lives only in the chat,
    /// so the request goes through the chat's own store.
    func openGoalTab(completeInput: Bool = false) {
        goalTabSeq += 1
        goalTabRequest = GoalTabRequest(id: goalTabSeq, completeInput: completeInput)
    }

    /// /goal (handleGoalCommand). A refusal or a failed route puts the typed text back.
    func goal(_ command: SlashCommands.Goal, typed: String) async {
        let ws: [String: JSONValue] = ["workspaceId": .string(workspaceId)]
        func current() async throws -> GoalSnapshot? { GoalSnapshot(json: try await call("workspace/getGoal", .object(ws))["goal"]) }
        // setGoalForIntendedGoal: the edit targets the goal the server has now.
        func set(_ fields: [String: JSONValue]) async throws {
            let expected = try await current()?.goalId
            _ = try await call("workspace/setGoal", .object(ws.merging(fields) { $1 }.merging(["expectedGoalId": expected.map(JSONValue.string) ?? .null]) { $1 }))
        }
        draft.setText("")
        do {
            switch command {
            case .show:
                if try await current() != nil { openGoalTab() } else { notice("No goal is set. Use /goal <objective> to create one.") }
            case .pause:
                // Only a running goal pauses: the backend would also reopen a completed one.
                guard try await current()?.status == .active else { throw GoalCommandRefusal(message: "No running goal to pause.") }
                try await set(["status": "paused"])
                notice("Goal paused")
            case .resume:
                try await set(["status": "active"])
                notice("Goal resumed")
            case .complete(nil):
                guard let goal = try await current(), goal.status != .complete else { throw GoalCommandRefusal(message: "No goal to complete.") }
                openGoalTab(completeInput: true)
            case .complete(let summary?):
                try await set(["status": "complete", "completionSummary": .string(summary)])
                openGoalTab()
                notice("Goal marked complete")
            case .clear:
                let r = try await call("workspace/clearGoal", .object(ws))
                notice(r["cleared"]?.bool == true ? "Goal cleared" : "No goal was set")
            case .budget(let cents):
                try await set(["budgetCents": .number(Double(cents))])
                openGoalTab()
                notice("Goal budget updated")
            case .set(let objective, let budget, let turnCap):
                let defaults = await GoalDefaults.load(workspaceId: workspaceId, call: call)
                let r = defaults.resolve(budget: budget.map { .some($0) }, turnCap: turnCap.map { .some($0) })
                try await set(["objective": .string(objective), "budgetCents": r.budgetCents.map { .number(Double($0)) } ?? .null,
                               "turnCap": r.turnCap.map { .number(Double($0)) } ?? .null])
                openGoalTab()
            }
        } catch {
            draft.restore(typed)
            lastError = (error as? GoalCommandRefusal)?.message ?? GoalStore.message(error)
        }
    }

    private struct GoalCommandRefusal: Error { var message: String }

    /// What /plan and /debug-llm-request open over the chat.
    enum CommandSheet: Identifiable, Equatable {
        case plan(title: String, content: String)
        /// nil: no request captured yet.
        case llmRequest(JSONValue?)

        var id: String {
            switch self {
            case .plan: "plan"
            case .llmRequest: "llm-request"
            }
        }
    }

    var commandSheet: CommandSheet? { didSet { if commandSheet != nil, !lastErrorFromStream { lastError = nil } } }

    /// /plan: the plan file, read now (handlePlanShowCommand).
    func showPlan(typed: String) async {
        draft.setText("")
        do {
            let r = try await call("workspace/getPlanContent", ["workspaceId": .string(workspaceId)])
            guard let content = r["data"]?["content"]?.string else { throw APIError.decoding }
            let path = r["data"]?["path"]?.string ?? ""
            commandSheet = .plan(title: path.isEmpty ? "Plan" : (path as NSString).lastPathComponent, content: content)
        } catch APIError.rejected {
            lastError = "No plan found for this workspace"
        } catch {
            draft.restore(typed)
            lastError = error.localizedDescription
        }
    }

    /// /debug-llm-request: the snapshot of the last provider request.
    func showLastLlmRequest() async {
        draft.setText("")
        do {
            let r = try await call("workspace/getLastLlmRequest", ["workspaceId": .string(workspaceId)])
            let snapshot = r["data"].flatMap { $0.isNull ? nil : $0 }
            commandSheet = .llmRequest(snapshot)
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// A speed change while a turn runs nudges that turn (setWorkspaceServiceTier's IPC, best
    /// effort): a failure must not surface and must not discard the next-send pick.
    func setActiveTurnServiceTier(_ tier: String) {
        Task { [workspaceId, call] in
            _ = try? await call("workspace/setActiveTurnServiceTier",
                                ["workspaceId": .string(workspaceId), "serviceTier": .string(tier)])
        }
    }

    /// A thinking change while a turn runs nudges that turn's next step (web
    /// requestActiveTurnThinkingLevel, best effort): a failure must not surface and must not
    /// discard the next-send pick, and accepted:false (idle) is fine — the pick still covers it.
    /// A slider drag fires one nudge per step; each awaits the previous one so the server sees
    /// them in pick order (unstructured Tasks would race and an earlier level could win).
    private var thinkingNudgeTask: Task<Void, Never>?

    func requestActiveTurnThinkingLevel(_ level: ThinkingLevel) {
        let previous = thinkingNudgeTask
        thinkingNudgeTask = Task { [workspaceId, call] in
            await previous?.value
            _ = try? await call("workspace/setActiveTurnThinkingLevel",
                                ["workspaceId": .string(workspaceId), "thinkingLevel": .string(level.rawValue)])
        }
    }

    /// /compact: sent straight to `workspace.sendMessage` (no draft send), as executeCompaction does.
    func compact(maxOutputTokens: Int?, model: String?, continueMessage: String?, typed: String,
                 attachments: [DraftAttachment], options base: [String: JSONValue], dispatch: QueuedMessage.DispatchMode = .toolEnd,
                 fromComposer: Bool = true, skillRefs: [InlineSkills.Ref] = [],
                 followUpMetadata: JSONValue? = nil, reviews: JSONValue? = nil,
                 nestedFollowUp: JSONValue? = nil) async {
        // One at a time: a second Send while this one starts would compact twice.
        guard !compacting else { return }
        compacting = true
        defer { compacting = false }
        // Cleared before the first await, so text typed meanwhile stays.
        if fromComposer { draft.setText("") }
        let requestsBefore = compactionMarker
        let config = try? await call("config/getConfig", nil)
        var options = base
        if dispatch == .turnEnd { options["queueDispatchMode"] = .string(dispatch.rawValue) }
        // The web builds the follow-up from the caller's options before applyCompactionOverrides:
        // the compact agent's reasoning must not leak into the resumed task's execution mode.
        let followUpSendOptions = JSONValue.object(options)
        // applyCompactionOverrides: the compact agent's Settings reasoning (or its implicit Exec
        // base's) outranks the chat's.
        if let mode = AgentDefaults.configured(config, agentId: "compact", bases: [:]).reasoningMode {
            options["reasoningMode"] = .string(mode)
        }
        let body = SlashCommands.compactionRequest(workspaceId: workspaceId, maxOutputTokens: maxOutputTokens, model: model,
                                                   continueMessage: continueMessage, attachments: attachments, base: options,
                                                   compactDefaults: config?["agentAiDefaults"]?["compact"], skillRefs: skillRefs,
                                                   followUpMetadata: followUpMetadata, reviews: reviews,
                                                   nestedFollowUp: nestedFollowUp, followUpSendOptions: followUpSendOptions)
        do {
            _ = try await call("workspace/sendMessage", body)
            if fromComposer { draft.setAttachments(draft.visibleAttachments.filter { a in !attachments.contains { $0.id == a.id } }) }
            notice(continueMessage != nil ? "Compaction started. Will continue automatically after completion."
                                          : "Compaction started. AI will summarize the conversation.")
        } catch {
            let reason = error.localizedDescription
            settleUnconfirmed(taken: { s in s.compactionMarker != requestsBefore || s.queued?.isCompaction == true },
                              notTaken: { s in
                                  if fromComposer { s.draft.restore(typed) }
                                  s.lastError = reason
                              })
        }
    }

    private var compacting = false

    /// The web's "Compact & retry" (src/browser/hooks/useCompactAndRetry.ts): compacts, then the
    /// failed turn runs again because the compaction carries a follow-up built from its trigger
    /// user row (the latest user row excepting context-budget warnings, the web's
    /// findTriggerUserMessage). A trigger that is itself a failed compaction request is retried
    /// with its original parsed settings and nested follow-up, never as an unrelated turn's
    /// retry (the web's `source.compactionRequest` branch).
    func compactAndRetry(options: [String: JSONValue]) async {
        let userRow = messages.last(where: { $0.role == .user })
        if case .request(_, let stored)? = userRow?.compaction {
            let parsed = stored ?? .object([:])
            let nested = parsed["followUpContent"] ?? .object([:])
            let files = (nested["fileParts"]?.array ?? []).compactMap(FilePart.init(json:)).map { DraftAttachment(filePart: $0) }
            // The nested follow-up's own model/agent (the failed turn's) win over the current
            // selection (the web's prepareCompactionMessage only fills in missing fields).
            var followUpOptions = options
            followUpOptions["model"] = nested["model"] ?? options["model"]
            followUpOptions["agentId"] = nested["agentId"] ?? options["agentId"]
            // The nested follow-up's preserved send options (toolPolicy, disableWorkspaceAgents,
            // ...) ride recovery; the composer's own values win when it carries one (the web's
            // pickPreservedSendOptions only fills fields the composer actually sets).
            for key in SlashCommands.followUpSendOptionKeys where options[key] == nil {
                if let v = nested[key] { followUpOptions[key] = v }
            }
            await compact(maxOutputTokens: parsed["maxOutputTokens"]?.int, model: parsed["model"]?.string,
                          continueMessage: nested["text"]?.string, typed: "", attachments: files,
                          options: followUpOptions, fromComposer: false, followUpMetadata: nested["muxMetadata"],
                          reviews: nested["reviews"], nestedFollowUp: parsed["followUpContent"])
            return
        }
        let source = messages.last {
            $0.role == .user && $0.muxMetadata?["type"]?.string != "context-budget-warning"
        }
        await compact(maxOutputTokens: nil, model: nil, continueMessage: source?.text, typed: "",
                      attachments: source?.files.compactMap(\.filePart).map { DraftAttachment(filePart: $0) } ?? [],
                      options: options, fromComposer: false, followUpMetadata: source?.muxMetadata)
    }
    /// Changes when a compaction request or summary row arrives.
    private var compactionMarker: [String] {
        rows.compactMap { m in
            switch m.compaction {
            case .request?, .summary?: m.id
            default: nil
            }
        }
    }

    // MARK: - Attachments

    /// Stages a file that is not an image or PDF into the workspace (`workspace.stageAttachment`).
    func stageAttachment(data: Data, filename: String, mediaType: String?) async throws -> DraftAttachment {
        let r = try await call("workspace/stageAttachment", AttachmentRules.stageRequest(workspaceId: workspaceId, data: data, filename: filename, mediaType: mediaType))
        guard let d = r["data"], let path = d["stagedPath"]?.string else { throw APIError.decoding }
        return DraftAttachment(kind: .staged(stagedPath: path, sizeBytes: d["sizeBytes"]?.int ?? data.count),
                               mediaType: d["mediaType"]?.string ?? "application/octet-stream", filename: d["filename"]?.string ?? filename)
    }

    /// Files picked or pasted while they are being read, scaled or staged (Send waits for them).
    private(set) var processingAttachments = 0

    // MARK: - Deferred send

    /// A Send made while reconnecting (ChatView sends it once the replay is back). Kept here, so
    /// leaving the chat does not forget it.
    var deferredSend: QueuedMessage.DispatchMode?
    /// Replays that caught up: a count, so a view sees one that began and caught up between two
    /// of its updates, when `caughtUp` looks unchanged.
    private(set) var catchUps = 0

    /// The deferred Send to make now: it waits for files still being read, and an emptied
    /// composer cancels it.
    func deferredSendToMake() -> QueuedMessage.DispatchMode? {
        guard let mode = deferredSend else { return nil }
        if draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, draft.visibleAttachments.isEmpty {
            deferredSend = nil
            return nil
        }
        return processingAttachments == 0 ? mode : nil
    }

    /// A pick counts from the tap, before its files are read, so Send waits for photos that are
    /// still loading.
    func attachFiles(count: Int, loading load: @escaping @MainActor () async -> [PickedFile]) {
        processingAttachments += count
        Task {
            let files = await load()
            // attachFiles counts the files it got in this same step.
            processingAttachments = max(0, processingAttachments - count)
            await attachFiles(files)
        }
    }

    /// The web's attachFiles: each file becomes an inline image/PDF or a staged file; the ones
    /// that worked join the composer together, and each failure is reported.
    func attachFiles(_ files: [PickedFile]) async {
        processingAttachments += files.count
        let tasks = files.map { f in
            Task { () -> Result<DraftAttachment, Error> in
                defer { processingAttachments = max(0, processingAttachments - 1) }
                do {
                    if let type = AttachmentRules.providerMediaType(mediaType: f.mediaType, filename: f.filename) {
                        return .success(try await Task.detached { try AttachmentRules.providerAttachment(data: f.data, mediaType: type, filename: f.filename) }.value)
                    }
                    return .success(try await stageAttachment(data: f.data, filename: f.filename, mediaType: f.mediaType))
                } catch {
                    return .failure(error)
                }
            }
        }
        var outcomes: [Result<DraftAttachment, Error>] = []
        for t in tasks { outcomes.append(await t.value) }
        let added = outcomes.compactMap { try? $0.get() }
        let failures = outcomes.compactMap { o -> String? in if case .failure(let e) = o { e.localizedDescription } else { nil } }
        draft.addAttachments(added)
        let resized = added.compactMap(\.resizeInfo)
        if resized.count == 1, let r = resized.first {
            notice("Image resized from \(r["originalWidth"]?.int ?? 0)×\(r["originalHeight"]?.int ?? 0) to \(r["newWidth"]?.int ?? 0)×\(r["newHeight"]?.int ?? 0)")
        } else if resized.count > 1 {
            notice("\(resized.count) images resized to fit provider limits")
        }
        if let f = failures.first { lastError = f }
    }

    func takeRestoredInput() -> RestoredInput? {
        defer { restoredInput = nil }
        return restoredInput
    }

    /// The composer took a restored input: once the draft holds it on the server, the held copy
    /// goes; until then the dock does not offer it again.
    @discardableResult
    func acceptRestored(_ heldInputIds: [String]) -> Task<Void, Never> {
        takenHeldIds.formUnion(heldInputIds)
        return Task {
            defer { takenHeldIds.subtract(heldInputIds) }
            guard !heldInputIds.isEmpty else { return }
            guard await draft.save() else {
                lastError = "Could not save a returned message to the draft"
                return
            }
            await discardHeld(heldInputIds)
        }
    }

    /// Sends a held input as it was queued (the web HeldInput banner's Send).
    func sendHeld(_ id: String) async {
        do {
            try await call("workspace/sendHeldInput", ["workspaceId": .string(workspaceId), "heldInputId": .string(id)])
        } catch {
            lastError = "Could not send a returned message: \(error.localizedDescription)"
        }
    }

    /// Tells the server the composer took these inputs, so they stop being held.
    func discardHeld(_ ids: [String]) async {
        for id in ids {
            do {
                try await call("workspace/discardHeldInput", ["workspaceId": .string(workspaceId), "heldInputId": .string(id)])
                heldInputs.removeAll { $0.id == id }
            } catch {
                lastError = "Could not clear a returned message: \(error.localizedDescription)"
            }
        }
    }

    func answerSandbox(_ approval: SandboxApproval, approved: Bool) async throws {
        let id = approval.toolCallId
        // One answer per block: a second could send the opposite choice.
        guard !answersInFlight.contains(id), !answeredApprovals.contains(id) else { return }
        answersInFlight.insert(id)
        defer { answersInFlight.remove(id) }
        do {
            _ = try await call("workspace/answerSandboxApproval", [
                "workspaceId": .string(workspaceId), "toolCallId": .string(approval.toolCallId), "approved": .bool(approved),
            ])
            answeredApprovals.insert(id)
            sandboxApprovals.removeAll { $0.toolCallId == id }
        } catch {
            lastError = "Answer not sent: \(error.localizedDescription)"
            throw error
        }
    }

    /// Stop, as the web client's stopStream: fence the draft's re-sends first, then interrupt.
    func interrupt() async throws {
        interruptSpeech()
        await draft.abortRetries()
        // A new chat's first message still on its way (no draft entry) is fenced the same way:
        // looked up first, so one that has not arrived is refused instead of starting after Stop.
        if !firstSendIds.isEmpty {
            _ = try? await call("workspace/getSendStatus", ["workspaceId": .string(workspaceId), "sendIds": .array(firstSendIds.map { .string($0) })])
        }
        if isStreaming { interrupting = true }
        do {
            _ = try await call("workspace/interruptStream", [
                "workspaceId": .string(workspaceId),
                // A user Stop dismisses owed bash-monitor output instead of waking the agent on it.
                "options": ["retireBashMonitorAttention": true],
            ])
        } catch {
            interrupting = false
            lastError = "Could not stop: \(error.localizedDescription)"
            throw error
        }
    }

    // MARK: - Retry and continue (RetryBarrier, InterruptedBarrier)

    /// Why the last retry or continue did not start, shown on its card.
    private(set) var retryError: String?
    private(set) var retrying = false

    /// RetryBarrier's Stop while an automatic retry is armed: stopStream with disableAutoRetry.
    func stopRetrying() async {
        interruptSpeech()
        retryError = nil
        await draft.abortRetries()
        do {
            _ = try await call("workspace/interruptStream", [
                "workspaceId": .string(workspaceId),
                "options": ["disableAutoRetry": true, "retireBashMonitorAttention": true],
            ])
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// RetryBarrier's Retry: auto-retry on for this attempt (rolled back once it ends), then
    /// `resumeStream` with the composer's options.
    func retry(options: [String: JSONValue]) async {
        guard !retrying else { return }
        retrying = true
        retryError = nil
        defer { retrying = false }
        // The attempt's events are still to come: like a send, the turn shows as starting so the
        // card offers no second Retry that would roll this attempt's auto-retry back.
        let startsTurn = !isStreaming
        if startsTurn {
            awaitingStart = true
            updateTurnClock()
        }
        var started = false
        defer {
            if startsTurn, !started, awaitingStart, !startingTurn {
                awaitingStart = false
                updateTurnClock()
            }
        }
        do {
            guard try await enableAutoRetryForOneAttempt() else { return }
            let resumed = try await call("workspace/resumeStream", ["workspaceId": .string(workspaceId), "options": .object(options)])
            if resumed["data"]?["started"]?.bool == false { await rollbackAutoRetry() } else { started = true }
        } catch {
            retryError = error.localizedDescription
            await rollbackAutoRetry()
        }
    }

    /// `setAutoRetryEnabled(true)` for one attempt, after any rollback of the attempt before
    /// (which would otherwise land after this enable). False when the store closed meanwhile:
    /// nothing would see the attempt end, so the enable is rolled back at once.
    private func enableAutoRetryForOneAttempt() async throws -> Bool {
        await rollbackTask?.value
        let enabled = try await call("workspace/setAutoRetryEnabled", ["workspaceId": .string(workspaceId), "enabled": true, "persist": false])
        if enabled["data"]?["previousEnabled"]?.bool == false { autoRetryRollbackPending = true }
        if closed {
            await rollbackAutoRetry()
            return false
        }
        return true
    }

    /// The Interrupted line's Continue (useResumeStream): a plain `resumeStream`. A user asked
    /// to stop, so the auto-retry preference is left as it is.
    func resume(options: [String: JSONValue]) async {
        guard !retrying else { return }
        retrying = true
        retryError = nil
        defer { retrying = false }
        do {
            _ = try await call("workspace/resumeStream", ["workspaceId": .string(workspaceId), "options": .object(options)])
        } catch {
            retryError = error.localizedDescription
        }
    }

    /// The Start Here confirmation's OK (useStartHere): this reply becomes a compaction boundary
    /// that later requests start from; the history before it stays.
    func startHere(from m: ChatMessage) async throws {
        guard caughtUp else { throw APIError.rejected(Self.transcriptLoading) }
        let id = "start-here-\(Int(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.prefix(9).lowercased())"
        var meta: [String: JSONValue] = ["timestamp": .number(Date().timeIntervalSince1970 * 1000), "compacted": "user"]
        if let a = m.agentId { meta["agentId"] = .string(a) }
        let summary: JSONValue = [
            "id": .string(id), "role": "assistant",
            "parts": m.text.isEmpty ? [] : [["type": "text", "text": .string(m.text), "state": "done"]],
            "metadata": .object(meta),
        ]
        _ = try await call("workspace/replaceChatHistory", [
            "workspaceId": .string(workspaceId), "summaryMessage": summary, "mode": "append-compaction-boundary",
        ])
    }

    // MARK: - Agents

    /// `agents.list` for this workspace, as AgentContext loads it; nil until it loads.
    private(set) var agents: [AgentDescriptor]?

    func loadAgents(projectPath: String?) async {
        var body: [String: JSONValue] = ["workspaceId": .string(workspaceId)]
        if let projectPath, !projectPath.isEmpty { body["projectPath"] = .string(projectPath) }
        guard let r = try? await call("agents/list", .object(body)) else { return }
        agents = (r.array ?? []).compactMap(AgentDescriptor.init(json:))
    }

    /// Answers a question card as the web card does. A message-delivered question takes a normal
    /// send carrying the answer in its metadata; a blocking one takes `answerAskUserQuestion`, then
    /// a resume (a recovered question has no waiting turn) with auto-retry on for that attempt.
    /// `options` are the composer's send options (the web's getSendOptionsFromStorage).
    func answer(_ q: PendingQuestion, answers: QuestionAnswers, options: [String: JSONValue]) async throws {
        guard q.answerByMessage else { return try await answer(toolCallId: q.toolCallId, answers: answers.answers, options: options) }
        answeredQuestionIds.insert(q.toolCallId)
        sentAnswers.insert(q.toolCallId)
        let message = answers.message(toolCallId: q.toolCallId)
        // A retry of the unconfirmed answer reuses its send id, so a lost reply of an accepted
        // send cannot add a second answer row (the web's useNonBlockingAnswerSender).
        let sendId: String
        if let p = pendingAnswer, p.toolCallId == q.toolCallId, p.message == message {
            sendId = p.sendId
        } else {
            sendId = UUID().uuidString.lowercased()
        }
        pendingAnswer = (q.toolCallId, message, sendId)
        var opts = options
        opts["sendId"] = .string(sendId)
        opts["muxMetadata"] = ["type": "normal", "askUserQuestionAnswer": ["toolCallId": .string(q.toolCallId), "answers": .object(answers.answers.mapValues { .string($0) })]]
        do {
            _ = try await call("workspace/sendMessage", [
                "workspaceId": .string(workspaceId), "message": .string(message), "options": .object(opts),
            ])
            if pendingAnswer?.sendId == sendId { pendingAnswer = nil }
        } catch {
            answeredQuestionIds.remove(q.toolCallId)
            sentAnswers.remove(q.toolCallId)
            lastError = "Answer not sent: \(error.localizedDescription)"
            throw error
        }
    }

    /// The last answer message whose send is not confirmed.
    private var pendingAnswer: (toolCallId: String, message: String, sendId: String)?

    /// Set when a question's resume turned auto-retry on for one attempt: it goes back off once
    /// that attempt ends (the web card's rollback).
    private var autoRetryRollbackPending = false

    func answer(toolCallId: String, answers: [String: String], options: [String: JSONValue]) async throws {
        guard !answersInFlight.contains(toolCallId) else { return }
        answersInFlight.insert(toolCallId)
        do {
            _ = try await call("workspace/answerAskUserQuestion", [
                "workspaceId": .string(workspaceId), "toolCallId": .string(toolCallId),
                "answers": .object(answers.mapValues { .string($0) }),
            ])
        } catch {
            answersInFlight.remove(toolCallId)
            lastError = "Answer not sent: \(error.localizedDescription)"
            throw error
        }
        answersInFlight.remove(toolCallId)
        // Taken: the card goes, as the turn will end the call.
        answeredQuestionIds.insert(toolCallId)
        sentAnswers.insert(toolCallId)
        do {
            guard try await enableAutoRetryForOneAttempt() else { return }
            let resumed = try await call("workspace/resumeStream", ["workspaceId": .string(workspaceId), "options": .object(options)])
            if resumed["data"]?["started"]?.bool == false { await rollbackAutoRetry() }
        } catch {
            lastError = "Answer sent, but the agent did not continue: \(error.localizedDescription)"
            await rollbackAutoRetry()
        }
    }

    private var closed = false
    private var rollbackTask: Task<Void, Never>?

    private func spawnRollback() {
        guard autoRetryRollbackPending else { return }
        rollbackTask = Task { await rollbackAutoRetry() }
    }

    private func rollbackAutoRetry() async {
        guard autoRetryRollbackPending else { return }
        autoRetryRollbackPending = false
        _ = try? await call("workspace/setAutoRetryEnabled", ["workspaceId": .string(workspaceId), "enabled": false, "persist": false])
    }

    /// propose_plan Implement, as the web card runs it: with the server's
    /// proposePlanImplementReplacesChatHistory setting the plan first becomes a compaction
    /// boundary ("Start Here"), then "Implement the plan" goes to Exec with the model and thinking
    /// pinned (classifying that prompt would reroute them on text that says nothing of the plan).
    func implement(plan: ToolCall, planFile: String?, options: [String: JSONValue]) async throws {
        // Held by the store, not the view: a view made again while the message is on its way
        // (or queued) must not send a second one.
        guard !implementingPlanIds.contains(plan.id) else { return }
        implementingPlanIds.insert(plan.id)
        let config = try? await call("config/getConfig", nil)
        if config?["taskSettings"]?["proposePlanImplementReplacesChatHistory"]?.bool == true {
            let summary = Self.startHereMessage(plan: plan, planFile: planFile)
            _ = try? await call("workspace/replaceChatHistory", [
                "workspaceId": .string(workspaceId), "summaryMessage": summary,
                "mode": "append-compaction-boundary", "deletePlanFile": false,
            ])
        }
        var opts = options
        opts["agentId"] = "exec"
        opts["autoModelRouting"] = false
        opts["autoThinkingLevel"] = false
        opts["savedAutoRouting"] = ["model": false, "thinkingLevel": false]
        do {
            _ = try await call("workspace/sendMessage", ["workspaceId": .string(workspaceId), "message": .string(Self.implementMessage), "options": .object(opts)])
        } catch {
            let reason = "Could not start the plan: \(error.localizedDescription)"
            settleUnconfirmed(taken: { s in s.latestPlanToolId != plan.id || s.queued?.text.contains(Self.implementMessage) == true },
                              notTaken: { s in
                                  s.implementingPlanIds.remove(plan.id)
                                  s.lastError = reason
                              })
            throw error
        }
    }

    static let implementMessage = "Implement the plan"
    /// Plans whose Implement was sent; the card offers it again only when it was not taken.
    private(set) var implementingPlanIds: Set<String> = []

    /// A turn-long request whose reply was cut does not say whether the server took it (APIClient's
    /// turnSession). Decide from the transcript and queue: now, or once the replay has caught up.
    private func settleUnconfirmed(taken: @escaping (ChatStore) -> Bool, notTaken: @escaping (ChatStore) -> Void) {
        if taken(self) { return }
        if caughtUp { notTaken(self) } else { unconfirmedCommands.append((taken, notTaken)) }
    }

    private var unconfirmedCommands: [(taken: (ChatStore) -> Bool, notTaken: (ChatStore) -> Void)] = []

    private func settleUnconfirmedAfterReplay() {
        let pending = unconfirmedCommands
        unconfirmedCommands = []
        for c in pending where !c.taken(self) { c.notTaken(self) }
    }

    /// The plan card's Start Here: useStartHere's appendStartHereBoundary with the plan as the
    /// summary and the plan file kept (`deletePlanFile` left out, as ProposePlanToolCall does).
    func startHere(plan: ToolCall, planFile: String?) async throws {
        guard caughtUp else { throw APIError.rejected(Self.transcriptLoading) }
        let r = try await call("workspace/replaceChatHistory", [
            "workspaceId": .string(workspaceId), "summaryMessage": Self.startHereMessage(plan: plan, planFile: planFile),
            "mode": "append-compaction-boundary",
        ])
        if r["success"]?.bool == false { throw APIError.rejected(r["error"]?.string ?? "Start Here failed") }
    }

    /// The web's Start Here summary (ProposePlanToolCall startHereContent) as an assistant row,
    /// built from the latest plan's file content as the web card reads it.
    static func startHereMessage(plan: ToolCall, planFile: String?) -> JSONValue {
        let path = plan.output?["planPath"]?.string
        let content = planFile ?? plan.output?["planContent"]?.string ?? plan.input["plan"]?.string
            ?? path.map { "*Plan saved to \($0)*" } ?? ""
        let heading = content.components(separatedBy: "\n").first { $0.hasPrefix("#") && $0.dropFirst().first?.isWhitespace == true }
        let title = heading.map { String($0.dropFirst()).trimmingCharacters(in: .whitespaces) }
            ?? (planFile == nil ? plan.input["title"]?.string : nil)
            ?? path.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "Plan"
        let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
        let note = !trimmed.isEmpty && !trimmed.hasPrefix("*Plan saved to ")
            ? "\n\nNote: This chat already contains the full plan; no need to re-open the plan file."
            : trimmed.hasPrefix("*Plan saved to ")
                ? "\n\nNote: This chat only includes a placeholder. Read the plan file below for the full plan."
                : ""
        let pathNote = path.map { "\n\n---\n\n*Plan file preserved at:* `\($0)`" } ?? ""
        let id = "start-here-\(Int(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.prefix(9).lowercased())"
        return [
            "id": .string(id), "role": "assistant",
            "parts": [["type": "text", "state": "done", "text": .string("# \(title)\n\n\(content)\(note)\(pathNote)")]],
            "metadata": ["timestamp": .number(Date().timeIntervalSince1970 * 1000), "compacted": "user", "agentId": "plan"],
        ]
    }
}
