import Foundation
import Observation

/// The web creation flow's draft (src/browser/stores/CreationDraftStore.ts): one backend record
/// per server (`<xumRoot>/creation-drafts/<draftId>.json`), owned by the "new workspace" composer.
/// One active editor per draft is the contract: there is deliberately no subscription or revision,
/// so another client's changes show after a reload and concurrent saves of one field are
/// last-write-wins. Text and attachments can be megabytes, so saves are partial and the save
/// reply never carries them (`CREATION_DRAFT_CONTENT_FIELDS`).
@Observable
final class CreationDraftStore {
    typealias Call = (String, JSONValue?) async throws -> JSONValue

    /// Per-install id: generated once per server and kept in UserDefaults, since it becomes the
    /// record's file name on the backend (`DRAFT_ID_PATTERN`). The draft is independent of the
    /// project: changing the picker is an ordinary update of the same draft.
    let draftId: String
    private var call: Call

    private(set) var text = ""
    private(set) var attachments: [DraftAttachment] = []
    private(set) var projectPath: String?
    private(set) var subProjectPath: String?
    /// Whether the backend answered a load. An edit made before that is kept and joined onto the
    /// record once it arrives (the web's hydration barrier); nothing is written before it, since
    /// the write would replace a draft another client already holds.
    private(set) var loaded = false
    /// The load failed (a network blip, or a server without the route): the draft is an
    /// enhancement, so nothing is written or deleted and Send goes ahead from the composer's
    /// in-memory text. A later load retries.
    private(set) var loadFailed = false
    /// A delete is removing the record (the create succeeded): a load a reopened sheet makes
    /// meanwhile starts empty instead of hydrating what is being removed, and edits hold back
    /// until the delete settles, so they cannot race its retries.
    private var deleting = false
    /// Nil while the store is clean; otherwise what the last save refused or lost with.
    private(set) var saveError: String?

    /// Generated once per server and kept beside the app's other per-server device state.
    static func draftId(defaults: UserDefaults, serverID: String) -> String {
        let key = "xum.creationDraftId.\(serverID)"
        if let saved = defaults.string(forKey: key) { return saved }
        let id = "ios-" + UUID().uuidString.lowercased()
        defaults.set(id, forKey: key)
        return id
    }

    init(draftId: String, call: @escaping Call) {
        self.draftId = draftId
        self.call = call
    }

    convenience init(draftId: String, client: APIClient) {
        self.init(draftId: draftId, call: { try await client.call($0, $1) })
    }

    /// Reconnects the store's calls to a fresh client (a re-authenticated credential or a changed
    /// address hands one out on every reconnect): the next load or save uses it, so persistence
    /// does not keep an expired token or an obsolete endpoint until the app restarts. Local
    /// content and pending edits stay.
    func setClient(_ client: APIClient) {
        call = { try await client.call($0, $1) }
    }

    private var scope: JSONValue { ["kind": "creation", "draftId": .string(draftId)] }

    /// What the user wrote: text or an attachment (the web's hasCreationDraftContent, without a
    /// typed name, which iOS does not offer). A blank draft is never saved, so it adds no row to
    /// the desktop sidebar.
    var hasContent: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty
    }

    /// Whether a save is due: edits the backend has not confirmed. Send waits for it.
    var unsaved: Bool { pendingSave != nil || writing != nil }

    /// Whether the store may write at all right now: a load that has not answered (or failed),
    /// a delete in flight. A write would race the state these settle; an edit waits instead of
    /// restarting a task (the spin bug this class once had).
    private var writingDisallowed: Bool { !loaded || loadFailed || deleting }

    // MARK: - Load

    /// Reads the stored record, null when the backend has none yet. A failure marks the store
    /// `loadFailed`: edits are kept but never written, and Send goes ahead without the draft.
    func load() async {
        if deleting {
            // The create succeeded and the record is going: the reopened sheet starts empty,
            // and its edits make a fresh record once the delete settles.
            loaded = true
            return
        }
        let v: JSONValue
        do { v = try await call("drafts/getCreation", ["scope": scope]) }
        catch { loadFailed = true; return }
        loadFailed = false
        generation += 1
        let record = v["data"] ?? v
        guard record != .null, record["id"]?.string == draftId else {
            loaded = true
            // The record is gone (the desktop deleted or consumed it): what this store still
            // holds of it is stale (the sheet would restore deleted text), and partial updates
            // would be refused ("This draft was deleted"), bricking the draft. It becomes an
            // unpersisted draft again: the store may not have written anything (a save's reply
            // was only lost), so `maybeSaved` clears too and the next save is a full create
            // again. Fields an unsaved edit touched stay (they are newer than what was
            // deleted), the rest returns to blank.
            if persisted || maybeSaved {
                persisted = false
                maybeSaved = false
                stored = nil
                createdAt = 0
                if pendingSave?["text"] == nil { text = "" }
                if pendingSave?["attachments"] == nil { attachments = [] }
                if pendingSave?["projectPath"] == nil { projectPath = nil }
                if pendingSave?["subProjectPath"] == nil { subProjectPath = nil }
            }
            resumeWrites()
            return
        }
        let remote = record["text"]?.string ?? ""
        loaded = true
        persisted = true
        stored = record
        createdAt = record["createdAt"]?.double ?? nowMs()
        // Fields edited while this load ran are newer than the stored record: their local
        // values stay, and the pending save keeps carrying what the screen shows. The record
        // fills only the fields no edit touched. A clean local text is a previous load's copy
        // of the record: the fresh record replaces it exactly (the web's fetch() does), so an
        // edit another client made since shows instead of joining behind stale content.
        let pending = pendingSave
        if pending?["text"] == nil {
            text = remote
        }
        if pending?["attachments"] == nil {
            attachments = (record["attachments"]?.array ?? []).compactMap(DraftAttachment.init(json:))
        }
        if pending?["projectPath"] == nil {
            projectPath = record["projectPath"]?.string
        }
        if pending?["subProjectPath"] == nil {
            subProjectPath = record["subProjectPath"]?.string
        }
        resumeWrites()
    }

    /// Edits made while no write was allowed start saving now. The debounced task that
    /// scheduled them was cancelled by startWrite's no-op, so without this they wait until
    /// the next edit (or never, on a failed load, which is fine: nothing is written there).
    private func resumeWrites() {
        guard pendingSave != nil, saveError == nil else { return }
        saveTask?.cancel()
        saveTask = Task { [weak self] in
            try? await Task.sleep(for: Self.saveDelay)
            guard !Task.isCancelled else { return }
            self?.startWrite()
        }
    }

    // MARK: - Edits

    func setText(_ t: String) {
        guard text != t else { return }
        text = t
        scheduleSave(["text": .string(t)])
    }

    func addAttachments(_ added: [DraftAttachment]) {
        guard !added.isEmpty else { return }
        attachments += added
        scheduleSave(["attachments": .array(attachments.map(\.json))])
    }

    func removeAttachment(_ id: String) {
        let before = attachments
        attachments.removeAll { $0.id == id }
        guard attachments.count != before.count else { return }
        scheduleSave(["attachments": .array(attachments.map(\.json))])
    }

    func setProjectPath(_ path: String?) {
        guard projectPath != path else { return }
        projectPath = path
        scheduleSave(["projectPath": path.map { .string($0) } ?? .null])
    }

    func setSubProjectPath(_ path: String?) {
        guard subProjectPath != path else { return }
        subProjectPath = path
        scheduleSave(["subProjectPath": path.map { .string($0) } ?? .null])
    }

    // MARK: - Save

    static let saveDelay: Duration = .milliseconds(300)
    /// Delete retries give up here. The web keeps retrying forever; a failed delete resurfaces
    /// the sent text as a desktop row, which is loud enough to notice without a forever task.
    static let deleteLimit = 5
    static func retryDelay(_ attempt: Int) -> Duration { .milliseconds(min(250 * (1 << attempt), 5_000)) }

    /// The fields due to be saved: each edit replaces its field, later edits win.
    private var pendingSave: [String: JSONValue]?
    /// Bumped on every edit and every answered load: a submission captured before a bump is an
    /// older generation, and the delete that follows its create leaves what the newer one (a
    /// reopened sheet's edit or load) now owns in place.
    private var generation = 0
    /// A save waiting for its debounce.
    private var saveTask: Task<Void, Never>?
    /// The save in flight, or nil when none is due. One at a time, and never cancelled: the
    /// backend may already have it.
    private var writing: Task<Void, Never>?
    /// Whether the backend holds a record (a load found one, or a save may have created it).
    private var persisted = false
    /// A refused save wrote nothing; a lost reply may have written the record, so a delete still
    /// goes out even after the draft was emptied again.
    private var maybeSaved = false
    /// The stored record's fields as this store last knew them (the save reply's `record`, its
    /// content fields filled in from this save), so a delete retry removes the record only while
    /// it still holds this.
    private var stored: JSONValue?
    /// When the record was created (sent in a create; the backend keeps it on later saves).
    private var createdAt: Double = 0

    private func scheduleSave(_ field: [String: JSONValue]) {
        pendingSave = (pendingSave ?? [:]).merging(field) { _, new in new }
        generation += 1
        // An edit may correct a refused save: try again with it.
        saveError = nil
        saveTask?.cancel()
        saveTask = Task { [weak self] in
            try? await Task.sleep(for: Self.saveDelay)
            guard !Task.isCancelled else { return }
            self?.startWrite()
        }
    }

    private func startWrite() {
        saveTask?.cancel()
        saveTask = nil
        guard writing == nil, pendingSave != nil else { return }
        writing = Task { [weak self] in await self?.runWrite() }
    }

    /// Saves every local change now and waits until they are confirmed. Throws when a save was
    /// refused, so Send keeps the draft instead of creating from an unsaved one. A load that
    /// failed saves nothing and returns (the draft is an enhancement), and so does a create
    /// with no project yet: the send needs a project anyway, so there is nothing to protect.
    func flush() async throws {
        if loadFailed { return }
        guard loaded else { throw APIError.rejected("The draft could not be loaded") }
        // A delete in flight or a create holding back for its project: the composer's own
        // content is what the send carries, so there is nothing to wait for. A write already
        // in flight is awaited too: it took pendingSave before this call, and its failure
        // must reach the send, not land after the create went out.
        while pendingSave != nil || writing != nil {
            guard saveError == nil, !waitingForProject, !deleting else { break }
            startWrite()
            while let w = writing {
                _ = await w.value
                if writing == w { writing = nil }
            }
        }
        if let saveError { throw APIError.rejected(saveError) }
    }

    /// Whether a create is holding its fields back until the sheet's project lands (the schema's
    /// projectPath requires one): nothing is written, so there is nothing to wait for.
    private var waitingForProject: Bool {
        pendingSave != nil && !persisted && !maybeSaved && (projectPath ?? "").isEmpty
    }

    /// A blank draft that is not stored has nothing to save; a stored one saves its cleared
    /// content, so the desktop row does not keep the text after the composer emptied.
    private func fieldsToSave() -> [String: JSONValue]? {
        // A delete in flight holds the edits back: a write now would race its conditioned
        // retries and could lose the record they are about to rebuild.
        guard var fields = pendingSave, loaded, !loadFailed, !deleting else { return nil }
        pendingSave = nil
        guard persisted || maybeSaved || hasContent else { return nil }
        if !persisted && !maybeSaved {
            // A create with no project yet holds its fields back: the schema's projectPath
            // requires one, and the sheet adopts its auto-selection once the load answers.
            // setProjectPath schedules the save that writes them.
            guard !(projectPath ?? "").isEmpty else { pendingSave = fields; return nil }
            // Create: every field but the id (the schema's required ones included).
            fields = [
                "projectPath": .string(projectPath ?? ""), "subProjectPath": subProjectPath.map { .string($0) } ?? .null,
                "createdAt": .number(createdAt == 0 ? nowMs() : createdAt),
                "text": .string(text), "attachments": .array(attachments.map(\.json)),
                "manualName": .string(""), "ai": .object([:]), "intent": .object([:]), "auto": .object([:]),
                "execution": .null,
            ]
        }
        return fields
    }

    /// Saves one batch, then the edits that came in while it ran; a refusal stops the run.
    private func runWrite() async {
        while saveError == nil, let fields = fieldsToSave() {
            let savedText = fields["text"] ?? .string(text)
            let savedAttachments = fields["attachments"] ?? .array(attachments.map(\.json))
            do {
                let reply = try await call("drafts/updateCreation", .object(fields.merging(["scope": scope]) { _, new in new }))
                let record = reply["data"] ?? reply
                persisted = true
                // The reply leaves out the content fields: what the backend holds is this save's
                // content (edits made since wait in pendingSave for the next batch).
                if var saved = record["record"]?.object {
                    saved["text"] = savedText
                    saved["attachments"] = savedAttachments
                    stored = .object(saved)
                }
                createdAt = record["createdAt"]?.double ?? createdAt
                saveError = nil
            } catch {
                // A refused save (bad request) wrote nothing; anything else may have written it.
                if !Self.isSaveRefusal(error) { maybeSaved = true }
                // The edits that came in while this write ran are newer than `fields`: for a
                // field both hold, the edit wins and the refused batch only adds its other keys.
                pendingSave = fields.merging(pendingSave ?? [:]) { _, newer in newer }
                saveError = APIError.plainMessage(error) ?? error.localizedDescription
            }
        }
        writing = nil
        // An edit whose debounce fired while the last write ran finds startWrite a no-op here;
        // it is due after all (an edit may also correct a refusal, which cleared saveError).
        // No restart while writing is disallowed (a failed load, a delete in flight): those
        // states resume writes explicitly on load or delete completion, so a tail restart here
        // would spin forever on a store that may never become writable.
        if pendingSave != nil, saveError == nil, !waitingForProject, !writingDisallowed { startWrite() }
    }

    /// The backend refuses every creation draft save with a bad request (`CreationDraftRejectedError`).
    private nonisolated static func isSaveRefusal(_ error: Error) -> Bool {
        guard let e = error as? APIError, case .http(let code, _) = e else { return false }
        return code == 400
    }

    // MARK: - Delete

    /// What a submitted create consumed, captured between the send's flush and the create: the
    /// delete that follows the success removes exactly this, so an edit made while the create
    /// ran (the sheet dismissed and reopened) survives as the fresh draft.
    struct Submission {
        let record: JSONValue?
        let text: String
        let attachments: [DraftAttachment]
        let projectPath: String?
        let subProjectPath: String?
        /// The store's generation when this was captured: the delete compares it against the
        /// store's now, so it clears only content this submission still owns.
        let generation: Int
    }

    func submissionSnapshot() -> Submission {
        Submission(record: stored, text: text, attachments: attachments, projectPath: projectPath, subProjectPath: subProjectPath, generation: generation)
    }

    /// Removes the record the submission wrote and drops its content. A newer generation (an
    /// edit or load a reopened sheet made after the submission) keeps the store ready and its
    /// project: nothing reloads a still-open sheet, so clearing its state would stop autosaves
    /// and fail every later Send. Its submitted content clears; a field edited since stays,
    /// and once the delete settles its pending save rebuilds the record (or keeps the one a
    /// newer save already rebuilt). Never throws: every attempt carries `ifStored` (the record
    /// as the submission knew it, the first one included), so a save that landed after the
    /// submission keeps it, and a lost reply retries on the same condition: it cannot remove
    /// content the submission did not write.
    func delete(submission: Submission?) async {
        await deleteRecord(submission)
        resumeWrites()
    }

    private func deleteRecord(_ submission: Submission?) async {
        deleting = true
        defer { deleting = false }
        saveTask?.cancel()
        saveTask = nil
        if let s = submission, generation != s.generation {
            // A newer generation owns the store: a reopened sheet edited or loaded since the
            // submission. It stays ready (loaded, its project) and keeps what it edited; only
            // content the submission still owns clears.
            if text == s.text { text = "" }
            if attachments == s.attachments { attachments = [] }
        } else {
            // The store still holds the submitted generation (no edit or load since; nil is
            // the legacy full clear): the create consumed its content, so everything clears
            // and a reopened sheet starts from a load.
            pendingSave = nil
            text = ""
            attachments = []
            projectPath = nil
            subProjectPath = nil
            loaded = false
        }
        if loadFailed {
            // The load failed: nothing was written, so there is no record to remove.
            return
        }
        // Let a save in flight land first, so it cannot recreate the record after the delete.
        while let w = writing {
            _ = await w.value
            if writing == w { writing = nil }
        }
        // Nothing this store ever sent could have written a record: a refused save writes
        // nothing and any other failure marked maybeSaved. The delete would be a backend no-op.
        guard persisted || maybeSaved else { return }
        maybeSaved = false
        persisted = false
        let condition = submission?.record ?? stored
        stored = nil
        for attempt in 0..<Self.deleteLimit {
            do {
                var body: [String: JSONValue] = ["scope": scope]
                if let condition { body["ifStored"] = condition }
                _ = try await call("drafts/deleteCreation", .object(body))
                return
            } catch {
                if attempt + 1 < Self.deleteLimit { try? await Task.sleep(for: Self.retryDelay(attempt)) }
            }
        }
    }

    private func nowMs() -> Double { (Date().timeIntervalSince1970 * 1000).rounded() }
}