import Foundation

extension ServerAddress {
    /// The demo's reserved address. `.invalid` never resolves (RFC 6761), and a record with this
    /// host is never sent to the network at all (`ServerStore.client(for:)`).
    static let demo = ServerAddress(url: URL(string: "https://\(DemoServer.host)/")!)
}

extension ServerRecord {
    /// Only the record `AppModel.enterDemo` saves: the demo address and nothing else. A server
    /// cannot become the demo by reporting the reserved host, because `ServerStore.addAddress`
    /// refuses it, and a record mixing it with a real address is never the demo.
    var isDemo: Bool { !addresses.isEmpty && addresses.allSatisfy { $0.url.host() == DemoServer.host } }
}

/// The server behind the demo: answers the app's REST and SSE requests in process, from
/// `DemoFixtures` plus what this session changed. It opens no connection and keeps nothing on
/// disk, so the rest of the app runs unchanged against it.
actor DemoServer {
    nonisolated static let host = "demo.xum.invalid"
    nonisolated static let name = "Demo"
    /// What a request the demo does not serve fails with.
    nonisolated static let unavailableMessage = "Not available in the demo."

    nonisolated static func nowMs() -> Double { (Date().timeIntervalSince1970 * 1000).rounded() }

    /// The waits between a scripted turn's frames.
    nonisolated struct Pace: Sendable {
        var frame: Duration = .milliseconds(35)
        var step: Duration = .milliseconds(500)
    }

    nonisolated enum Reply: Sendable {
        case ok(JSONValue)
        /// An oRPC error: the status and the body the server's handlers answer with.
        case error(status: Int, code: String, message: String)

        static let unavailable = Reply.error(status: 501, code: "NOT_IMPLEMENTED", message: DemoServer.unavailableMessage)
        static let badRequest = Reply.error(status: 400, code: "BAD_REQUEST", message: "Input validation failed")
        static func success(_ data: JSONValue? = nil) -> Reply { .ok(data.map { ["success": true, "data": $0] } ?? ["success": true]) }
        static func failure(_ error: JSONValue) -> Reply { .ok(["success": false, "error": error]) }
    }

    nonisolated enum Channel: Hashable, Sendable {
        case metadata, activity, drafts, config
        case chat(String)
        case stats(String)
        case timeline(String)
        case workflows(String)
        case backgroundBashes(String)
        case watchers(String)
        case reviewState(String)
    }

    /// One open event stream.
    nonisolated struct Subscriber: Sendable {
        let emit: @Sendable (JSONValue?) -> Void
        let finish: @Sendable () -> Void
    }

    let pace: Pace
    var state: DemoState
    private var loaded = false
    private var subscribers: [Channel: [UUID: Subscriber]] = [:]

    init(pace: Pace = Pace()) {
        self.pace = pace
        state = DemoState(fixtures: DemoFixtures())
    }

    /// The transport the demo record's probes and clients use.
    @MainActor var transport: HTTPTransport {
        HTTPTransport(stream: { [self] in await open($0) }) { [self] in await respond($0) }
    }

    /// Leaving the demo drops what the session changed; open streams end.
    func reset() {
        endTurns()
        subscribers.values.flatMap(\.values).forEach { $0.finish() }
        subscribers = [:]
        state = DemoState(fixtures: DemoFixtures())
        loaded = false
    }

    private func load() {
        guard !loaded else { return }
        loaded = true
        state = DemoState(fixtures: DemoFixtures.load())
    }

    // MARK: - HTTP

    func respond(_ request: URLRequest) async -> (Data, URLResponse) {
        load()
        let path = request.url?.path() ?? ""
        if request.httpMethod != "POST" {
            // "Login with Coder" starts with a GET that answers a URL to open: refused here.
            if path.hasSuffix("/auth/coder/start") { return Self.json(["error": .string(Self.unavailableMessage)], request, status: 501) }
            guard path.hasSuffix("/version") else { return Self.notFound(request) }
            return Self.json(state.fixtures.version, request)
        }
        guard let (procedure, body) = Self.procedure(of: request) else { return Self.notFound(request) }
        switch await reply(procedure, body) {
        case .ok(let value):
            return Self.json(value, request)
        case .error(let status, let code, let message):
            return Self.json(["defined": false, "inferable": false, "code": .string(code), "message": .string(message)], request, status: status)
        }
    }

    func open(_ request: URLRequest) -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        load()
        if let (procedure, body) = Self.procedure(of: request), procedure == "projects/clone" {
            return (clone(body), Self.response(request, status: 200, contentType: "text/event-stream"))
        }
        if let (procedure, body) = Self.procedure(of: request), procedure == "workspace/readWaits" {
            return (waits(body), Self.response(request, status: 200, contentType: "text/event-stream"))
        }
        guard let (procedure, body) = Self.procedure(of: request), let channel = channel(procedure, body) else {
            return (AsyncThrowingStream { $0.finish() }, Self.response(request, status: 501, contentType: "application/json"))
        }
        let id = UUID()
        let (stream, continuation) = AsyncThrowingStream<Data, Error>.makeStream()
        continuation.yield(Data(": \n\n".utf8))
        let subscriber = Subscriber(emit: { continuation.yield(Self.frame($0)) }, finish: { continuation.finish() })
        // The opening events and the registration are one step, so no event falls between them.
        for event in opening(channel) { subscriber.emit(event) }
        subscribers[channel, default: [:]][id] = subscriber
        continuation.onTermination = { [weak self] _ in Task { await self?.unsubscribe(channel, id) } }
        return (stream, Self.response(request, status: 200, contentType: "text/event-stream"))
    }

    private func unsubscribe(_ channel: Channel, _ id: UUID) {
        subscribers[channel]?[id] = nil
    }

    func publish(_ channel: Channel, _ event: JSONValue?) {
        subscribers[channel]?.values.forEach { $0.emit(event) }
    }

    private func channel(_ procedure: String, _ body: JSONValue?) -> Channel? {
        switch procedure {
        case "workspace/onMetadata": .metadata
        case "workspace/activity/subscribe": .activity
        case "drafts/subscribe": .drafts
        case "config/onConfigChanged": .config
        case "workspace/onChat": known(body).map(Channel.chat)
        case "workspace/stats/subscribe": known(body).map(Channel.stats)
        case "workspace/timeline/subscribe": known(body).map(Channel.timeline)
        case "workflows/subscribe": known(body).map(Channel.workflows)
        case "workspace/backgroundBashes/subscribe": known(body).map(Channel.backgroundBashes)
        case "workspace/watchers/subscribe": known(body).map(Channel.watchers)
        case "workspace/reviewState/subscribe": known(body).map(Channel.reviewState)
        default: nil
        }
    }

    private func known(_ body: JSONValue?) -> String? {
        body?["workspaceId"]?.string.flatMap { state.workspace($0) == nil ? nil : $0 }
    }

    /// What a new subscription starts with, as the server's handlers send it.
    private func opening(_ channel: Channel) -> [JSONValue?] {
        switch channel {
        case .metadata: [["type": "snapshot", "workspaces": .array(state.activeWorkspaces)]]
        case .drafts: [["type": "snapshot", "drafts": .array(state.drafts.keys.sorted().map { state.draftSummary($0) })]]
        case .activity, .config: []
        case .chat(let id): chatReplay(id)
        case .stats(let id): [state.stats(id)]
        case .timeline(let id): [state.timelineSnapshot(id)]
        case .workflows(let id): [["type": "snapshot", "runs": .array(state.checkoutRun(id).map { [$0] } ?? [])]]
        case .backgroundBashes(let id): [state.buildProcesses(id)]
        case .watchers(let id): [state.watcherList(id)]
        // The real server opens with the snapshot, empty sections included, so a send never
        // waits for notes that cannot load (#8623).
        case .reviewState(let id): [state.reviewStateEvent(id)]
        }
    }

    private func reply(_ procedure: String, _ body: JSONValue?) async -> Reply {
        switch procedure {
        case "projects/list": return .ok(state.projectList())
        case "workspace/list": return .ok(.array(body?["archived"]?.bool == true ? state.archivedWorkspaces : state.activeWorkspaces))
        case "workspace/activity/list": return .ok(.object(state.activity))
        case "workflows/interrupt", "workflows/resume":
            return updateCheckoutRun(body, resume: procedure == "workflows/resume")
        case "workspace/backgroundBashes/getOutput", "workspace/backgroundBashes/terminate":
            return buildMonitor(body, terminate: procedure == "workspace/backgroundBashes/terminate")
        case "config/getConfig": return .ok(state.config)
        case "providers/getConfig": return .ok(state.providers)
        case "agents/list": return .ok(state.fixtures.agents)
        case "agentSkills/list": return .ok(state.fixtures.skills)
        case "workspace/plugins/slashCommands/list": return .ok(state.fixtures.pluginSlashCommands)
        case "workspace/getSendStatus": return getSendStatus(body)
        case "workspace/sendMessage": return await sendMessage(body)
        case "workspace/interruptStream": return await interruptStream(body)
        case "workspace/answerAskUserQuestion":
            return answer("question", body) { "Failed to answer ask_user_question: No pending ask_user_question entries for workspaceId=\($0)" }
        case "workspace/answerSandboxApproval":
            return answer("approval", body) { _ in "No sandbox approval is pending for this tool call" }
        // A question's answer also asks for these two; the demo's turn is still running, so
        // there is nothing to resume.
        case "workspace/setAutoRetryEnabled": return .success(["previousEnabled": true, "enabled": body?["enabled"] ?? true])
        case "workspace/setActiveTurnServiceTier":
            guard let id = body?["workspaceId"]?.string, let tier = body?["serviceTier"]?.string else { return .badRequest }
            // Only a running turn accepts a nudge; the next send carries the pick either way.
            return .success(["accepted": .bool(state.turns[id] != nil)])
        case "workspace/setActiveTurnThinkingLevel":
            guard let id = body?["workspaceId"]?.string, body?["thinkingLevel"]?.string != nil else { return .badRequest }
            // Only a running turn accepts a nudge; the next send carries the pick either way.
            return .success(["accepted": .bool(state.turns[id] != nil)])
        case "workspace/resumeStream": return .success(["started": false])
        case "drafts/get": return draftScope(body).map { .ok(state.draftView($0)) } ?? .badRequest
        case "drafts/getCreation": return creationDraft(body).map { record in record.map { .ok($0) } ?? .ok(.null) } ?? .badRequest
        case "drafts/updateCreation": return creationDraftUpdate(body)
        case "drafts/deleteCreation": return creationDraftDelete(body)
        case "drafts/update": return draftUpdate(body)
        case "drafts/beginSend": return draftBeginSend(body)
        case "drafts/setSendReceiver": return draftSetSendReceiver(body)
        case "drafts/resolveSends": return draftResolveSends(body)
        case "workspace/reviewState/update": return reviewStateUpdate(body)
        default: return workspaceReply(procedure, body) ?? projectsReply(procedure, body) ?? goalReply(procedure, body) ?? settingsReply(procedure, body) ?? state.reads[procedure].map(Reply.ok) ?? .unavailable
        }
    }

    // MARK: - Chat

    /// A full `onChat` replay: the lifecycle, the history rows, a running turn's stream so far,
    /// the queue, then `caught-up`.
    private func chatReplay(_ id: String) -> [JSONValue?] {
        var events: [JSONValue?] = [state.lifecycles[id] ?? state.lifecycle(id)]
        events += (state.histories[id] ?? []).map { $0.setting("type", "message") }
        events += turnReplay(id)
        events.append(state.queuedMessageChanged(id))
        events.append(["type": "caught-up", "replay": "full", "historyReplayStatus": "complete", "hasOlderHistory": false])
        return events
    }

    /// `workspace.readWaits`: each known chat's replay, then the end.
    private func waits(_ body: JSONValue?) -> AsyncThrowingStream<Data, Error> {
        let known = (body?["workspaceIds"]?.array ?? []).compactMap(\.string).filter { state.workspace($0) != nil }
        let frames = known.map { id in
            Self.frame(["type": "replay", "workspaceId": .string(id), "events": .array(chatReplay(id).compactMap { $0 })])
        }
        return AsyncThrowingStream { continuation in
            frames.forEach { continuation.yield($0) }
            continuation.finish()
        }
    }

    /// `workspace.getSendStatus`: accepted once a history row carries the id, refused for good
    /// once this receiver said so.
    private func getSendStatus(_ body: JSONValue?) -> Reply {
        guard let id = body?["workspaceId"]?.string else { return .badRequest }
        guard state.workspace(id) != nil else { return .failure(.string("Workspace \(id) not found")) }
        let asked = body?["receiverId"]?.string
        let isReceiver = asked == nil || asked == state.receiverId
        let statuses = (body?["sendIds"]?.array ?? []).compactMap(\.string).map { sendId -> JSONValue in
            ["sendId": .string(sendId), "status": .string(state.sendStatus(id, sendId, isReceiver: isReceiver))]
        }
        return .success(["receiverId": .string(state.receiverId), "statuses": .array(statuses)])
    }

    // MARK: - Drafts

    private func draftScope(_ body: JSONValue?) -> String? {
        guard body?["scope"]?["kind"]?.string == "workspace" else { return nil }
        return body?["scope"]?["workspaceId"]?.string
    }

    /// The creation scope's stored record, nil when the scope is not one.
    private func creationDraft(_ body: JSONValue?) -> JSONValue?? {
        guard body?["scope"]?["kind"]?.string == "creation", let id = body?["scope"]?["draftId"]?.string else { return nil }
        return state.creationDrafts[id].map { .some($0) } ?? .some(nil)
    }

    /// `drafts.updateCreation`: a record's create (its content fields absent) or a partial
    /// merge of the fields it carries, answered with the summary and the record without them.
    /// A refusal covers the schema's required fields, a draftId that does not match the scope,
    /// and an unknown mediaType, as the server's CreationDraftRejectedError does.
    private func creationDraftUpdate(_ body: JSONValue?) -> Reply {
        guard body?["scope"]?["kind"]?.string == "creation", let id = body?["scope"]?["draftId"]?.string else { return .badRequest }
        let exists = state.creationDrafts[id] != nil
        let creates = !exists
        if creates {
            // The schema's projectPath is z.string().min(1): a create without one is refused.
            guard let pp = body?["projectPath"]?.string, !pp.isEmpty else {
                return .error(status: 400, code: "BAD_REQUEST", message: "Creation draft refused: projectPath is missing")
            }
            for key in ["createdAt", "manualName", "ai", "intent", "auto", "execution"] {
                guard body?[key] != nil else { return .error(status: 400, code: "BAD_REQUEST", message: "Creation draft refused: \(key) is missing") }
            }
        }
        for part in body?["attachments"]?.array ?? [] {
            let kind = part["kind"]?.string
            let ok = kind == "provider" && part["url"]?.string != nil
                || kind == "staged" && part["stagedPath"]?.string != nil
                || kind == "pending-file" && (part["dataBase64"]?.string != nil || part["uploadId"]?.string != nil)
            guard ok, part["mediaType"]?.string != nil else {
                return .error(status: 400, code: "BAD_REQUEST", message: "Creation draft refused: an attachment's shape or mediaType is not one the schema allows")
            }
        }
        var record: [String: JSONValue] = state.creationDrafts[id]?.object ?? [:]
        for (key, value) in body?.object ?? [:] {
            guard key != "scope", !(creates && key == "id") else { continue }
            record[key] = value
        }
        if let text = record["text"]?.string, text.isEmpty { record.removeValue(forKey: "text") }
        else if record["text"]?.string == nil { record["text"] = .string("") }
        record["id"] = .string(id)
        if record["createdAt"]?.double == nil { record["createdAt"] = .number(DemoServer.nowMs()) }
        let stored = JSONValue.object(record)
        state.creationDrafts[id] = stored
        return .ok(Self.creationDraftWriteOutput(id, stored))
    }

    /// `drafts.deleteCreation`: a first request removes whatever the record holds; a retry
    /// conditioned on `ifStored` is a no-op success unless the record still matches, so it
    /// cannot remove what another client saved since.
    private func creationDraftDelete(_ body: JSONValue?) -> Reply {
        guard body?["scope"]?["kind"]?.string == "creation", let id = body?["scope"]?["draftId"]?.string else { return .badRequest }
        if let ifStored = body?["ifStored"], let record = state.creationDrafts[id], record != ifStored { return .success() }
        state.creationDrafts[id] = nil
        return .success()
    }

    /// CreationDraftUpdateOutput: the summary fields and the record with the content fields
    /// (`CREATION_DRAFT_CONTENT_FIELDS`) left out.
    static func creationDraftWriteOutput(_ id: String, _ record: JSONValue) -> JSONValue {
        let preview = record["text"]?.string ?? ""
        var summary: [String: JSONValue] = [
            "draftId": .string(id),
            "projectPath": record["projectPath"] ?? .null,
            "subProjectPath": record["subProjectPath"] ?? .null,
            "createdAt": record["createdAt"] ?? .number(DemoServer.nowMs()),
            "manualName": record["manualName"] ?? .string(""),
            "preview": .string(String(preview.prefix(200)).replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")),
        ]
        for key in ["ai", "intent", "auto", "execution"] { summary[key] = record[key] ?? [:] }
        var stripped = record.object ?? [:]
        for key in ["text", "attachments"] { stripped[key] = nil }
        return .object(["summary": .object(summary), "record": .object(stripped)])
    }

    private func persist(_ id: String, _ draft: DemoDraft) -> Double {
        let revision = state.store(id, draft)
        if draft.isEmpty {
            publish(.drafts, ["type": "deleted", "scope": DemoState.scope(id), "revision": .number(revision)])
        } else {
            publish(.drafts, state.draftSummary(id).setting("type", "changed"))
        }
        return revision
    }

    private func draftUpdate(_ body: JSONValue?) -> Reply {
        guard let id = draftScope(body) else { return .badRequest }
        var draft = state.drafts[id] ?? DemoDraft()
        // A write for a workspace that is gone is skipped, as on the server.
        guard state.workspace(id) != nil else { return .ok(state.draftWriteOutput(id)) }
        if let text = body?["text"]?.string { draft.text = text }
        if let attachments = body?["attachments"]?.array {
            let retained = draft.retainedAttachmentIds
            draft.attachments = draft.attachments.filter { retained.contains($0["id"]?.string ?? "") }
                + attachments.filter { !retained.contains($0["id"]?.string ?? "") }
        }
        _ = persist(id, draft)
        return .ok(state.draftWriteOutput(id))
    }

    /// `drafts.beginSend`: the sent text leaves the visible draft and the send is recorded,
    /// once per send id.
    private func draftBeginSend(_ body: JSONValue?) -> Reply {
        guard let id = draftScope(body), let send = body?["pendingSend"], let sendId = send["sendId"]?.string else { return .badRequest }
        guard state.workspace(id) != nil else {
            return .error(status: 500, code: "INTERNAL_SERVER_ERROR", message: "Draft write refused: workspace \(id) is not registered")
        }
        var draft = state.drafts[id] ?? DemoDraft()
        if let i = draft.pendingSends.firstIndex(where: { $0["sendId"]?.string == sendId }) {
            if draft.pendingSends[i]["receiverId"] != send["receiverId"] {
                draft.pendingSends[i] = send
                _ = persist(id, draft)
            }
            return .ok(state.draftWriteOutput(id))
        }
        let visible = body?["text"]?.string ?? draft.text
        let sent = send["text"]?.string ?? ""
        switch body?["localTake"]?["kind"]?.string {
        case "typed-after" where visible.hasPrefix(sent): draft.text = String(visible.dropFirst(sent.count))
        case "edited": draft.text = visible
        default: draft.text = ComposerDraft.removeSentText(visible, sent)
        }
        let taken = Set((send["attachmentIds"]?.array ?? []).compactMap(\.string))
        for payload in body?["attachments"]?.array ?? [] {
            guard let attachmentId = payload["id"]?.string, taken.contains(attachmentId) else { continue }
            if let i = draft.attachments.firstIndex(where: { $0["id"]?.string == attachmentId }) {
                draft.attachments[i] = payload
            } else {
                draft.attachments.append(payload)
            }
        }
        draft.pendingSends.append(send)
        _ = persist(id, draft)
        return .ok(state.draftWriteOutput(id))
    }

    private func draftSetSendReceiver(_ body: JSONValue?) -> Reply {
        guard let id = draftScope(body), let sendId = body?["sendId"]?.string, let receiver = body?["receiverId"] else { return .badRequest }
        guard var draft = state.drafts[id], let i = draft.pendingSends.firstIndex(where: { $0["sendId"]?.string == sendId }) else {
            return .ok(["revision": .number(state.revision(id)), "present": false])
        }
        guard draft.pendingSends[i]["receiverId"] != receiver else { return .ok(["revision": .number(state.revision(id)), "present": true]) }
        draft.pendingSends[i] = draft.pendingSends[i].setting("receiverId", receiver)
        return .ok(["revision": .number(persist(id, draft)), "present": true])
    }

    /// `drafts.resolveSends`: asks the receiver about each pending send and applies the final
    /// answers. Accepted drops the send; not accepted shows its text again.
    private func draftResolveSends(_ body: JSONValue?) -> Reply {
        guard let id = draftScope(body) else { return .badRequest }
        let except = Set((body?["exceptSendIds"]?.array ?? []).compactMap(\.string))
        guard var draft = state.drafts[id], !draft.pendingSends.isEmpty else { return .ok(["statuses": []]) }
        var statuses: [JSONValue] = []
        var kept: [JSONValue] = []
        var restored: [String] = []
        var dropped: Set<String> = []
        for send in draft.pendingSends {
            guard let sendId = send["sendId"]?.string, !except.contains(sendId) else { kept.append(send); continue }
            let status = state.sendStatus(id, sendId, isReceiver: send["receiverId"]?.string == state.receiverId)
            statuses.append(["sendId": .string(sendId), "status": .string(status)])
            switch status {
            case "accepted": dropped.formUnion((send["attachmentIds"]?.array ?? []).compactMap(\.string))
            case "not-accepted": restored.append(send["text"]?.string ?? "")
            default: kept.append(send)
            }
        }
        if kept.count != draft.pendingSends.count {
            draft.pendingSends = kept
            draft.attachments.removeAll { dropped.contains($0["id"]?.string ?? "") }
            draft.text = (restored + [draft.text]).filter { !$0.isEmpty }.joined(separator: "\n\n")
            _ = persist(id, draft)
        }
        return .ok(["receiverId": .string(state.receiverId), "statuses": .array(statuses)])
    }

    // MARK: - Review state

    /// `workspace.reviewState.update` (ReviewStateService.applyDelta): per-entry set/delete per
    /// section, in memory; the channel emits the change like the backend's event does. The reply
    /// is ReviewStateUpdateOutput: the snapshot right after the write, with its revision.
    private func reviewStateUpdate(_ body: JSONValue?) -> Reply {
        guard let id = body?["workspaceId"]?.string, let delta = body?["delta"] else { return .badRequest }
        guard state.workspace(id) != nil else { return .ok(state.reviewStateReply(id)) }
        state.applyReviewDelta(id, delta)
        publish(.reviewState(id), state.reviewStateEvent(id))
        return .ok(state.reviewStateReply(id))
    }

    // MARK: - Wire

    /// `(procedure, body)` of `POST <base>/api/<namespace>/<procedure>`.
    nonisolated private static func procedure(of request: URLRequest) -> (String, JSONValue?)? {
        guard let path = request.url?.path(), let range = path.range(of: "/api/") else { return nil }
        let name = String(path[range.upperBound...])
        guard !name.isEmpty else { return nil }
        return (name, request.httpBody.flatMap(JSONValue.parse))
    }

    nonisolated private static func response(_ request: URLRequest, status: Int, contentType: String) -> URLResponse {
        let url = request.url ?? URL(string: "https://\(host)/")!
        return HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": contentType]) ?? URLResponse()
    }

    nonisolated private static func json(_ value: JSONValue, _ request: URLRequest, status: Int = 200) -> (Data, URLResponse) {
        ((try? JSONEncoder().encode(value)) ?? Data("null".utf8), response(request, status: status, contentType: "application/json"))
    }

    /// What the server answers for a path it has no route for.
    nonisolated private static func notFound(_ request: URLRequest) -> (Data, URLResponse) {
        (Data("Cannot \(request.httpMethod ?? "GET") \(request.url?.path() ?? "/")".utf8), response(request, status: 404, contentType: "text/plain; charset=utf-8"))
    }

    /// One oRPC event-iterator frame; a void event has no data line.
    nonisolated static func frame(_ event: JSONValue?) -> Data {
        guard let event, let data = try? JSONEncoder().encode(event) else { return Data("event: message\n\n".utf8) }
        return Data("event: message\ndata: ".utf8) + data + Data("\n\n".utf8)
    }
}

/// A workspace draft as the server stores it: `text` is the visible part, without what the
/// pending sends retain.
nonisolated struct DemoDraft: Sendable {
    var text = ""
    var attachments: [JSONValue] = []
    var pendingSends: [JSONValue] = []

    var isEmpty: Bool { text.isEmpty && attachments.isEmpty && pendingSends.isEmpty }
    var retainedAttachmentIds: Set<String> {
        Set(pendingSends.flatMap { ($0["attachmentIds"]?.array ?? []).compactMap(\.string) })
    }
}

/// What the demo session holds in memory.
nonisolated struct DemoState: Sendable {
    let fixtures: DemoFixtures
    var workspaces: [JSONValue]
    var activity: [String: JSONValue]
    let openedAt = Date()
    var checkoutUpdatedAt: Date?
    var artifactPins: [DemoShelf: JSONValue] = [:]
    var histories: [String: [JSONValue]]
    /// Bytes received per `workspace.uploadAttachmentChunk` upload.
    var uploads: [String: Int] = [:]
    var drafts: [String: DemoDraft] = [:]
    /// Creation-draft records (`drafts/creation-drafts/<id>.json`), by draft id.
    var creationDrafts: [String: JSONValue] = [:]
    /// The backend process sends go to (`workspace.getSendStatus`).
    let receiverId = UUID().uuidString.lowercased()
    private var revisions: [String: Double] = [:]
    private let initialRevision = (Date().timeIntervalSince1970 * 1000).rounded()
    /// Send ids this receiver answered "not accepted": a late arrival is refused too.
    private(set) var refusedSendIds: Set<String> = []
    /// Send ids a queued send holds.
    var pendingSendIds: [String: Set<String>] = [:]
    var turns: [String: DemoTurn] = [:]
    /// Sends that arrived while a turn ran; they start the next one.
    var queued: [String: [DemoSend]] = [:]
    /// The script each workspace's last turn played, which picks the next one.
    var lastScripts: [String: String] = [:]
    /// The last `stream-lifecycle` of each workspace, which a replay starts with.
    var lifecycles: [String: JSONValue] = [:]
    // What the settings pages read and write.
    var config: JSONValue
    var providers: JSONValue
    var projects: [DemoProject]
    /// The server's folders the directory picker walks, and which of them are not git repositories.
    var folders: Set<String>
    var nonGit: Set<String> = [DemoState.sketches]
    var mcp: [String: JSONValue]
    /// `workspace.mcp.get`, by workspace; the revision counts saves.
    var mcpOverrides: [String: JSONValue] = [:]
    var mcpRevisions: [String: Int] = [:]
    /// By project path; "" holds the global ones.
    var secrets: [String: [JSONValue]] = [:]
    var sandbox: JSONValue
    var limits: JSONValue
    /// By virtual path (`/memories/<scope>/<name>.md`), seeded from the fixtures.
    var memory: [String: DemoMemoryFile] = [:]
    /// The last manual consolidation run (`memory/consolidationStatus` reads it back).
    var consolidationRecord: JSONValue?
    var reads: [String: JSONValue]
    /// `workspace.getAdditionalSystemContext`, by workspace.
    var systemContext: [String: JSONValue] = [:]
    /// `workspace.getRuntimeStatuses` answers, by workspace: devcontainers run at first and
    /// `workspace.stopRuntime` stops them; other runtimes answer "unsupported".
    var runtimeStatuses: [String: String] = [:]
    /// Replies that `workspace.stats.clear` took out of each workspace's timing.
    var statsCleared: [String: Set<String>] = [:]
    /// Side chats use the checkout owner as the key.
    var branchCheckout: [String: String] = [:]
    /// `workspace.setPostCompactionExclusion` items (`plan`, `file:<path>`), by workspace.
    var postCompactionExcluded: [String: Set<String>] = [:]
    /// The current goal (a GoalRecordV1), the board's ended goals and the defaults override, by workspace.
    var goals: [String: JSONValue] = [:]
    var goalBoards: [String: [JSONValue]] = [:]
    var goalOverrides: [String: JSONValue] = [:]
    /// `workspace.watchers.subscribe`'s rows, by workspace.
    var watchers: [String: [JSONValue]]

    init(fixtures: DemoFixtures) {
        self.fixtures = fixtures
        workspaces = fixtures.workspaces
        activity = fixtures.activity
        histories = fixtures.chats
        config = fixtures.config
        providers = fixtures.providers
        projects = (fixtures.projects.array ?? []).compactMap { pair in
            pair[0]?.string.map { DemoProject(path: $0, config: (pair[1] ?? [:]).setting("workspaces", orRemoving: nil)) }
        }
        folders = Set(projects.map(\.path) + [Self.sketches])
        mcp = fixtures.mcp
        sandbox = fixtures.sandbox
        limits = fixtures.limits
        for entry in fixtures.memory.array ?? [] {
            guard let path = entry["path"]?.string, let content = entry["content"]?.string else { continue }
            memory[path] = DemoMemoryFile(content: content, pinned: entry["pinned"]?.bool ?? false,
                                          lastAccessedAt: (Date().timeIntervalSince1970 * 1000).rounded())
        }
        reads = fixtures.reads
        for w in workspaces where w["runtimeConfig"]?["type"]?.string == "devcontainer" {
            if let id = w["id"]?.string { runtimeStatuses[id] = "running" }
        }
        watchers = Self.demoWatchers(now: Date())
    }

    func watcherList(_ id: String) -> JSONValue { ["watchers": .array(watchers[id] ?? [])] }

    /// The rate-limit chat's watchers, one per badge, timed from now so the rows read the same
    /// whenever the demo opens.
    static func demoWatchers(now: Date) -> [String: [JSONValue]] {
        func iso(_ secondsFromNow: Double) -> JSONValue { .string(XumTimestamp.string(now.addingTimeInterval(secondsFromNow))) }
        func row(_ name: String, running: Bool, failures: Double, nextRun: Double?, expires: Double?) -> JSONValue {
            ["name": .string(name), "taskId": .string("watch:\(name)"), "processId": .string(name), "createdAt": iso(-3600),
             "running": .bool(running), "failures": .number(failures),
             "nextRunAt": nextRun.map(iso) ?? .null, "expiresAt": expires.map(iso) ?? .null]
        }
        return ["4b1e9a70c2": [
            row("ci-checks", running: false, failures: 0, nextRun: nil, expires: nil),
            row("staging-errors", running: true, failures: 0, nextRun: nil, expires: 86400),
            row("load-test", running: false, failures: 2, nextRun: 60, expires: 21600),
        ]]
    }

    func workspace(_ id: String) -> JSONValue? { workspaces.first { $0["id"]?.string == id } }

    /// Archived unless unarchived later (src/common/utils/archive.ts).
    static func isArchived(_ workspace: JSONValue) -> Bool {
        func ms(_ key: String) -> Double? {
            workspace[key]?.string.flatMap(XumTimestamp.parseFractional)?.timeIntervalSince1970
        }
        guard let archived = ms("archivedAt") else { return false }
        return ms("unarchivedAt").map { archived > $0 } ?? true
    }

    var activeWorkspaces: [JSONValue] { workspaces.filter { !Self.isArchived($0) } }
    var archivedWorkspaces: [JSONValue] { workspaces.filter(Self.isArchived) }

    static func scope(_ id: String) -> JSONValue { ["kind": "workspace", "workspaceId": .string(id)] }

    func lifecycle(_ id: String, phase: String = "idle", hadAnyOutput: Bool = false, abortReason: String? = nil) -> JSONValue {
        var event: [String: JSONValue] = ["type": "stream-lifecycle", "workspaceId": .string(id), "phase": .string(phase), "hadAnyOutput": .bool(hadAnyOutput)]
        if let abortReason { event["abortReason"] = .string(abortReason) }
        return .object(event)
    }

    func queuedMessageChanged(_ id: String) -> JSONValue {
        let queued = queued[id] ?? []
        let afterTurn = !queued.isEmpty && queued.allSatisfy { $0.options["queueDispatchMode"] == "turn-end" }
        return ["type": "queued-message-changed", "workspaceId": .string(id), "hasQueuedMessages": .bool(!queued.isEmpty),
                "queuedMessages": .array(queued.map { .string($0.message) }), "displayText": .string(queued.map(\.message).joined(separator: "\n")),
                "sendIds": .array(queued.compactMap { $0.sendId.map(JSONValue.string) }), "fileParts": [],
                "queueDispatchMode": afterTurn ? "turn-end" : "tool-end",
                "hasCompactionRequest": false, "acpPromptIds": []]
    }

    mutating func sendStatus(_ workspaceId: String, _ sendId: String, isReceiver: Bool) -> String {
        let accepted = (histories[workspaceId] ?? []).contains { row in
            (row["metadata"]?["sendIds"]?.array ?? []).contains { $0.string == sendId }
        }
        if accepted { return "accepted" }
        if pendingSendIds[workspaceId]?.contains(sendId) == true { return "pending" }
        if !isReceiver { return "unknown" }
        refusedSendIds.insert(sendId)
        return "not-accepted"
    }

    // MARK: Drafts

    func revision(_ id: String) -> Double { revisions[id] ?? initialRevision }

    /// Stores the draft (an empty one is deleted) and returns its new revision.
    mutating func store(_ id: String, _ draft: DemoDraft) -> Double {
        drafts[id] = draft.isEmpty ? nil : draft
        let next = revision(id) + 1
        revisions[id] = next
        return next
    }

    // MARK: Review state

    /// Review state counts its own revisions (ReviewStateRevisionSchema): sharing the drafts'
    /// would make a review write look like a draft change and the other way round.
    var reviewRevisions: [String: Double] = [:]
    func reviewRevision(_ id: String) -> Double { reviewRevisions[id] ?? initialRevision }

    /// `workspace.reviewState`, by workspace: the sections the backend keeps in memory for the
    /// demo's lifetime (the real server persists them to the session dir).
    var reviewSections: [String: JSONValue] = [:]

    /// ReviewStateSnapshot: an empty sections object until a write lands, exactly the shape
    /// createEmptyReviewStateSnapshot makes.
    func reviewSnapshot(_ id: String) -> JSONValue {
        ["sections": reviewSections[id] ?? .object([:])]
    }

    /// ReviewStateEvent: a subscription's initial event, and each change's push.
    func reviewStateEvent(_ id: String) -> JSONValue {
        ["type": "snapshot", "snapshot": reviewSnapshot(id), "revision": .number(reviewRevision(id))]
    }

    /// ReviewStateUpdateOutput: the snapshot itself with the revision on top, not an event.
    func reviewStateReply(_ id: String) -> JSONValue {
        ["sections": reviewSections[id] ?? .object([:]), "revision": .number(reviewRevision(id))]
    }

    /// Applies a ReviewStateDelta's per-entry set/delete per section (applyReviewStateDelta
    /// without the backend's caps) and bumps the workspace's revision.
    mutating func applyReviewDelta(_ id: String, _ delta: JSONValue) {
        var sections = reviewSections[id]?.object ?? [:]
        for section in ["reviews", "readState", "firstSeen", "hunkExpand", "readMore"] {
            guard let change = delta[section] else { continue }
            var entries = sections[section]?.object ?? [:]
            for key in change["delete"]?.array?.compactMap(\.string) ?? [] { entries.removeValue(forKey: key) }
            for (key, value) in change["set"]?.object ?? [:] { entries[key] = value }
            sections[section] = .object(entries)
        }
        reviewSections[id] = .object(sections)
        reviewRevisions[id] = reviewRevision(id) + 1
    }

    private func pendingSends(_ draft: DemoDraft) -> [String: JSONValue] {
        draft.pendingSends.isEmpty ? [:] : ["pendingSends": .array(draft.pendingSends)]
    }

    /// `drafts.get`: the attachments with their payloads.
    func draftView(_ id: String) -> JSONValue {
        let draft = drafts[id] ?? DemoDraft()
        return .object(["text": .string(draft.text), "attachments": .array(draft.attachments), "revision": .number(revision(id))]
            .merging(pendingSends(draft)) { a, _ in a })
    }

    func draftWriteOutput(_ id: String) -> JSONValue {
        let draft = drafts[id] ?? DemoDraft()
        return .object(["revision": .number(revision(id)), "text": .string(draft.text), "attachments": .array(draft.attachments.map(Self.metadata))]
            .merging(pendingSends(draft)) { a, _ in a })
    }

    func draftSummary(_ id: String) -> JSONValue {
        draftWriteOutput(id).setting("scope", Self.scope(id))
    }

    /// An attachment without its payload (toDraftAttachmentMetadata).
    private static func metadata(_ attachment: JSONValue) -> JSONValue {
        var out: [String: JSONValue] = [:]
        for key in ["id", "kind", "mediaType", "filename"] { out[key] = attachment[key] }
        if let url = attachment["url"]?.string {
            let payload = url.firstIndex(of: ",").map { url.distance(from: url.index(after: $0), to: url.endIndex) } ?? url.count
            out["sizeBytes"] = .number(Double(payload * 3 / 4))
        } else {
            out["sizeBytes"] = attachment["sizeBytes"] ?? 0
        }
        return .object(out)
    }
}
