import Foundation
import Testing
@testable import Xum

@MainActor
struct WorkspaceTimelineTests {
    // MARK: - Formatting, classification, grouping, collapsing, dedupe

    @Test func presentationAndCategoriesMatchWeb() {
        let user = TimelineEvent(
            id: "e1", seq: 1, ts: 1_700_000_000_000, kind: "turn.user",
            source: TimelineSource(system: "chat", key: "k1"),
            anchor: nil, epoch: nil, status: nil,
            data: TimelineEventData(digest: "Summarize the timeline")
        )
        #expect(TimelinePresentation.effectiveKind(user) == "turn.user")
        #expect(TimelinePresentation.presentation(for: "turn.user").label == "User prompt")
        #expect(TimelinePresentation.categories(for: user) == [.prompts])
        #expect(TimelinePresentation.title(for: user) == "User prompt")
        #expect(TimelinePresentation.detail(for: user) == "Summarize the timeline")

        // A failed non-error event also matches .errors without leaving its own category.
        let failedTask = TimelineEvent(
            id: "e2", seq: 2, ts: 1_700_000_001_000, kind: "task.failed",
            source: TimelineSource(system: "task", key: nil),
            anchor: nil, epoch: nil, status: "failed",
            data: TimelineEventData(reason: "timed out", durationMs: 3250, title: "Explore repo")
        )
        #expect(TimelinePresentation.categories(for: failedTask) == [.subagents, .errors])
        #expect(TimelinePresentation.detail(for: failedTask) == "Explore repo · timed out · 3.3s")

        // Unknown future kinds fall back cleanly.
        let future = TimelineEvent(
            id: "e3", seq: 3, ts: 1_700_000_002_000, kind: "custom.future_event",
            source: TimelineSource(system: "agent", key: nil),
            anchor: nil, epoch: nil, status: nil,
            data: TimelineEventData(description: "Shipped v2", category: "milestone")
        )
        #expect(TimelinePresentation.presentation(for: future.kind).label == "Custom future event")
        #expect(TimelinePresentation.presentation(for: future.kind).category == .context)
        #expect(TimelinePresentation.title(for: future) == "Shipped v2")

        // Legacy turn.synthetic rows recover their kind from the prompt digest.
        let legacyWake = TimelineEvent(
            id: "e4", seq: 4, ts: 1_700_000_003_000, kind: "turn.synthetic",
            source: TimelineSource(system: "chat", key: nil),
            anchor: nil, epoch: nil, status: nil,
            data: TimelineEventData(digest: "A background bash monitor matched output. Build finished")
        )
        #expect(TimelinePresentation.effectiveKind(legacyWake) == "turn.monitor_wake")
        #expect(TimelinePresentation.presentation(for: TimelinePresentation.effectiveKind(legacyWake)).label == "Monitor wake")
    }

    @Test func promptCacheBreakTitleAndFieldsMatchWeb() {
        let breakData = PromptCacheBreakData(
            section: "messages",
            boundary: "turn",
            blockIndex: 4,
            previousBlockCount: 10,
            nextBlockCount: 11,
            previous: PromptCacheBlockData(role: "assistant", type: "tool_use", length: 1200, toolName: "bash"),
            next: nil,
            changedOptions: [
                PromptCacheChangedOption(key: "effort", previous: .string("xhigh"), next: .string("high")),
                PromptCacheChangedOption(key: "serverTools", previous: nil, next: nil),
            ]
        )
        let event = TimelineEvent(
            id: "cb1", seq: 1, ts: 1_700_000_000_000, kind: "cache.prefix_break",
            source: TimelineSource(system: "chat", key: nil),
            anchor: nil, epoch: nil, status: nil,
            data: TimelineEventData(description: "Long redundant line", promptCacheBreak: breakData)
        )
        let view = TimelinePresentation.promptCacheBreakView(for: event)
        #expect(view?.title == "Prompt cache broke in messages")
        #expect(TimelinePresentation.title(for: event) == "Prompt cache broke in messages")
        #expect(view?.position.contains("Turn boundary") == true)
        #expect(view?.position.contains("blocks matched") == true)
        #expect(view?.before.contains("assistant · tool_use · bash") == true)
        #expect(view?.after == "Request ended here")
        #expect(view?.changedOptions == "effort xhigh -> high, serverTools")
    }

    @Test func dedupesSupersededTaskRowsAndPreservesStartAnchor() {
        let startAnchor = TimelineAnchor(historySequence: 5, messageId: "m5", toolCallId: "tc5", taskId: "t1", childWorkspaceId: "c1")
        let created = TimelineEvent(
            id: "1", seq: 1, ts: 1000, kind: "task.created",
            source: TimelineSource(system: "task", key: nil),
            anchor: startAnchor, epoch: nil, status: "started",
            data: TimelineEventData(title: "Subagent (explore) update", digest: "started")
        )
        let dupProgress = TimelineEvent(
            id: "2", seq: 2, ts: 2000, kind: "task.progress",
            source: TimelineSource(system: "task", key: nil),
            anchor: TimelineAnchor(taskId: "t1"), epoch: nil, status: nil,
            data: TimelineEventData(title: "Subagent (explore) report", digest: "done summary")
        )
        let reported = TimelineEvent(
            id: "3", seq: 3, ts: 3000, kind: "task.reported",
            source: TimelineSource(system: "task", key: nil),
            anchor: TimelineAnchor(taskId: "t1", childWorkspaceId: "c1"), epoch: nil, status: "completed",
            data: TimelineEventData(title: nil, digest: "done summary")
        )

        // Input is newest-first.
        let kept = TimelineFeed.dropSupersededTaskRows([reported, dupProgress, created])
        #expect(kept.map(\.id) == ["3"])
        #expect(kept.first?.anchor?.messageId == "m5")
        #expect(kept.first?.anchor?.toolCallId == "tc5")
        #expect(kept.first?.anchor?.historySequence == 5)
        #expect(kept.first?.anchor?.childWorkspaceId == "c1")

        // Emoji / multi-UTF-16-unit strings must match JS UTF-16 slice truncation semantics so
        // an already-truncated mapper progress digest dedupes against TaskService's longer report digest.
        let longEmoji = String(repeating: "🚀abc", count: 40) // 5 UTF-16 units per repeat (200 total)
        let jsTruncated = (longEmoji as NSString).substring(to: 117) + "..."
        let emojiProgress = TimelineEvent(
            id: "ep1", seq: 10, ts: 10_000, kind: "task.progress",
            source: TimelineSource(system: "task", key: nil),
            anchor: TimelineAnchor(taskId: "t-emoji"), epoch: nil, status: nil,
            data: TimelineEventData(digest: jsTruncated)
        )
        let emojiReported = TimelineEvent(
            id: "ep2", seq: 11, ts: 11_000, kind: "task.reported",
            source: TimelineSource(system: "task", key: nil),
            anchor: TimelineAnchor(taskId: "t-emoji"), epoch: nil, status: "completed",
            data: TimelineEventData(digest: longEmoji)
        )
        let emojiKept = TimelineFeed.dropSupersededTaskRows([emojiReported, emojiProgress])
        #expect(emojiKept.map(\.id) == ["ep2"])
        #expect(TimelinePresentation.excerptCovers(longEmoji, jsTruncated))
    }

    @Test func collapsesMachineryRunsAndDropsRedundantAbandonedRetry() {
        func ev(_ id: String, _ seq: Int, _ kind: String, reason: String? = nil) -> TimelineEvent {
            TimelineEvent(
                id: id, seq: seq, ts: Double(seq) * 1000, kind: kind,
                source: TimelineSource(system: "chat", key: nil),
                anchor: nil, epoch: nil, status: nil,
                data: reason.map { TimelineEventData(reason: $0) }
            )
        }

        // Chronological: monitor_wake -> turn.completed -> heartbeat.dispatched -> retry.abandoned(aborted) -> turn.interrupted
        // Newest-first input:
        let newestFirst = [
            ev("5", 5, "turn.interrupted"),
            ev("4", 4, "retry.abandoned", reason: "aborted"),
            ev("3", 3, "heartbeat.dispatched"),
            ev("2", 2, "turn.completed"),
            ev("1", 1, "turn.monitor_wake"),
        ]
        let items = TimelineFeed.collapseConsecutiveEvents(newestFirst)
        #expect(items.count == 2)
        if case .event(let first) = items[0] {
            #expect(first.id == "5")
        } else {
            Issue.record("expected turn.interrupted first")
        }
        if case .collapsed(let run) = items[1] {
            // 3 events in run (heartbeat.dispatched, turn.completed, turn.monitor_wake), 2 counted non-rule events, mixed -> "automatic"
            #expect(run.events.map(\.id) == ["3", "2", "1"])
            #expect(run.countedCount == 2)
            #expect(run.label == "automatic")
        } else {
            Issue.record("expected collapsed machinery run second")
        }
    }

    @Test func groupsByDayWithTodayAndYesterdayLabels() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        let now = cal.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 15, minute: 0))!
        let todayTs = now.timeIntervalSince1970 * 1000
        let yesterdayTs = now.addingTimeInterval(-86_400).timeIntervalSince1970 * 1000
        let olderTs = now.addingTimeInterval(-86_400 * 5).timeIntervalSince1970 * 1000

        func ev(_ id: String, _ seq: Int, _ ts: Double) -> TimelineEvent {
            TimelineEvent(id: id, seq: seq, ts: ts, kind: "turn.user", source: TimelineSource(system: "chat", key: nil))
        }

        let groups = TimelineFeed.groupEventsByDay([ev("3", 3, todayTs), ev("2", 2, yesterdayTs), ev("1", 1, olderTs)], now: now, calendar: cal)
        #expect(groups.map(\.label).prefix(2) == ["Today", "Yesterday"])
        #expect(groups.count == 3)
        #expect(groups[2].label != "Today" && groups[2].label != "Yesterday")
    }

    // MARK: - Store subscription, live appends, pagination, preview

    @Test func storeSubscribesMergesLiveAppendsPaginatesAndLoadsPreview() async throws {
        nonisolated final class FakeTimelineServer: @unchecked Sendable {
            private let lock = NSLock()
            var streamContinuation: AsyncThrowingStream<Data, Error>.Continuation?
            var listCalls: [Int?] = []
            var previewBodies: [JSONValue] = []

            func sseFrame(_ json: JSONValue) -> Data {
                let data = try! JSONSerialization.data(withJSONObject: json.rawObject)
                return Data("data: ".utf8) + data + Data("\n\n".utf8)
            }

            func emit(_ json: JSONValue) {
                lock.withLock { streamContinuation }?.yield(sseFrame(json))
            }

            func open(_ req: URLRequest) async throws -> (AsyncThrowingStream<Data, Error>, URLResponse) {
                let (stream, cont) = AsyncThrowingStream<Data, Error>.makeStream()
                lock.withLock { streamContinuation = cont }
                let snap: JSONValue = [
                    "type": "snapshot",
                    "events": [
                        ["v": 1, "seq": 4, "id": "e4", "ts": 4000, "kind": "turn.completed", "source": ["system": "chat"], "status": "completed", "anchor": ["historySequence": 3, "messageId": "m3"], "data": ["model": "anthropic:claude-sonnet-4-5"]],
                        ["v": 1, "seq": 3, "id": "e3", "ts": 3000, "kind": "turn.user", "source": ["system": "chat"], "anchor": ["historySequence": 2, "messageId": "m2"], "data": ["digest": "Second turn"]],
                    ],
                    "nextCursor": 3,
                    "hasOlder": true,
                ]
                cont.yield(sseFrame(snap))
                let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!
                return (stream, resp)
            }

            func send(_ req: URLRequest) async throws -> (Data, URLResponse) {
                let path = req.url?.path() ?? ""
                let body = req.httpBody.flatMap(JSONValue.parse) ?? [:]
                let reply: JSONValue
                if path.hasSuffix("workspace/timeline/list") {
                    lock.withLock { listCalls.append(body["cursor"]?.int) }
                    reply = [
                        "events": [
                            ["v": 1, "seq": 2, "id": "e2", "ts": 2000, "kind": "turn.completed", "source": ["system": "chat"], "status": "completed"],
                            ["v": 1, "seq": 1, "id": "e1", "ts": 1000, "kind": "turn.user", "source": ["system": "chat"], "data": ["digest": "First turn"]],
                        ],
                        "nextCursor": .null,
                        "hasOlder": false,
                    ]
                } else if path.hasSuffix("workspace/timeline/preview") {
                    lock.withLock { previewBodies.append(body) }
                    reply = ["role": "user", "textExcerpt": "Second turn full text"]
                } else {
                    reply = [:]
                }
                let data = try JSONSerialization.data(withJSONObject: reply.rawObject)
                return (data, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
        }

        let server = FakeTimelineServer()
        let client = APIClient(
            baseURL: URL(string: "http://127.0.0.1:9/")!,
            credential: nil,
            transport: HTTPTransport(stream: { try await server.open($0) }, send: { try await server.send($0) })
        )
        let store = WorkspaceInfoStore(workspaceId: "ws1", client: client)

        let follow = Task { await store.followTimeline() }
        defer { follow.cancel() }

        await demoWait { store.timelineInitialized }
        #expect(store.timelineEvents.map(\.seq) == [4, 3])
        #expect(store.timelineHasOlder == true)

        // Live append arrives newest-first and merges without duplicates.
        server.emit([
            "type": "appended",
            "events": [
                ["v": 1, "seq": 5, "id": "e5", "ts": 5000, "kind": "agent.event", "source": ["system": "agent"], "status": "completed", "data": ["description": "Shipped timeline", "category": "milestone"]],
            ],
        ])
        await demoWait { store.timelineEvents.first?.seq == 5 }
        #expect(store.timelineEvents.map(\.seq) == [5, 4, 3])

        // Paginate older events via cursor 3.
        await store.loadOlderTimeline()
        #expect(server.listCalls == [3])
        #expect(store.timelineEvents.map(\.seq) == [5, 4, 3, 2, 1])
        #expect(store.timelineHasOlder == false)

        // Re-subscribing (e.g. closing and reopening the Timeline sheet) sends a fresh head snapshot
        // [4, 3] with hasOlder=true; previously paged older events and hasOlder=false must survive.
        follow.cancel()
        let follow2 = Task { await store.followTimeline() }
        defer { follow2.cancel() }
        try await Task.sleep(for: .milliseconds(80))
        #expect(store.timelineEvents.map(\.seq) == [5, 4, 3, 2, 1])
        #expect(store.timelineHasOlder == false)

        // Preview fetches anchor excerpt.
        let anchor = try #require(store.timelineEvents.first(where: { $0.id == "e3" })?.anchor)
        let preview = try await store.loadTimelinePreview(anchor: anchor)
        #expect(preview == TimelinePreview(role: "user", textExcerpt: "Second turn full text"))
        #expect(server.previewBodies.first?["messageId"]?.string == "m2")
    }

    @Test func demoServerServesTimelineRoutes() async throws {
        let demo = DemoServer(pace: .instant)
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
        let store = WorkspaceInfoStore(workspaceId: "4b1e9a70c2", client: client)

        let follow = Task { await store.followTimeline() }
        defer { follow.cancel() }

        await demoWait { store.timelineInitialized }
        #expect(!store.timelineEvents.isEmpty)
        #expect(store.timelineEvents.first?.seq ?? 0 >= store.timelineEvents.last?.seq ?? 0)
        #expect(store.timelineError == nil)

        // Preview works for an anchored event in the demo server.
        if let anchor = store.timelineEvents.compactMap(\.anchor).first {
            let preview = try await store.loadTimelinePreview(anchor: anchor)
            #expect(preview != nil)
        }
    }

    @Test func timelineErrorAndPaginationFailureStates() async throws {
        nonisolated final class FailingTimelineServer: @unchecked Sendable {
            private let lock = NSLock()
            var failStream = true
            var failList = true

            func sseFrame(_ json: JSONValue) -> Data {
                let data = try! JSONSerialization.data(withJSONObject: json.rawObject)
                return Data("data: ".utf8) + data + Data("\n\n".utf8)
            }

            func open(_ req: URLRequest) async throws -> (AsyncThrowingStream<Data, Error>, URLResponse) {
                let shouldFail = lock.withLock { failStream }
                if shouldFail {
                    throw APIError.transport("offline")
                }
                let (stream, cont) = AsyncThrowingStream<Data, Error>.makeStream()
                let snap: JSONValue = [
                    "type": "snapshot",
                    "events": [
                        ["v": 1, "seq": 2, "id": "e2", "ts": 2000, "kind": "turn.user", "source": ["system": "chat"], "data": ["digest": "Hello"]],
                    ],
                    "nextCursor": 2,
                    "hasOlder": true,
                ]
                cont.yield(sseFrame(snap))
                return (stream, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!)
            }

            func send(_ req: URLRequest) async throws -> (Data, URLResponse) {
                if lock.withLock({ failList }) {
                    throw APIError.transport("page timeout")
                }
                let reply: JSONValue = ["events": [], "nextCursor": .null, "hasOlder": false]
                let data = try JSONSerialization.data(withJSONObject: reply.rawObject)
                return (data, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
        }

        let server = FailingTimelineServer()
        let client = APIClient(
            baseURL: URL(string: "http://127.0.0.1:9/")!,
            credential: nil,
            transport: HTTPTransport(stream: { try await server.open($0) }, send: { try await server.send($0) })
        )
        let store = WorkspaceInfoStore(workspaceId: "ws-err", client: client)

        // Subscription error initializes and records .subscription error.
        await store.followTimeline()
        #expect(store.timelineInitialized)
        #expect(store.timelineError == "offline")
        #expect(store.timelineErrorKind == .subscription)

        // Reconnect succeeds and clears error.
        server.failStream = false
        let follow = Task { await store.followTimeline() }
        defer { follow.cancel() }
        await demoWait { store.timelineEvents.count == 1 && store.timelineError == nil }
        #expect(store.timelineEvents.count == 1)
        #expect(store.timelineError == nil)

        // Pagination error records .pagination error and keeps events.
        await store.loadOlderTimeline()
        #expect(store.timelineError == "page timeout")
        #expect(store.timelineErrorKind == .pagination)
        #expect(store.timelineHasOlder == true)
    }

    @Test func loadAnchorMessageFindsACallAmongTheEarlierStepsOfALoadedTurn() async throws {
        func turn(_ calls: ClosedRange<Int>, through: String?) -> ChatMessage {
            var m = ChatMessage(id: "a1", role: .assistant, parts: calls.map { .tool(ToolCall(id: "t\($0)", name: "bash", input: .null, state: .done)) })
            m.earlier = through.map { EarlierSteps(through: $0, count: 1, steps: 1, hasText: false, calls: []) }
            return m
        }
        var pages = [turn(1...9, through: nil), turn(4...9, through: "t3")]
        var shown = turn(7...9, through: "t6")
        let result = await ChatView.loadAnchorMessage(
            TimelineAnchor(messageId: "a1", toolCallId: "t2"),
            messages: { [shown] }, hasOlder: { true },
            loadOlder: { Issue.record("the call is in a loaded turn, not in an older page") },
            loadEarlier: { _ in
                shown = pages.removeLast()
                return true
            },
            isCancelled: { false }
        )
        guard case .found(let message) = result else { Issue.record("not found: \(result)"); return }
        #expect(message.id == "a1")
        #expect(pages.isEmpty)
    }

    /// Older pages are cut as well.
    @Test func loadAnchorMessageLooksInTheEarlierStepsOfATurnFromAnOlderPage() async throws {
        func tool(_ id: String) -> ChatPart { .tool(ToolCall(id: id, name: "bash", input: .null, state: .done)) }
        var shown = [ChatMessage(id: "a9", role: .assistant, parts: [tool("t9")])]
        let result = await ChatView.loadAnchorMessage(
            TimelineAnchor(messageId: "a1", toolCallId: "t1"),
            messages: { shown }, hasOlder: { shown.count == 1 },
            loadOlder: {
                var old = ChatMessage(id: "a1", role: .assistant, parts: [tool("t2")])
                old.earlier = EarlierSteps(through: "t1", count: 1, steps: 1, hasText: false, calls: [])
                shown.insert(old, at: 0)
            },
            loadEarlier: { id in
                #expect(id == "a1")
                shown[0].parts.insert(tool("t1"), at: 0)
                shown[0].earlier = nil
                return true
            },
            isCancelled: { false }
        )
        guard case .found(let message) = result else { Issue.record("not found: \(result)"); return }
        #expect(message.id == "a1")
    }

    @Test func loadAnchorMessageStopsWhenCancelledMidPagination() async throws {
        var loadedPages = 0
        var cancelled = false
        var loadedMessages: [ChatMessage] = [
            ChatMessage(id: "m10", role: .assistant, parts: [.text(id: "t10", "latest")], historySequence: 10),
        ]

        let result = await ChatView.loadAnchorMessage(
            TimelineAnchor(messageId: "m1"),
            messages: { loadedMessages },
            hasOlder: { loadedPages < 5 },
            loadOlder: {
                loadedPages += 1
                loadedMessages.insert(
                    ChatMessage(id: "m\(10 - loadedPages)", role: .assistant, parts: [.text(id: "t\(loadedPages)", "page \(loadedPages)")], historySequence: 10 - loadedPages),
                    at: 0
                )
                // Reader drags the transcript during page 2 load.
                if loadedPages == 2 { cancelled = true }
            },
            isCancelled: { cancelled }
        )

        #expect(loadedPages == 2)
        if case .stopped(.cancelled) = result {
            // expected
        } else {
            Issue.record("expected .cancelled when user drags mid-pagination, got \(result)")
        }
    }

    @Test func loadAnchorMessageResolvesFoldedPeerTriggerToPayloadCard() async throws {
        let payload = ChatMessage(
            id: "payload-1",
            role: .assistant,
            parts: [.text(id: "p1", "from sibling")],
            historySequence: 1,
            special: .peerMessage(PeerMessage(fromWorkspaceId: "ws-peer", fromTitle: "Peer", message: "hello"))
        )
        let trigger = ChatMessage(
            id: "trigger-1",
            role: .user,
            parts: [.text(id: "t1", "peer notification")],
            historySequence: 2,
            special: .machine(MachineRow(
                kind: .peerTrigger,
                summary: "Agent message notification",
                content: "peer notification",
                peerPayloadKey: "payload-1\nws-peer"
            ))
        )
        let messages = [payload, trigger]
        let renderedIDs = SpecialMessage.foldingPeerTriggers(messages).map(\.id)
        #expect(renderedIDs == ["payload-1"])

        let result = await ChatView.loadAnchorMessage(
            TimelineAnchor(historySequence: 2, messageId: "trigger-1"),
            messages: { messages },
            hasOlder: { false },
            loadOlder: {},
            isCancelled: { false }
        )

        if case .found(let resolved) = result {
            #expect(resolved.id == "payload-1")
            #expect(renderedIDs.contains(resolved.id))
        } else {
            Issue.record("expected folded peer trigger to resolve to rendered payload card, got \(result)")
        }

        // Empty unrendered assistant message returns .notFound rather than queuing a non-existent row.
        let emptyAssistant = ChatMessage(id: "empty-1", role: .assistant, parts: [], historySequence: 3)
        let emptyResult = await ChatView.loadAnchorMessage(
            TimelineAnchor(messageId: "empty-1"),
            messages: { [emptyAssistant] },
            hasOlder: { false },
            loadOlder: {},
            isCancelled: { false }
        )
        if case .stopped(.notFound) = emptyResult {
            // expected
        } else {
            Issue.record("expected empty unrendered assistant message to return .notFound, got \(emptyResult)")
        }
    }
}

private extension JSONValue {
    nonisolated var rawObject: Any {
        switch self {
        case .null: NSNull()
        case .bool(let b): b
        case .number(let n): n
        case .string(let s): s
        case .array(let a): a.map(\.rawObject)
        case .object(let o): o.mapValues(\.rawObject)
        }
    }
}
