import Foundation
import Testing
@testable import Xum

/// A scripted creation-draft backend: records every call, keeps one creation record, and
/// answers in the server's wire shapes (`drafts.getCreation|updateCreation|deleteCreation`).
@MainActor
final class CreationFakeServer {
    var calls: [(procedure: String, body: JSONValue?)] = []
    var failures: [String: Error] = [:]
    /// The stored creation record (`creation-drafts/<id>.json`).
    var record: JSONValue?
    /// How many `drafts/deleteCreation` attempts fail first.
    var failingDeletes = 0
    /// Whether the record changed under the store since it last read or saved it (another
    /// client's write), which an `ifStored` delete must respect.
    var recordChangedElsewhere = false
    /// How long a `drafts/getCreation` answer waits first (a load in flight).
    var slowGet: Duration?
    /// How long a `drafts/updateCreation` answer waits first (a write in flight).
    var slowUpdate: Duration?
    /// Updates from this call on fail first (a transient refusal that later calls clear).
    var failingUpdatesFrom: Int?

    func call(_ procedure: String, _ body: JSONValue?) async throws -> JSONValue {
        calls.append((procedure, body))
        switch procedure {
        case "drafts/getCreation": if let slowGet { try? await Task.sleep(for: slowGet) }
        case "drafts/updateCreation": if let slowUpdate { try? await Task.sleep(for: slowUpdate) }
        default: break
        }
        if let failure = failures[procedure] { throw failure }
        if procedure == "drafts/updateCreation", let from = failingUpdatesFrom,
           calls.filter({ $0.procedure == "drafts/updateCreation" }).count >= from {
            throw APIError.http(400, "\"Input validation failed\"")
        }
        let scope = body?["scope"]
        guard scope?["kind"]?.string == "creation", let id = scope?["draftId"]?.string else {
            throw APIError.http(400, "\"Input validation failed\"")
        }
        switch procedure {
        case "drafts/getCreation":
            return ["success": true, "data": record ?? .null]
        case "drafts/updateCreation":
            var next: [String: JSONValue] = record?.object ?? [:]
            for (key, value) in body?.object ?? [:] where key != "scope" { next[key] = value }
            if next["text"]?.string?.isEmpty == true { next["text"] = nil }
            next["id"] = .string(id)
            record = .object(next)
            let content = Self.contentFields
            var summary: [String: JSONValue] = ["draftId": .string(id)]
            for key in ["projectPath", "subProjectPath", "createdAt", "manualName"] { summary[key] = next[key] ?? .null }
            for key in ["ai", "intent", "auto", "execution"] { summary[key] = next[key] ?? .object([:]) }
            summary["preview"] = .string(String(((next["text"]?.string ?? "")).prefix(200)))
            var stripped = next
            for key in content { stripped[key] = nil }
            return ["success": true, "data": ["summary": .object(summary), "record": .object(stripped)]]
        case "drafts/deleteCreation":
            if failingDeletes > 0 {
                failingDeletes -= 1
                // While the delete failed, another client rewrote the record.
                if recordChangedElsewhere, var object = record?.object { object["text"] = .string("rewritten elsewhere"); record = .object(object) }
                throw APIError.http(500, "\"Server error\"")
            }
            if let ifStored = body?["ifStored"], let current = record, current != ifStored {
                return ["success": true]
            }
            record = nil
            return ["success": true]
        default:
            return .null
        }
    }

    static let contentFields = ["text", "attachments"]

    func bodies(_ procedure: String) -> [JSONValue] { calls.filter { $0.procedure == procedure }.compactMap(\.body) }
}

/// Which of two awaited tasks finished, checked on a deadline.
private final class DoneBox: @unchecked Sendable {
    var flushDone = false
    var deleteDone = false
}

@MainActor
struct CreationDraftTests {
    private func store(_ server: CreationFakeServer, id: String = "ios-1") -> CreationDraftStore {
        CreationDraftStore(draftId: id, call: { try await server.call($0, $1) })
    }

    /// Lets queued main-actor tasks run.
    private func settle() async {
        for _ in 0..<20 { await Task.yield() }
    }

    private func waitDebounce() async {
        try? await Task.sleep(for: CreationDraftStore.saveDelay * 2)
        await settle()
    }

    private func record(id: String = "ios-1", text: String = "old", projectPath: String = "/p/app") -> JSONValue {
        ["id": .string(id), "text": .string(text), "attachments": [], "projectPath": .string(projectPath),
         "subProjectPath": .null, "createdAt": .number(1_000), "manualName": .string(""), "ai": .object([:]),
         "intent": .object([:]), "auto": .object([:]), "execution": .null]
    }

    /// A draft the user emptied before its debounce fired is never written: the backend gains
    /// no sidebar row for a blank one.
    @Test func aBlankDraftIsNeverSaved() async throws {
        let server = CreationFakeServer()
        let s = store(server)
        await s.load()
        s.setText("hello")
        s.setText("")
        await waitDebounce()
        #expect(server.bodies("drafts/updateCreation").isEmpty)
        #expect(server.bodies("drafts/getCreation").count == 1)
        #expect(s.hasContent == false)
    }

    /// The first save creates the record with every field the schema requires, so the desktop
    /// sidebar and the web composer can open it.
    @Test func aCreateSendsTheFullRecordSchema() async throws {
        let server = CreationFakeServer()
        let s = store(server)
        await s.load()
        s.setText("hello")
        s.setProjectPath("/p/app")
        await waitDebounce()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 1)
        let b = saves.first
        #expect(b?["text"]?.string == "hello")
        #expect(b?["projectPath"]?.string == "/p/app")
        #expect(b?["subProjectPath"] == .null)
        #expect(b?["manualName"]?.string == "")
        #expect(b?["ai"]?.object == [:] && b?["intent"]?.object == [:] && b?["auto"]?.object == [:])
        #expect(b?["execution"] == .null)
        #expect(b?["createdAt"]?.double != nil)
        #expect(b?["scope"]?["draftId"]?.string == "ios-1")
        #expect(s.saveError == nil)
        #expect(s.unsaved == false)
    }

    /// Later saves carry the fields that changed only: text and attachments can be megabytes.
    @Test func anUpdateSendsOnlyTheChangedField() async throws {
        let server = CreationFakeServer()
        server.record = record()
        let s = store(server)
        await s.load()
        #expect(s.text == "old")
        s.setText("new")
        await waitDebounce()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 1)
        #expect(saves.first?["text"]?.string == "new")
        #expect(saves.first?["manualName"] == nil)
        #expect(saves.first?["createdAt"] == nil)
        #expect(server.record?["text"]?.string == "new")
        #expect(s.saveError == nil)
    }

    /// A reload with no pending text edit replaces the cached text exactly (the web's fetch()
    /// replaces): an edit another client made since shows as-is instead of joining behind this
    /// store's stale copy of the record.
    @Test func aCleanReloadReplacesTheCachedText() async throws {
        let server = CreationFakeServer()
        server.record = record(text: "old")
        let s = store(server)
        await s.load()
        #expect(s.text == "old")
        server.record = record(text: "desktop replacement")
        await s.load()
        #expect(s.text == "desktop replacement")
        // A desktop clear empties the sheet too.
        server.record = record(text: "")
        await s.load()
        #expect(s.text == "")
    }

    /// A refused save stops Send (the create would lose the draft), and an edit retries it.
    @Test func aRefusedSaveStopsSendUntilAnEditCorrectsIt() async throws {
        let server = CreationFakeServer()
        let s = store(server)
        await s.load()
        server.failures["drafts/updateCreation"] = APIError.http(400, "\"Input validation failed\"")
        s.setProjectPath("/p/app")
        s.setText("hello")
        await waitDebounce()
        #expect(s.saveError == "Input validation failed")
        await #expect(throws: APIError.rejected("Input validation failed")) { try await s.flush() }
        // An edit clears the refusal and its next save goes out.
        server.failures.removeValue(forKey: "drafts/updateCreation")
        s.setText("hello again")
        await waitDebounce()
        #expect(server.bodies("drafts/updateCreation").count == 2)
        #expect(s.saveError == nil)
        try await s.flush()
        #expect(server.record?["text"]?.string == "hello again")
    }

    /// A load that failed never blocks Send: the draft is an enhancement, so Send goes ahead
    /// from the composer's in-memory text, nothing is written or deleted, and a later load
    /// retries and hydrates.
    @Test func aFailedLoadNeverBlocksSend() async throws {
        let server = CreationFakeServer()
        server.failures["drafts/getCreation"] = APIError.http(404, "\"Not found\"")
        let s = store(server)
        s.setText("hello")
        await s.load()
        #expect(s.loadFailed == true)
        try await s.flush()
        await settle()
        #expect(server.bodies("drafts/updateCreation").isEmpty)
        #expect(s.saveError == nil)
        await s.delete(submission: nil)
        #expect(server.bodies("drafts/deleteCreation").isEmpty)
        #expect(s.text == "" && s.attachments.isEmpty)
        // A later load retries: the stored record hydrates into the emptied draft.
        server.failures.removeValue(forKey: "drafts/getCreation")
        server.record = record(text: "stored")
        await s.load()
        #expect(s.loadFailed == false && s.loaded == true)
        #expect(s.text == "stored")
        #expect(s.projectPath == "/p/app")
    }

    /// Every delete attempt conditions on the record the delete is for (the first one included),
    /// so a record another client or a newer generation rewrote survives it.
    @Test func aDeleteCarriesTheRecordItKnewOnEveryAttempt() async throws {
        let server = CreationFakeServer()
        server.record = record()
        let s = store(server)
        await s.load()
        server.failingDeletes = 1
        let delete = Task { await s.delete(submission: nil) }
        while server.bodies("drafts/deleteCreation").count < 2 { try await Task.sleep(for: .milliseconds(10)) }
        let attempts = server.bodies("drafts/deleteCreation")
        for a in attempts {
            let known = try #require(a["ifStored"]?.object)
            #expect(known["id"]?.string == "ios-1" && known["text"]?.string == "old")
        }
        await delete.value
        #expect(server.record == nil)
        #expect(s.text == "" && s.attachments.isEmpty)
    }

    /// A record another client rewrote between the store's saves survives the conditioned retry:
    /// the sent text resurfaces as a row there instead of being silently deleted.
    @Test func aDeleteDoesNotRemoveAnotherClientsDraft() async throws {
        let server = CreationFakeServer()
        server.record = record()
        let s = store(server)
        await s.load()
        server.failingDeletes = 1
        server.recordChangedElsewhere = true
        let delete = Task { await s.delete(submission: nil) }
        while server.bodies("drafts/deleteCreation").count < 2 { try await Task.sleep(for: .milliseconds(10)) }
        await delete.value
        #expect(server.record != nil)
    }

    /// While the post-create delete retries, a reopened sheet neither hydrates the record that
    /// is being removed nor races it with writes: its edits hold, then go out as a fresh create.
    @Test func aDeleteHoldsAReopenedSheetsLoadAndEdits() async throws {
        let server = CreationFakeServer()
        server.record = record()
        server.failingDeletes = 2
        let s = store(server)
        await s.load()
        #expect(s.text == "old")
        let delete = Task { await s.delete(submission: nil) }
        while server.bodies("drafts/deleteCreation").isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        // The reopened sheet's load starts empty; its edit and project hold while the delete runs.
        await s.load()
        #expect(s.loaded == true && s.text == "" && s.loadFailed == false)
        s.setText("kept")
        s.setProjectPath("/p/auto")
        await waitDebounce()
        #expect(server.bodies("drafts/updateCreation").isEmpty)
        await delete.value
        #expect(server.record == nil)
        // Once the delete settled, flush writes the held edit as a fresh create.
        try await s.flush()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 1)
        #expect(saves.first?["text"]?.string == "kept")
        #expect(saves.first?["projectPath"]?.string == "/p/auto")
    }

    /// An edit a reopened sheet makes while the create runs is newer than the submission: the
    /// create's delete leaves the reopened sheet ready (its text and project stay), and its
    /// pending save rebuilds the draft once the delete settles, without another load.
    @Test func anEditTypedWhileACreateRunsSurvivesItsDelete() async throws {
        let server = CreationFakeServer()
        server.record = record()
        let s = store(server)
        await s.load()
        s.setText("submitted")
        s.setProjectPath("/p/app")
        await waitDebounce()
        try await s.flush()
        let submission = s.submissionSnapshot()
        // The sheet reopens and the user edits while the create still runs.
        s.setText("newer")
        await s.delete(submission: submission)
        #expect(server.record == nil)
        #expect(s.text == "newer")
        // The sheet is still open and ready: its load already ran, and the delete neither
        // cleared it nor its project, so flush succeeds without another load.
        #expect(s.loaded == true)
        #expect(s.projectPath == "/p/app")
        try await s.flush()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 2)
        #expect(saves.last?["text"]?.string == "newer")
        #expect(saves.last?["projectPath"]?.string == "/p/app")
        #expect(saves.last?["manualName"]?.string == "")
        #expect(saves.last?["createdAt"]?.double != nil)
    }

    /// A submission with no newer edit or load is still exactly what the store holds: the
    /// create consumed its content, so its delete clears the draft fully and a reopened sheet
    /// starts from a load.
    @Test func aSubmissionWithNoNewerGenerationStillClearsTheDraft() async throws {
        let server = CreationFakeServer()
        server.record = record()
        let s = store(server)
        await s.load()
        s.setText("submitted")
        s.setProjectPath("/p/app")
        await waitDebounce()
        try await s.flush()
        let submission = s.submissionSnapshot()
        await s.delete(submission: submission)
        #expect(server.record == nil)
        #expect(s.text == "" && s.attachments.isEmpty)
        #expect(s.projectPath == nil && s.subProjectPath == nil)
        #expect(s.loaded == false)
    }

    /// A newer save that landed between the submission and its delete means the record already
    /// belongs to the newer generation: the delete (conditioned on the submitted record) keeps it.
    @Test func aNewerSaveAfterTheSubmissionSurvivesItsDelete() async throws {
        let server = CreationFakeServer()
        server.record = record()
        let s = store(server)
        await s.load()
        s.setText("submitted")
        s.setProjectPath("/p/app")
        await waitDebounce()
        try await s.flush()
        let submission = s.submissionSnapshot()
        s.setText("newer")
        await waitDebounce()
        #expect(server.record?["text"]?.string == "newer")
        await s.delete(submission: submission)
        #expect(server.record?["text"]?.string == "newer")
        #expect(s.text == "newer")
        // The newer save's generation owns the store: the sheet it belongs to stays ready,
        // and the project the submission wrote stays with it.
        #expect(s.loaded == true)
        #expect(s.projectPath == "/p/app")
    }

    /// A reload that finds no record (the desktop deleted or consumed the draft) reconciles the
    /// store to unpersisted: the stale content goes, and the next save recreates the record
    /// completely instead of sending partial updates the backend refuses.
    @Test func aMissingRecordReconcilesToUnpersistedAndRecreates() async throws {
        let server = CreationFakeServer()
        server.record = record()
        let s = store(server)
        await s.load()
        #expect(s.text == "old")
        server.record = nil
        await s.load()
        #expect(s.loaded == true && s.text == "")
        s.setText("hello")
        s.setProjectPath("/p/app")
        await waitDebounce()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 1)
        #expect(saves.first?["text"]?.string == "hello")
        #expect(saves.first?["manualName"]?.string == "")
        #expect(saves.first?["createdAt"]?.double != nil)
        #expect(s.saveError == nil)
        #expect(server.record?["text"]?.string == "hello")
    }

    /// A lost save (its reply never came, so the store assumes it may have written) reconciles
    /// the same way when a reload finds no record: the next save is a full create again, not
    /// the partial update a deleted record refuses.
    @Test func aMissingRecordAlsoClearsAMaybeSavedSave() async throws {
        let server = CreationFakeServer()
        server.record = record(projectPath: "/p/old")
        let s = store(server)
        await s.load()
        s.setText("hello")
        s.setProjectPath("/p/app")
        server.failures["drafts/updateCreation"] = APIError.http(500, "\"Server error\"")
        await waitDebounce()
        #expect(s.saveError == "Server error")
        server.failures.removeValue(forKey: "drafts/updateCreation")
        server.record = nil
        await s.load()
        // The unsaved edit is newer than the deleted record: it stays, with its project, and
        // saves as a full create instead of the partial update a deleted record refuses.
        #expect(s.text == "hello")
        s.setText("hello again")
        await waitDebounce()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 2)
        #expect(saves.last?["text"]?.string == "hello again")
        #expect(saves.last?["manualName"]?.string == "" && saves.last?["createdAt"]?.double != nil)
        #expect(server.record?["text"]?.string == "hello again")
    }

    /// An unsaved edit typed before the load that finds the record missing survives the
    /// reconcile: it is newer than what was deleted.
    @Test func aMissingRecordKeepsTheEditsTypedBeforeItsLoad() async throws {
        let server = CreationFakeServer()
        server.record = record()
        let s = store(server)
        await s.load()
        server.record = nil
        s.setText("typed early")
        await s.load()
        #expect(s.text == "typed early")
        s.setProjectPath("/p/app")
        await waitDebounce()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 1)
        #expect(saves.first?["text"]?.string == "typed early")
        #expect(saves.first?["manualName"]?.string == "")
    }

    /// Per-install ids: one per server, kept across calls; a store per server, so a draft typed
    /// on server A never shows for server B.
    @Test func eachServerKeepsItsOwnDraftIdAndStore() async throws {
        let defaults = UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!
        let a = CreationDraftStore.draftId(defaults: defaults, serverID: "a")
        let b = CreationDraftStore.draftId(defaults: defaults, serverID: "b")
        #expect(a != b)
        #expect(a.hasPrefix("ios-"))
        #expect(CreationDraftStore.draftId(defaults: defaults, serverID: "a") == a)

        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.serversFixture.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        secrets.items["b"] = "token"
        // The app model's boot work talks to the server; this test only needs the stores it keeps.
        let quiet = HTTPTransport(
            stream: { req in (AsyncThrowingStream { $0.finish() }, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!) },
            send: { req in (Data("{\"success\":true}".utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!) })
        let servers = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                  transport: quiet, routeClients: true)
        let app = AppModel(servers: servers)
        servers.currentID = "a"
        let storeA = app.creationDraftStore()
        servers.currentID = "b"
        let storeB = app.creationDraftStore()
        #expect(storeA !== storeB)
        #expect(storeA?.draftId != storeB?.draftId)
        #expect(app.creationDraftStore() === storeB)
    }

    /// A create's fields hold back until the sheet's project lands (the schema's projectPath
    /// requires one): nothing is written, and once the project is adopted the create carries it.
    @Test func aCreateCarriesTheProjectOnceTheSheetAdoptsOne() async throws {
        let server = CreationFakeServer()
        let s = store(server)
        await s.load()
        #expect(s.loaded == true && s.projectPath == nil)
        s.setText("hello")
        await waitDebounce()
        #expect(server.bodies("drafts/updateCreation").isEmpty)
        #expect(s.saveError == nil)
        // The sheet adopts its auto-selected project: the held-back create goes out with it.
        s.setProjectPath("/p/auto")
        await waitDebounce()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 1)
        #expect(saves.first?["projectPath"]?.string == "/p/auto")
        #expect(saves.first?["text"]?.string == "hello")
        #expect(s.unsaved == false)
        try await s.flush()
        #expect(saves.count == 1)
    }

    /// While a create holds back for its project, flush (Send) and delete return promptly:
    /// the send needs a project anyway, so the draft has nothing to protect.
    @Test func aCreateWithoutAProjectHoldsNeitherFlushNorDelete() async throws {
        let server = CreationFakeServer()
        let s = store(server)
        await s.load()
        s.setText("hello")
        await waitDebounce()
        #expect(server.bodies("drafts/updateCreation").isEmpty)
        let box = DoneBox()
        let flusher = Task { try await s.flush(); box.flushDone = true }
        let deleter = Task { await s.delete(submission: nil); box.deleteDone = true }
        let end = Date().addingTimeInterval(2)
        while (!box.flushDone || !box.deleteDone), Date() < end { try await Task.sleep(for: .milliseconds(10)) }
        #expect(box.flushDone && box.deleteDone)
        try await flusher.value
        #expect(server.bodies("drafts/updateCreation").isEmpty)
        #expect(server.bodies("drafts/deleteCreation").isEmpty)
    }

    /// A flush (Send) waits for a write already in flight instead of returning over it: the write
    /// consumed the edits before the flush ran, and the create must not go out from a half-saved
    /// draft (or skip a save that lands after it).
    @Test func flushWaitsForAWriteAlreadyInFlight() async throws {
        let server = CreationFakeServer()
        server.slowUpdate = .seconds(1)
        let s = store(server)
        await s.load()
        s.setText("hello")
        s.setProjectPath("/p/app")
        await waitDebounce()
        #expect(server.bodies("drafts/updateCreation").count == 1)
        let box = DoneBox()
        let flusher = Task { try await s.flush(); box.flushDone = true }
        await settle()
        #expect(box.flushDone == false)
        try await flusher.value
        #expect(box.flushDone == true)
        // The flush did not start a second save behind the first one's back.
        #expect(server.bodies("drafts/updateCreation").count == 1)
        #expect(s.unsaved == false)
    }

    /// A write already in flight that is refused fails the flush (Send keeps the draft): the
    /// refusal must reach the send, not land after the create went out.
    @Test func aFailedInFlightSaveThrowsAndKeepsTheDraftUnsaved() async throws {
        let server = CreationFakeServer()
        server.slowUpdate = .seconds(1)
        server.failures["drafts/updateCreation"] = APIError.http(400, "\"Input validation failed\"")
        let s = store(server)
        await s.load()
        s.setText("hello")
        s.setProjectPath("/p/app")
        await waitDebounce()
        #expect(server.bodies("drafts/updateCreation").count == 1)
        let flusher = Task { try await s.flush() }
        await settle()
        await #expect(throws: APIError.rejected("Input validation failed")) { try await flusher.value }
        // Nothing was created: the record stays absent, and the edits are still due.
        #expect(server.record == nil)
        #expect(s.saveError == "Input validation failed")
    }

    /// An edit typed while a write was in flight is newer than that write's batch: when the
    /// write is refused, the retry saves the edit, not the refused batch's older value.
    @Test func anEditTypedDuringAFailedWriteSurvivesIt() async throws {
        let server = CreationFakeServer()
        server.slowUpdate = .seconds(1)
        server.failingUpdatesFrom = 1
        let s = store(server)
        await s.load()
        s.setText("older")
        s.setProjectPath("/p/app")
        await waitDebounce()
        #expect(server.bodies("drafts/updateCreation").count == 1)
        // While the first write runs (and will be refused), the user edits the same field.
        s.setText("newer")
        try await Task.sleep(for: .milliseconds(2_200))
        await settle()
        #expect(s.saveError == "Input validation failed")
        // The refusal is transient: a further edit corrects it, and the retry saves the
        // newer text, not the refused batch's older one.
        server.failingUpdatesFrom = nil
        server.slowUpdate = nil
        s.setProjectPath("/p/app2")
        await waitDebounce()
        try await Task.sleep(for: .milliseconds(400))
        await settle()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 2)
        #expect(saves.last?["text"]?.string == "newer")
        #expect(saves.last?["projectPath"]?.string == "/p/app2")
        #expect(s.unsaved == false)
    }

    /// A load that failed writes nothing and never restarts its own write task (the spin bug):
    /// queued edits wait, and a later successful load resumes them explicitly.
    @Test func aFailedLoadNeitherSpinsNorWritesUntilItRetries() async throws {
        let server = CreationFakeServer()
        server.failures["drafts/getCreation"] = APIError.http(500, "\"Server error\"")
        let s = store(server)
        await s.load()
        s.setText("hello")
        s.setProjectPath("/p/app")
        await waitDebounce()
        await settle()
        try await Task.sleep(for: .milliseconds(400))
        await settle()
        #expect(server.bodies("drafts/updateCreation").isEmpty)
        // Flush still returns promptly instead of hanging on the queue.
        let box = DoneBox()
        let flusher = Task { try await s.flush(); box.flushDone = true }
        let end = Date().addingTimeInterval(2)
        while !box.flushDone, Date() < end { try await Task.sleep(for: .milliseconds(10)) }
        #expect(box.flushDone)
        #expect(server.bodies("drafts/updateCreation").isEmpty)
        // The load answers on retry: the queued edits go out as the fresh create.
        server.failures.removeValue(forKey: "drafts/getCreation")
        await s.load()
        try await Task.sleep(for: .milliseconds(2_200))
        await settle()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 1)
        #expect(saves.first?["text"]?.string == "hello")
        #expect(saves.first?["projectPath"]?.string == "/p/app")
        #expect(s.unsaved == false)
    }

    /// A load that answers after the user typed (or attached) keeps those edits authoritative:
    /// the record fills only untouched fields, and what the screen shows is exactly what saves.
    @Test func aLateLoadKeepsTheEditsTypedWhileItRan() async throws {
        let server = CreationFakeServer()
        server.record = record(text: "stored")
        var storedWithFile = record(text: "stored")
        if case .object(var o) = storedWithFile {
            o["attachments"] = .array([.object(["id": .string("remote-1"), "mediaType": .string("image/png"),
                                                "kind": .string("provider"), "url": .string("data:image/png;base64,REM")])])
            storedWithFile = .object(o)
        }
        server.record = storedWithFile
        server.slowGet = .milliseconds(500)
        let s = store(server)
        let loader = Task { await s.load() }
        // The edits land while the load runs; both fields go pending.
        s.setText("typed")
        s.addAttachments([DraftAttachment(kind: .provider(url: "data:image/png;base64,AAA"),
                                          mediaType: "image/png", filename: nil)])
        await loader.value
        #expect(s.text == "typed")
        #expect(s.attachments.count == 1 && s.attachments.first?.id != "remote-1")
        await waitDebounce()
        let saves = server.bodies("drafts/updateCreation")
        #expect(saves.count == 1)
        #expect(saves.first?["text"]?.string == "typed")
        #expect(saves.first?["attachments"]?.array?.count == 1)
        #expect(s.unsaved == false)
    }

    /// Send frees up even when a pick's load returns fewer files than it picked: the
    /// announced count comes off when the load answers, and the returned ones as each read ends.
    @Test func sendFreesUpWhenALoadReturnsFewerFilesThanPicked() {
        var n = NewChatView.processingAfterLoad(3, picked: 3, returned: 1, oversized: 0)
        #expect(n == 1)
        n = max(0, n - 1)
        #expect(n == 0)
        // Oversized files come off with the load: they are never read further.
        #expect(NewChatView.processingAfterLoad(3, picked: 3, returned: 3, oversized: 2) == 1)
    }

    /// A reconnect (a re-authenticated credential or a changed address) repoints the cached
    /// draft's client: its next save goes to the fresh endpoint, and the edit the stale client
    /// could not save stays in the draft for it.
    @Test func aReconnectRepointsTheCachedDraftAndItsNextSaveSucceeds() async throws {
        @MainActor final class Hits {
            var calls: [(port: Int?, update: Bool, body: JSONValue?)] = []
            func add(_ req: URLRequest) async {
                let data = req.httpBody ?? Data()
                calls.append((req.url?.port, req.url?.path.contains("updateCreation") == true, JSONValue.parse(data)))
            }
            func updates() -> [(port: Int?, body: JSONValue?)] { calls.filter { $0.update }.map { ($0.port, $0.body) } }
        }
        let hits = Hits()
        func client(_ port: Int, updateSucceeds: Bool) -> APIClient {
            APIClient(baseURL: URL(string: "http://127.0.0.1:\(port)")!, credential: ServerCredential.token("t"),
                      transport: HTTPTransport { req in
                          await hits.add(req)
                          if !updateSucceeds, req.url?.path.contains("updateCreation") == true {
                              return (Data(#"{"error":"Unauthorized"}"#.utf8),
                                      HTTPURLResponse(url: req.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!)
                          }
                          let data: JSONValue = req.url?.path.contains("updateCreation") == true
                              ? ["success": true, "data": ["record": ["id": .string("ios-1"), "createdAt": .number(1_000)]]]
                              : ["success": true, "data": ["id": .string("ios-1"), "text": .string("old"), "attachments": [],
                                                           "projectPath": .string("/p/app"), "subProjectPath": .null, "createdAt": .number(1_000),
                                                           "manualName": .string(""), "ai": .object([:]), "intent": .object([:]),
                                                           "auto": .object([:]), "execution": .null]]
                          return (try JSONEncoder().encode(data),
                                  HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                      })
        }
        let s = CreationDraftStore(draftId: "ios-1", client: client(1, updateSucceeds: false))
        await s.load()
        #expect(hits.calls.first?.port == 1)
        s.setText("typed")
        await waitDebounce()
        // The stale client's credential is expired: the save fails and the edit stays due.
        #expect(hits.updates().count == 1 && hits.updates().first?.port == 1)
        #expect(s.text == "typed" && s.saveError != nil)
        // The reconnect hands out a fresh client: the next edit's retry saves through it.
        s.setClient(client(2, updateSucceeds: true))
        s.setText("typed now")
        await waitDebounce()
        let updates = hits.updates()
        #expect(updates.count == 2 && updates.last?.port == 2)
        #expect(updates.last?.body?["text"]?.string == "typed now")
        #expect(s.saveError == nil && s.unsaved == false)
    }

    private static let serversFixture = """
    [{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000},
     {"id":"b","name":"B","baseURL":"http://b.test/","tokenLast4":"oken","addedAt":786000001}]
    """
}

extension FirstSendTests {
    private func pending(_ name: String) -> DraftAttachment {
        DraftAttachment(kind: .pendingFile(dataBase64: Data("file".utf8).base64EncodedString(), sizeBytes: 4),
                        mediaType: "text/plain", filename: name)
    }

    /// A staged file that fails fails closed: nothing sends, and everything comes back for the
    /// workspace composer to restore (the provider one rides, the file stays pending).
    @Test func aStagingFailureFailsClosedWithoutSending() async throws {
        var calls: [String] = []
        let provider = DraftAttachment(kind: .provider(url: "data:image/png;base64,AAA"), mediaType: "image/png", filename: nil)
        let file = pending("notes.txt")
        let result = await FirstSend.run({ procedure, _ in
            calls.append(procedure)
            if procedure == "workspace/stageAttachment" { throw APIError.rejected("read-only filesystem") }
            return .null
        }, workspaceId: "ws", message: "hello", options: [:], attachments: [provider, file])
        #expect(!calls.contains("workspace/sendMessage"))
        #expect(result?.reason == "Failed to save attached file(s) into the workspace. notes.txt: read-only filesystem")
        #expect(result?.text == "hello")
        #expect(result?.attachments == [provider, file])
    }

    /// The send carries the provider attachments as file parts and the staged ones as the
    /// `<attached-files>` notice appended to the text.
    @Test func theSendCarriesFilePartsAndTheStagedNotice() async throws {
        var sent: JSONValue?
        let provider = DraftAttachment(kind: .provider(url: "data:image/png;base64,AAA"), mediaType: "image/png", filename: "pic.png")
        let file = pending("notes.txt")
        let result = await FirstSend.run({ procedure, body in
            switch procedure {
            case "workspace/stageAttachment":
                return ["success": true, "data": ["filename": "notes.txt", "mediaType": "text/plain", "sizeBytes": 4, "stagedPath": "/ws/staged/1-notes.txt"]]
            case "workspace/sendMessage":
                sent = body
                return ["success": true]
            default: return .null
            }
        }, workspaceId: "ws", message: "hello", options: [:], attachments: [provider, file])
        #expect(result == nil)
        #expect(sent?["options"]?["fileParts"]?.array?.count == 1)
        #expect(sent?["options"]?["fileParts"]?.array?.first?["url"]?.string == "data:image/png;base64,AAA")
        let notice = try #require(sent?["message"]?.string)
        #expect(notice.hasPrefix("hello"))
        #expect(notice.contains("<attached-files>"))
        #expect(notice.contains("/ws/staged/1-notes.txt"))
        #expect(StagedAttachmentNotice.parse(notice).text == "hello")
    }

    /// A refusal hands the provider attachments and the staged ones back, without the notice.
    @Test func aRefusedSendHandsBackProviderAndStaged() async throws {
        var sent = false
        let provider = DraftAttachment(kind: .provider(url: "data:image/png;base64,AAA"), mediaType: "image/png", filename: nil)
        let file = pending("notes.txt")
        let result = await FirstSend.run({ procedure, _ in
            switch procedure {
            case "workspace/stageAttachment":
                return ["success": true, "data": ["filename": "notes.txt", "mediaType": "text/plain", "sizeBytes": 4, "stagedPath": "/ws/staged/1-notes.txt"]]
            case "workspace/sendMessage":
                sent = true
                throw APIError.rejected("Model not available")
            default: return .null
            }
        }, workspaceId: "ws", message: "hello", options: [:], attachments: [provider, file])
        #expect(sent)
        #expect(result?.reason == "Model not available")
        #expect(result?.text == "hello")
        #expect(result?.attachments.count == 2)
        #expect(result?.attachments.contains { $0.filePart != nil } == true)
        #expect(result?.attachments.contains { a in
            if case .staged(let path, _) = a.kind { return path == "/ws/staged/1-notes.txt" }
            return false
        } == true)
    }

    /// A hand-off restores into the workspace draft once: a second one (a reopened chat, or the
    /// failure arriving after a restore) adds nothing, and the notice's staged files, which
    /// parse without their ids, do not double against the same file by path.
    @Test func aHandedOffFirstSendRestoresOnce() {
        let d = ComposerDraft(workspaceId: "ws", call: { _, _ in .null })
        d.applyEvent(["type": "snapshot", "drafts": [[
            "scope": ["kind": "workspace", "workspaceId": "ws"], "text": "", "attachments": [], "revision": 1,
            "pendingSends": [],
        ]]])
        let staged = DraftAttachment(kind: .staged(stagedPath: "/ws/staged/1-a.txt", sizeBytes: 3), mediaType: "text/plain", filename: "a.txt")
        let pending = DraftAttachment(kind: .pendingFile(dataBase64: "ZmlsZQ", sizeBytes: 4), mediaType: "text/plain", filename: "b.txt")
        let notice = StagedAttachmentNotice.append("hello", [staged])
        d.restoreUnsentFirst(notice, attachments: [staged, pending])
        #expect(d.text == "hello")
        #expect(d.attachments.count == 2)
        // The same hand-off again: the notice parses fresh ids each time, the path still matches.
        d.restoreUnsentFirst(notice, attachments: [staged, pending])
        #expect(d.text == "hello")
        #expect(d.attachments.count == 2)
        // A desktop hand-off that already holds the same staged file under a different id.
        let desktop = DraftAttachment(id: DraftAttachment.newId(), kind: .staged(stagedPath: "/ws/staged/1-a.txt", sizeBytes: 3),
                                      mediaType: "text/plain", filename: "a.txt")
        d.restoreUnsentFirst(notice, attachments: [desktop])
        #expect(d.attachments.count == 2)
        // Its provider attachments dedup by id.
        let provider = DraftAttachment(kind: .provider(url: "data:image/png;base64,AAA"), mediaType: "image/png", filename: nil)
        d.restoreUnsentFirst("hello", attachments: [provider])
        #expect(d.attachments.count == 3)
        d.restoreUnsentFirst("hello", attachments: [provider])
        #expect(d.attachments.count == 3)
    }
}
