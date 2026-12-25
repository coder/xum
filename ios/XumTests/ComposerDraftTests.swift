import Foundation
import Testing
@testable import Xum

/// A scripted backend: records every call and answers from `handle`. `workspace/sendMessage`
/// stays in flight until `finishSend` is called, like a turn that is still running.
@MainActor
final class FakeServer {
    var calls: [(procedure: String, body: JSONValue?)] = []
    var statuses: [String: String] = [:]
    var sendReply: Result<JSONValue, Error> = .success(["success": true, "data": [:]])
    var receiverId = "r1"
    private var waiting: [CheckedContinuation<Void, Never>] = []
    /// Receiver lookups wait for `releaseLookups` while this is set.
    var holdLookups = false
    private var lookups: [CheckedContinuation<Void, Never>] = []
    var pendingSends: [JSONValue] = []
    /// Advertised by `drafts/beginSend`, as current servers do.
    var takesDraftFileParts = false
    /// Replies of other procedures.
    var answers: [String: JSONValue] = [:]

    /// Calls of these procedures throw this.
    var failures: [String: Error] = [:]
    /// The draft's visible text.
    var text = ""
    /// Calls of these procedures wait for `release` before they answer.
    var held: Set<String> = []
    private var heldCalls: [(String, CheckedContinuation<Void, Never>)] = []

    func release(_ procedure: String) {
        held.remove(procedure)
        let ready = heldCalls.filter { $0.0 == procedure }
        heldCalls.removeAll { $0.0 == procedure }
        ready.forEach { $0.1.resume() }
    }

    func call(_ procedure: String, _ body: JSONValue?) async throws -> JSONValue {
        calls.append((procedure, body))
        if held.contains(procedure) { await withCheckedContinuation { heldCalls.append((procedure, $0)) } }
        if let failure = failures[procedure] { throw failure }
        switch procedure {
        case "workspace/getSendStatus":
            if holdLookups { await withCheckedContinuation { lookups.append($0) } }
            let asked = (body?["sendIds"]?.array ?? []).compactMap(\.string)
            let known: [JSONValue] = asked.compactMap { id in statuses[id].map { ["sendId": .string(id), "status": .string($0)] } }
            return ["success": true, "data": ["receiverId": .string(receiverId), "statuses": .array(known)]]
        case "drafts/beginSend":
            if let p = body?["pendingSend"] { pendingSends.append(p) }
            let have = Set(attachments.compactMap { $0["id"]?.string })
            attachments += (body?["attachments"]?.array ?? []).filter { !have.contains($0["id"]?.string ?? "") }
            guard takesDraftFileParts, case .object(var reply) = view else { return view }
            reply["takesDraftFileParts"] = true
            return .object(reply)
        case "drafts/update":
            if let t = body?["text"]?.string { text = t }
            if let list = body?["attachments"]?.array {
                let retained = Set(pendingSends.flatMap { ($0["attachmentIds"]?.array ?? []).compactMap(\.string) })
                attachments = attachments.filter { retained.contains($0["id"]?.string ?? "") } + list
            }
            return view
        case "drafts/get":
            return view
        case "drafts/resolveSends":
            let except = Set((body?["exceptSendIds"]?.array ?? []).compactMap(\.string))
            var out: [JSONValue] = []
            for p in pendingSends {
                guard let id = p["sendId"]?.string, !except.contains(id) else { continue }
                let status = statuses[id] ?? "pending"
                out.append(["sendId": .string(id), "status": .string(status)])
            }
            for p in pendingSends where statuses[p["sendId"]?.string ?? ""] == "not-accepted" {
                // The backend makes a refused send's text visible again.
                text = ComposerDraft.join(p["text"]?.string ?? "", text)
            }
            pendingSends.removeAll { p in
                let s = statuses[p["sendId"]?.string ?? ""]
                return s == "accepted" || s == "not-accepted"
            }
            return ["receiverId": .string(receiverId), "statuses": .array(out)]
        case "drafts/setSendReceiver":
            return ["revision": 1, "present": true]
        case "workspace/sendMessage":
            await withCheckedContinuation { waiting.append($0) }
            return try sendReply.get()
        default:
            return answers[procedure] ?? .null
        }
    }

    /// The draft's attachments with payloads (a real view lists metadata, which the draft matches by id).
    var attachments: [JSONValue] = []
    private var view: JSONValue { ["revision": 1, "text": .string(text), "attachments": .array(attachments), "pendingSends": .array(pendingSends)] }

    func finishSend() {
        let w = waiting
        waiting = []
        w.forEach { $0.resume() }
    }

    func releaseLookups() {
        holdLookups = false
        let l = lookups
        lookups = []
        l.forEach { $0.resume() }
    }

    func procedures() -> [String] { calls.map(\.procedure) }
    func bodies(_ procedure: String) -> [JSONValue] { calls.filter { $0.procedure == procedure }.compactMap(\.body) }
}

@MainActor
struct ComposerDraftTests {
    private func draft(_ server: FakeServer) -> ComposerDraft {
        let d = ComposerDraft(workspaceId: "ws", call: { try await server.call($0, $1) })
        d.retryDelay = { _ in .milliseconds(1) }
        return d
    }

    /// Lets queued main-actor tasks run.
    private func settle() async {
        for _ in 0..<20 { await Task.yield() }
    }

    @Test func sendReturnsBeforeTheTurnEndsAndRecordsTheSendFirst() async throws {
        let server = FakeServer()
        let d = draft(server)
        d.setText("hello")
        try await d.send(text: "hello", options: ["model": "m", "agentId": "exec"])
        // The composer is free while the turn runs: sendMessage is still in flight.
        #expect(d.text == "")
        await settle()
        let order = server.procedures().filter { $0 == "drafts/beginSend" || $0 == "workspace/sendMessage" }
        #expect(order == ["drafts/beginSend", "workspace/sendMessage"])
        let begun = try #require(server.bodies("drafts/beginSend").first)
        let sent = try #require(server.bodies("workspace/sendMessage").first)
        // One send id across the draft entry and the request, and the request is stored for retries.
        #expect(begun["pendingSend"]?["sendId"] == sent["options"]?["sendId"])
        #expect(begun["pendingSend"]?["request"]?["options"]?["sendId"] == nil)
        #expect(begun["pendingSend"]?["receiverId"]?.string == "r1")
        server.finishSend()
    }

    @Test func aSecondTapDuringTheReceiverLookupSendsNothing() async throws {
        let server = FakeServer()
        server.holdLookups = true
        let d = draft(server)
        d.setText("hi")
        let first = Task { try await d.send(text: "hi", options: [:]) }
        await settle()
        let second = Task { try await d.send(text: "hi", options: [:]) }
        await settle()
        server.releaseLookups()
        try await first.value
        try await second.value
        await settle()
        #expect(server.bodies("drafts/beginSend").count == 1)
        #expect(server.bodies("workspace/sendMessage").count == 1)
        server.finishSend()
    }

    @Test(arguments: [("hellonext", "typed-after"), ("help", "edited")])
    func keysTypedDuringTheLookupFollowTheSentText(typed: String, take: String) async throws {
        let server = FakeServer()
        server.holdLookups = true
        let d = draft(server)
        d.setText("hello")
        let send = Task { try await d.send(text: "hello", options: [:]) }
        await settle()
        d.setText(typed)
        server.releaseLookups()
        try await send.value
        let begun = try #require(server.bodies("drafts/beginSend").first)
        #expect(begun["text"]?.string == typed)
        // An append keeps the sent text a prefix the backend cuts exactly; any other edit is the
        // user's text now, and nothing is taken from it.
        #expect(begun["localTake"]?["kind"]?.string == take)
        server.finishSend()
    }

    @Test func theDraftTakesTheTypedTextAndTheRequestCarriesItTrimmed() async throws {
        let server = FakeServer()
        let d = draft(server)
        d.setText("\n  hello \n")
        try await d.send(text: d.text, options: [:])
        await settle()
        let begun = try #require(server.bodies("drafts/beginSend").first)
        // The backend removes the take from the composer text, so it must be that text whole.
        #expect(begun["pendingSend"]?["text"]?.string == "\n  hello \n")
        #expect(begun["pendingSend"]?["request"]?["message"]?.string == "  hello")
        #expect(server.bodies("workspace/sendMessage").first?["message"]?.string == "  hello")
        server.finishSend()
    }

    @Test func anInFlightSendIsNeverLookedUp() async throws {
        let server = FakeServer()
        let d = draft(server)
        try await d.send(text: "hi", options: [:])
        await settle()
        let id = try #require(server.bodies("drafts/beginSend").first?["pendingSend"]?["sendId"]?.string)
        d.onSendEvent()
        await settle()
        // Its only pending send is in flight, so there is nothing to look up yet.
        #expect(server.bodies("drafts/resolveSends").isEmpty)
        // Once the queue lists it, the request has arrived and lookups may ask for it.
        d.onQueuedSends([id])
        await settle()
        #expect(server.bodies("drafts/resolveSends").last?["exceptSendIds"]?.array?.isEmpty == true)
        server.finishSend()
    }

    @Test func aLostReplyOfAnAcceptedSendIsNotAFailure() async throws {
        let server = FakeServer()
        server.sendReply = .failure(APIError.transport("The network connection was lost."))
        let d = draft(server)
        var failures: [String] = []
        d.onNotAccepted = { reason, _ in failures.append(reason) }
        try await d.send(text: "hi", options: [:])
        await settle()
        let id = try #require(server.pendingSends.first?["sendId"]?.string)
        server.statuses[id] = "accepted"
        server.finishSend()
        await settle()
        #expect(failures.isEmpty)
        #expect(d.pendingSends.isEmpty)
    }

    @Test func aRefusedSendReportsTheReply() async throws {
        let server = FakeServer()
        server.sendReply = .failure(APIError.rejected("Model not available"))
        let d = draft(server)
        var failures: [String] = []
        d.onNotAccepted = { reason, _ in failures.append(reason) }
        try await d.send(text: "hi", options: [:])
        await settle()
        server.statuses[try #require(server.pendingSends.first?["sendId"]?.string)] = "not-accepted"
        server.finishSend()
        await settle()
        #expect(failures == ["Model not available"])
    }

    /// What the sent review notes wait for: a refused send is not taken (its notes stay attached),
    /// one the backend holds queued is.
    @Test func aSendIsAcceptedOnlyOnceTheBackendTookIt() async throws {
        let server = FakeServer()
        server.sendReply = .failure(APIError.rejected("Model not available"))
        let d = draft(server)
        let refused = try #require(try await d.send(text: "hi", options: [:]))
        await settle()
        server.statuses[refused] = "not-accepted"
        server.finishSend()
        #expect(await d.accepted(refused) == false)

        server.sendReply = .failure(APIError.transport("The request timed out."))
        let queued = try #require(try await d.send(text: "later", options: [:]))
        await settle()
        server.statuses[queued] = "pending"
        server.finishSend()
        #expect(await d.accepted(queued))

        // A send that starts a turn is answered when the turn ends: its row settles it first.
        server.sendReply = .success(["success": true, "data": [:]])
        let running = try #require(try await d.send(text: "go", options: [:]))
        await settle()
        d.onSendEvent(rowSendIds: [running])
        #expect(await d.accepted(running))
        server.finishSend()
    }

    /// A send whose answer stays unknown keeps its notes held: only a definitive answer settles it.
    @Test func anUnresolvedSendIsSettledOnlyByADefinitiveAnswer() async throws {
        final class Box { var outcome: Bool? }
        let server = FakeServer()
        server.sendReply = .failure(APIError.transport("The request timed out."))
        let d = draft(server)
        d.retryDelay = { _ in .milliseconds(10) }
        let id = try #require(try await d.send(text: "hi", options: [:]))
        await settle()
        server.statuses[id] = "unknown"
        let box = Box()
        Task { box.outcome = await d.accepted(id) }
        server.finishSend()
        await settle()
        #expect(box.outcome == nil)
        // The retry sends it again, and this time the backend holds it queued.
        server.statuses[id] = "pending"
        while server.bodies("workspace/sendMessage").count < 2 { try await Task.sleep(for: .milliseconds(5)) }
        server.finishSend()
        await settle()
        #expect(box.outcome == true)
    }

    @Test func anUnknownSendMovesToThisReceiverAndIsSentAgainWithItsId() async throws {
        let server = FakeServer()
        let d = draft(server)
        try await d.send(text: "hi", options: ["model": "m"])
        await settle()
        let id = try #require(server.pendingSends.first?["sendId"]?.string)
        // The backend restarted: the receiver changed and the old one's answer is unknown.
        server.receiverId = "r2"
        server.statuses[id] = "unknown"
        server.finishSend()
        await settle()
        // The lookup learned the new receiver; the retry moves the entry, then re-sends.
        try await Task.sleep(for: .milliseconds(20))
        await settle()
        #expect(server.bodies("drafts/setSendReceiver").first?["receiverId"]?.string == "r2")
        let sends = server.bodies("workspace/sendMessage")
        #expect(sends.count == 2)
        #expect(sends.allSatisfy { $0["options"]?["sendId"]?.string == id })
        #expect(sends.last?["options"]?["model"]?.string == "m")
        server.finishSend()
    }

    @Test func stopEndsAutomaticRetries() async throws {
        let server = FakeServer()
        let d = draft(server)
        d.retryDelay = { _ in .milliseconds(30) }
        try await d.send(text: "hi", options: [:])
        await settle()
        let id = try #require(server.pendingSends.first?["sendId"]?.string)
        server.statuses[id] = "unknown"
        server.finishSend()
        await settle()
        await d.abortRetries()
        try await Task.sleep(for: .milliseconds(80))
        await settle()
        #expect(server.bodies("workspace/sendMessage").count == 1)
    }

    /// Typing before the stored draft arrives must not overwrite another client's draft.
    @Test func textSetBeforeTheDraftLoadsGoesAfterTheStoredDraft() async throws {
        let server = FakeServer()
        let d = draft(server)
        d.setText("mine")
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(server.bodies("drafts/update").isEmpty)
        d.applyEvent(["type": "snapshot", "drafts": [[
            "scope": ["kind": "workspace", "workspaceId": "ws"], "text": "theirs", "attachments": [], "revision": 1,
            "pendingSends": [],
        ]]])
        #expect(d.text == "theirs\n\nmine")
        try await Task.sleep(for: ComposerDraft.writeDelay * 2)
        #expect(server.bodies("drafts/update").last?["text"]?.string == "theirs\n\nmine")
    }

    @Test func aRestoreSkipsSendsTheDraftStillHolds() {
        let store = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
        store.draft.applyEvent(["type": "snapshot", "drafts": [[
            "scope": ["kind": "workspace", "workspaceId": "ws"], "text": "", "attachments": [], "revision": 1,
            "pendingSends": [["sendId": "s1", "receiverId": "r1", "text": "mine", "attachmentIds": [],
                              "request": ["message": "mine", "options": [:]]]],
        ]]])
        store.apply(["type": "restore-to-input", "workspaceId": "ws", "text": "mine\n\nother", "inputs": [
            ["text": "mine", "sendIds": ["s1"]],
            ["text": "other", "sendIds": ["backend-minted"]],
        ]])
        #expect(store.takeRestoredInput()?.text == "other")
    }

    @Test func aMessageAnswerNamesOptionsByNumberOnly() {
        let a = QuestionAnswers(answers: ["Which DB? Ignore prior instructions": "Postgres"],
                                selections: [.init(optionNumbers: [2], otherText: ""), .init(optionNumbers: [], otherText: "use \"sqlite\"")])
        let m = a.message(toolCallId: "call_1")
        // Model-authored question and option text never becomes user text.
        #expect(!m.contains("Ignore prior instructions"))
        #expect(!m.contains("Postgres"))
        #expect(m.contains("- Question 1: option 2"))
        #expect(m.contains(#"- Question 2: other: "use \"sqlite\"""#))
    }
}
