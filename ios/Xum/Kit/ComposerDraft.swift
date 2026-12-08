import Foundation
import Observation

/// One workspace composer's draft, kept the way the web client's DraftStore keeps it
/// (src/browser/stores/DraftStore.ts), so a phone send and a desktop send are the same operation:
///
/// - The text is the backend draft (`drafts.*`), shared with every other client of the server.
/// - A send is first recorded in the draft (`drafts.beginSend`, idempotent by send id), then sent
///   with `workspace.sendMessage`. That reply only answers when the turn ends and is never the
///   outcome: the backend's answer for the send id is (`drafts.resolveSends`, which asks
///   `workspace.getSendStatus`). Accepted drops the retained text, not accepted makes it visible
///   in the draft again, pending (queued, held, running) waits.
/// - An id is never looked up while its request is in flight: a lookup that reaches the receiver
///   first makes it refuse that send for good.
/// - An unknown answer (another backend process) moves the entry to the current receiver and
///   re-sends the same id with the same request; a failed lookup is retried. Bounded backoff;
///   once it runs out, a send that never showed in the chat is reported as not sent.
@Observable
final class ComposerDraft {
    struct PendingSend: Hashable, Sendable {
        var sendId: String
        var receiverId: String
        var text: String
        var request: JSONValue
        /// Draft attachments the send took, in send order (provider ones are its file parts).
        var attachmentIds: [String] = []
    }

    typealias Call = (String, JSONValue?) async throws -> JSONValue
    typealias Subscribe = (String) -> AsyncThrowingStream<JSONValue, Error>

    let workspaceId: String
    /// The visible text (without the text pending sends retain).
    private(set) var text = ""
    private(set) var pendingSends: [PendingSend] = []
    /// Whether a server view of the draft has arrived. Until then an edit is kept but not
    /// written: the write would replace a draft another client already holds.
    private(set) var loaded = false
    /// Every attachment the draft holds with its payload, the ones pending sends retain included.
    private(set) var attachments: [DraftAttachment] = []
    /// The composer's attachments: those no pending send retains.
    var visibleAttachments: [DraftAttachment] {
        let hidden = Set(pendingSends.flatMap(\.attachmentIds)).union(taken)
        return hidden.isEmpty ? attachments : attachments.filter { !hidden.contains($0.id) }
    }
    /// Sends whose last answer was unknown or a failed lookup: still being resolved.
    var unresolvedCount: Int { pendingSends.filter { isUnresolved($0.sendId) }.count }
    /// A send the backend did not accept, with its reason (its text is back in the composer).
    var onNotAccepted: ((_ reason: String, _ sendId: String) -> Void)?
    /// A send reported as not sent that the backend took after all (its copy left the composer).
    var onSentAfterAll: ((_ sendId: String) -> Void)?
    /// Where given-up sends are kept past this draft (UserDefaults in the app).
    var givenUpLedger = GivenUpLedger.memory()

    static let retryLimit = 5
    static let writeDelay: Duration = .milliseconds(400)

    private let call: Call
    private let subscribeStream: Subscribe?
    private var scope: JSONValue { ["kind": "workspace", "workspaceId": .string(workspaceId)] }
    private var revision: Double = 0
    /// Bumped on every local edit; `savedEdit` is the edit the backend has.
    private var edit = 0
    private var savedEdit = 0
    /// The same for the attachment list, which is written on its own (the web's partial writes).
    private var attachEdit = 0
    private var savedAttachEdit = 0
    /// Attachments a send in flight took: hidden before its draft write answers.
    private var taken: Set<String> = []
    private var loadingPayloads = false
    /// The payloads are unknown: no view yet, or a metadata list being read again. An add or
    /// remove meanwhile waits here and applies onto the loaded list (the web's
    /// queuedAttachmentUpdates), since applied onto the partial one it would drop saved files.
    private var payloadsPending = true
    private var queuedAttachmentUpdates: [([DraftAttachment]) -> [DraftAttachment]] = []
    private var writeTask: Task<Void, Never>?
    /// The write on its way: one at a time, and never cancelled, since the server may have it
    /// already (DraftStore.drain).
    private var writing: Task<Void, Never>?
    /// The newest server view (a push, snapshot or write reply), as DraftStore keeps it: a write
    /// reply older than a push that came first shows the push once the write is saved.
    private var serverView: JSONValue?
    private var subscription: Task<Void, Never>?
    private var receiverId: String?
    private var issuing: Set<String> = []
    private var lookingUpReceiver = false
    /// The web's send mark (#6405, #6585): the text the last edit wrote while a send looks up its
    /// receiver, whether every edit since the tap only appended to the sent text, and whether the
    /// user edited it some other way.
    private var sendMark: (last: String, intact: Bool, edited: Bool)?
    private var resending: [String: String] = [:]
    /// First sends whose request may not have reached their receiver yet (send id: receiver).
    private var unconfirmed: [String: String] = [:]
    /// A send between its tap and its request: Stop waits for it to reach `unconfirmed`.
    private var startingSend = false
    private var startWaiters: [CheckedContinuation<Void, Never>] = []
    private var lastStatus: [String: String] = [:]
    /// Answers for sends whose reply just came back, kept until their sender reads them (the
    /// draft view drops a resolved entry, and with it its `lastStatus`).
    private var settling: [String: String?] = [:]
    /// Sends whose draft write reply was lost: shown again here, possibly still held by the backend.
    private var undone: [String: PendingSend] = [:]
    /// Sends the user removed from the queue: their text and attachments go once the backend
    /// gives them back to the draft, and their refusal is not reported.
    private var discarded: [String: PendingSend] = [:]
    private var discardedIds: Set<String> = []
    /// Sends whose lookups ran out without an answer (#8338): reported as not sent, their text
    /// and a copy of their attachments (new ids: the backend refuses a send of retained ones)
    /// back in the composer, never sent again. The backend may still hold one, so it is looked up
    /// as before, and the copy here goes once the backend says it took it.
    private var givenUp: [String: GivenUp] = [:]
    private struct GivenUp {
        var send: PendingSend
        /// Original attachment id: id of its copy in the composer.
        var copies: [String: String]
        var phase: GivenUpLedger.Phase = .given
        /// The edits a write has to save: the restore (given) or the removal of the copy (taken,
        /// returned), whose record goes once saved. Nil: saved.
        var unsavedAt: (text: Int, attachments: Int)? = (.max, .max)
        /// Adopted with its restore or removal not saved: done again once the attachment
        /// payloads are there.
        var redoPending = false
    }
    /// Send ids a chat row or the queue showed, before this draft loaded too: their requests
    /// reached a receiver.
    private var seen: Set<String> = []
    private var savedLedger: [String: GivenUpLedger.Entry]?
    /// A replay reached `caught-up`: a row it did not show is not coming.
    private var replayed = false
    private var resolving: Task<Void, Never>?
    private var rerun = false
    private var retryTask: Task<Void, Never>?
    private var retryAttempt = 0
    private var retriesStopped = false
    var retryDelay: (Int) -> Duration = { .milliseconds(min(1000 * (1 << $0), 16_000)) }

    init(workspaceId: String, call: @escaping Call, subscribe: Subscribe? = nil) {
        self.workspaceId = workspaceId
        self.call = call
        self.subscribeStream = subscribe
    }

    convenience init(workspaceId: String, client: APIClient) {
        self.init(workspaceId: workspaceId, call: { try await client.call($0, $1) },
                  subscribe: { client.subscribe($0) })
        givenUpLedger = .defaults(workspaceId)
    }

    private var dirty: Bool { edit != savedEdit }

    /// What the backend does not have yet: the text (cleared text included), the attachment
    /// list, the attachment edits still waiting for payloads, and whether the text was typed over
    /// a loaded draft. A closing store hands it to the next one, as the web's long-lived
    /// DraftStore keeps both.
    struct Unsaved {
        var text: String?
        var attachments: [DraftAttachment]?
        var queuedAttachmentUpdates: [([DraftAttachment]) -> [DraftAttachment]] = []
        var overLoaded: Bool
    }

    var unsaved: Unsaved? {
        guard dirty || attachmentsDirty || !queuedAttachmentUpdates.isEmpty else { return nil }
        return Unsaved(text: dirty ? text : nil, attachments: attachmentsDirty ? visibleAttachments : nil,
                       queuedAttachmentUpdates: queuedAttachmentUpdates, overLoaded: loaded)
    }
    /// A handed-over edit made over a loaded draft: on load it replaces the stored text, as the
    /// web's long-lived DraftStore writes its unsaved edit over the server's.
    private var carriedOverLoaded = false
    private var attachmentsDirty: Bool { attachEdit != savedAttachEdit }

    // MARK: - Lifecycle

    func start() {
        guard subscription == nil, let subscribeStream else { return }
        subscription = Task { [weak self] in
            var backoff: UInt64 = 1
            while !Task.isCancelled {
                do {
                    guard let stream = self.map({ _ in subscribeStream("drafts/subscribe") }) else { return }
                    for try await ev in stream {
                        backoff = 1
                        self?.applyEvent(ev)
                    }
                } catch {
                    if Task.isCancelled { return }
                }
                try? await Task.sleep(nanoseconds: backoff * 1_000_000_000)
                backoff = min(backoff * 2, 15)
            }
        }
    }

    func stop() {
        subscription?.cancel()
        subscription = nil
        retryTask?.cancel()
        retryTask = nil
    }

    /// Reads the stored draft (also the pending sends a reload left) and resolves them.
    func load() async {
        do {
            let v = try await call("drafts/get", ["scope": scope])
            applyView(v)
        } catch {}
        triggerResolution(afterStop: true)
    }

    func applyEvent(_ ev: JSONValue) {
        switch ev["type"]?.string {
        case "snapshot":
            let mine = (ev["drafts"]?.array ?? []).first { $0["scope"]?["workspaceId"]?.string == workspaceId }
            if let mine {
                applyView(mine)
            } else if loaded {
                // No revision says whether this predates a write of ours that just landed: read it.
                Task { [weak self] in
                    guard let self, let v = try? await call("drafts/get", ["scope": scope]) else { return }
                    applyView(v)
                }
            } else {
                applyDeleted(revision: nil)
            }
        case "changed" where ev["scope"]?["workspaceId"]?.string == workspaceId:
            applyView(ev)
        case "deleted" where ev["scope"]?["workspaceId"]?.string == workspaceId:
            applyDeleted(revision: ev["revision"]?.double)
        default:
            break
        }
    }

    /// A server view of the draft. A newer revision replaces the pending sends; the text too,
    /// unless a local edit is not saved yet (the local write then wins, as on the web).
    private func applyView(_ v: JSONValue) {
        guard let r = v["revision"]?.double, r >= revision else { return }
        revision = r
        serverView = v
        let first = !loaded
        loaded = true
        pendingSends = (v["pendingSends"]?.array ?? []).compactMap(Self.pendingSend)
        let remote = v["text"]?.string ?? ""
        if !dirty {
            text = remote
        } else if first {
            // Text set before the draft loaded goes after the stored draft, once.
            if !carriedOverLoaded {
                text = Self.holdsBlocks(remote, text) ? remote : Self.holdsBlocks(text, remote) ? text : Self.join(remote, text)
            }
            scheduleWrite()
        }
        if !attachmentsDirty, let list = v["attachments"]?.array { applyAttachments(list) }
        // A handed-over attachment list replaces the stored one, like handed-over text.
        if first, !dirty, attachmentsDirty { scheduleWrite() }
        dropReturnedDiscards()
        if first { adoptGivenUp() }
        settleGivenUp()
        redoPendingGivenUp()
        if first { dropUnsettledGivenUp() }
        lastStatus = lastStatus.filter { id, _ in pendingSends.contains { $0.sendId == id } }
    }

    /// Sends an earlier draft of this chat gave up (a reopened chat or a relaunch): still not
    /// sent again, and their copies still go once the backend takes or returns them, including
    /// sends another client resolved meanwhile. A restore or a removal of a copy whose write
    /// never landed is done again.
    private func adoptGivenUp() {
        let ledger = givenUpLedger.load()
        savedLedger = ledger
        guard !ledger.isEmpty else { return }
        for (id, e) in ledger {
            let pending = pendingSends.first { $0.sendId == id }
            var g = GivenUp(send: pending ?? PendingSend(sendId: id, receiverId: "", text: e.text, request: .null, attachmentIds: e.attachmentIds),
                            copies: e.copies, phase: e.phase, unsavedAt: e.saved ? nil : (.max, .max))
            g.redoPending = !e.saved && (g.phase != .given || pending != nil)
            givenUp[id] = g
        }
        for id in ledger.keys where seen.contains(id) { takeBack(id) }
        syncLedger()
    }

    /// Adopted work a write never saved, once the attachment payloads are there: restores and
    /// removals of copies.
    private func redoPendingGivenUp() {
        guard !payloadsPending, givenUp.values.contains(where: \.redoPending) else { return }
        for (id, g) in givenUp where g.redoPending && g.phase != .given {
            givenUp[id]?.redoPending = false
            if g.phase == .taken { removeCopy(g) } else { removeReturnedCopy(g) }
            givenUp[id]?.unsavedAt = (edit, attachEdit)
        }
        let ids = pendingSends.map(\.sendId).filter { givenUp[$0]?.redoPending == true }
        for id in ids { givenUp[id]?.redoPending = false }
        restore(ids, onlyMissing: true)
        syncLedger()
    }

    /// Puts given-up sends back in front of the composer, in send order: their texts and copies
    /// of their attachments. `onlyMissing`: what the composer already shows stays as it is.
    private func restore(_ ids: [String], onlyMissing: Bool) {
        guard !ids.isEmpty else { return }
        var texts: [String] = []
        var files: [DraftAttachment] = []
        let shown = Set(visibleAttachments.map(\.id))
        for id in ids {
            guard var g = givenUp[id] else { continue }
            if !onlyMissing || !Self.holdsBlocks(text, g.send.text) { texts.append(g.send.text) }
            for original in g.send.attachmentIds {
                guard let a = attachments.first(where: { $0.id == original }) else { continue }
                let copyId = g.copies[original] ?? DraftAttachment.newId()
                g.copies[original] = copyId
                if !shown.contains(copyId) { var copy = a; copy.id = copyId; files.append(copy) }
            }
            givenUp[id] = g
        }
        // Recorded before the copies show: a relaunch in between must not send them again.
        syncLedger()
        setText(texts.reversed().reduce(text) { Self.join($1, $0) })
        addAttachmentsInFront(files)
        for id in ids { givenUp[id]?.unsavedAt = (edit, attachEdit) }
        syncLedger()
    }

    /// Marks the edits a write saved and keeps the ledger in step: a saved restore makes the
    /// stored draft the truth (an edit of the restored text sticks), a saved removal ends the record.
    private func syncLedger() {
        for (id, g) in givenUp where !g.redoPending {
            guard let r = g.unsavedAt, savedEdit >= r.text, savedAttachEdit >= r.attachments else { continue }
            if g.phase == .given { givenUp[id]?.unsavedAt = nil } else { givenUp.removeValue(forKey: id) }
        }
        let ledger = givenUp.mapValues {
            GivenUpLedger.Entry(text: $0.send.text, attachmentIds: $0.send.attachmentIds, copies: $0.copies, phase: $0.phase, saved: $0.unsavedAt == nil)
        }
        guard ledger != savedLedger else { return }
        savedLedger = ledger
        givenUpLedger.save(ledger)
    }

    /// After a replay, a given-up send the backend no longer holds that neither came back nor
    /// showed a row: its copy stays, as nothing tells which way it went.
    private func dropUnsettledGivenUp() {
        guard replayed, loaded else { return }
        givenUp = givenUp.filter { id, g in g.phase != .given || pendingSends.contains { $0.sendId == id } }
        syncLedger()
    }

    /// The chat's replay reached `caught-up`.
    func replayCaughtUp() {
        replayed = true
        dropUnsettledGivenUp()
    }

    /// A given-up send the backend no longer holds. Taken: its copy here goes. Returned: the
    /// backend put its text and attachments back next to the copy here (the text in front,
    /// unless a write of that copy came after), so the copy goes where both show. With no answer
    /// seen here (another client resolved it), a doubled copy is the return, and a row the take.
    private func settleGivenUp() {
        for (id, g) in givenUp where g.phase == .given && !pendingSends.contains(where: { $0.sendId == id }) {
            if lastStatus[id] == "accepted" {
                takeBack(id)
            } else if removeReturnedCopy(g) || lastStatus[id] == "not-accepted" {
                ended(id, as: .returned)
            }
        }
        syncLedger()
    }

    /// A given-up send that reached the chat after all: its copy leaves the composer.
    private func takeBack(_ sendId: String) {
        guard let g = givenUp[sendId], g.phase == .given else { return }
        removeCopy(g)
        ended(sendId, as: .taken)
        syncLedger()
        onSentAfterAll?(sendId)
    }

    /// The record stays until a write saves the removal of the copy.
    private func ended(_ id: String, as phase: GivenUpLedger.Phase) {
        givenUp[id]?.phase = phase
        givenUp[id]?.redoPending = false
        givenUp[id]?.unsavedAt = (edit, attachEdit)
    }

    private func removeCopy(_ g: GivenUp) {
        setText(Self.removingFirstBlocks(text, g.send.text) ?? Self.removeSentText(text, g.send.text))
        removeCopies(g)
    }

    /// Where the backend's text or attachments show next to the copy, the copy goes (block by
    /// block: the backend puts a batch of refused texts in front of the copies). Whether they did.
    @discardableResult
    private func removeReturnedCopy(_ g: GivenUp) -> Bool {
        let once = Self.removingFirstBlocks(text, g.send.text)
        let doubled = once.map { Self.holdsBlocks($0, g.send.text) } ?? false
        let shown = Set(visibleAttachments.map(\.id))
        let filesBack = g.send.attachmentIds.contains(where: shown.contains)
        if doubled, let once { setText(once) }
        if filesBack { removeCopies(g) }
        return doubled || filesBack
    }

    private func removeCopies(_ g: GivenUp) {
        let copies = Set(g.copies.values)
        guard !copies.isEmpty else { return }
        updateAttachments { $0.filter { !copies.contains($0.id) } }
    }

    private func dropReturnedDiscards() {
        let back = discarded.values.filter { d in !pendingSends.contains { $0.sendId == d.sendId } }
        guard !back.isEmpty else { return }
        for d in back { discarded.removeValue(forKey: d.sendId) }
        let returned = back.filter { lastStatus[$0.sendId] != "accepted" }
        guard !returned.isEmpty else { return }
        setText(withoutSends(returned, text: text, attachments: []).text)
        updateAttachments { [weak self] in self?.withoutSends(returned, text: "", attachments: $0).attachments ?? $0 }
    }

    /// Remove of a queued message: the sends of it this draft retains are dropped, not returned.
    func discardQueued(_ sendIds: [String]) {
        for p in pendingSends where sendIds.contains(p.sendId) {
            discarded[p.sendId] = p
            discardedIds.insert(p.sendId)
        }
    }

    /// The Remove did not go through: the sends come back as usual.
    func keepQueued(_ sendIds: [String]) {
        for id in sendIds {
            discarded.removeValue(forKey: id)
            discardedIds.remove(id)
        }
    }

    private func applyReply(_ v: JSONValue) {
        if let r = v["revision"]?.double, r < revision, let newest = serverView { applyView(newest) } else { applyView(v) }
    }

    /// `drafts.get` lists payloads; writes and events list metadata only, and a list that no
    /// longer matches the loaded payloads is read again (the web's ensurePayloads).
    private func applyAttachments(_ list: [JSONValue]) {
        let full = list.compactMap(DraftAttachment.init(json:))
        if full.count == list.count {
            attachments = full
            payloadsLoaded()
            return
        }
        let keys = list.map(DraftAttachment.metadataKey)
        if attachments.map(\.metadataKey) == keys { return payloadsLoaded() }
        payloadsPending = true
        // Meanwhile show the loaded ones the server still lists.
        let ids = Set(list.compactMap { $0["id"]?.string })
        attachments = attachments.filter { ids.contains($0.id) }
        guard !loadingPayloads else { return }
        loadingPayloads = true
        Task { [weak self] in
            guard let self else { return }
            defer { loadingPayloads = false }
            if let v = try? await call("drafts/get", ["scope": scope]) { applyView(v) }
        }
    }

    private func payloadsLoaded() {
        payloadsPending = false
        let queued = queuedAttachmentUpdates
        queuedAttachmentUpdates = []
        if !queued.isEmpty { replaceVisibleAttachments(queued.reduce(visibleAttachments) { $1($0) }) }
    }

    private func applyDeleted(revision r: Double?) {
        if let r { guard r >= revision else { return }; revision = r }
        let first = !loaded
        loaded = true
        pendingSends = []
        if !dirty { text = "" } else if first { scheduleWrite() }
        if !attachmentsDirty {
            attachments = []
            payloadsLoaded()
        } else if first, !dirty {
            scheduleWrite()
        }
    }

    static func pendingSend(_ v: JSONValue) -> PendingSend? {
        guard let id = v["sendId"]?.string, let receiver = v["receiverId"]?.string, let request = v["request"] else { return nil }
        return PendingSend(sendId: id, receiverId: receiver, text: v["text"]?.string ?? "", request: request,
                           attachmentIds: (v["attachmentIds"]?.array ?? []).compactMap(\.string))
    }

    // MARK: - Typing

    func setText(_ new: String) {
        guard new != text else { return }
        if let m = sendMark {
            let appended = text == m.last && new.hasPrefix(m.last)
            sendMark = (new, m.intact && appended, m.edited || !appended)
        }
        text = new
        edit += 1
        if loaded { scheduleWrite() }
    }

    /// The unsaved edit of a closed store for this workspace (`unsaved`), set before this draft loads.
    func carryOver(_ carried: Unsaved) {
        if let attachments = carried.attachments { setAttachments(attachments) }
        for update in carried.queuedAttachmentUpdates { updateAttachments(update) }
        guard let carriedText = carried.text else { return }
        guard !loaded, carried.overLoaded else { return setText(carriedText) }
        carriedOverLoaded = true
        text = carriedText
        edit += 1
    }

    /// Puts returned text in front of what the composer holds (the web's `restore` mode: a newer
    /// draft typed meanwhile survives).
    func restore(_ restored: String, fileParts: [FilePart] = []) {
        let parsed = StagedAttachmentNotice.parse(restored)
        if !parsed.text.isEmpty { setText(Self.join(parsed.text, text)) }
        addAttachmentsInFront(fileParts.map { DraftAttachment(filePart: $0) } + parsed.attachments)
    }

    /// Replaces the composer's attachments; the ones pending sends retain stay. A replacement
    /// does not depend on payloads still loading, so it drops the queued updates (as the web's).
    func setAttachments(_ visible: [DraftAttachment]) {
        payloadsPending = false
        queuedAttachmentUpdates = []
        replaceVisibleAttachments(visible)
    }

    /// An edit of the visible attachments; it waits while their payloads load.
    private func updateAttachments(_ update: @escaping ([DraftAttachment]) -> [DraftAttachment]) {
        if payloadsPending { return queuedAttachmentUpdates.append(update) }
        replaceVisibleAttachments(update(visibleAttachments))
    }

    private func replaceVisibleAttachments(_ visible: [DraftAttachment]) {
        guard visible != visibleAttachments else { return }
        let hidden = Set(attachments.map(\.id)).subtracting(visibleAttachments.map(\.id))
        attachments = attachments.filter { hidden.contains($0.id) } + visible.filter { !hidden.contains($0.id) }
        attachEdit += 1
        scheduleWrite()
    }

    func addAttachments(_ added: [DraftAttachment]) {
        guard !added.isEmpty else { return }
        updateAttachments { $0 + added }
    }

    func removeAttachment(_ id: String) {
        updateAttachments { $0.filter { $0.id != id } }
    }

    /// A queued message taken back for editing (the web's ChatInput restoreDraft after
    /// `workspace.clearQueue`). Sends this draft still retains come back on their own once the
    /// backend no longer holds them, so only the rest is inserted, in front; a queue holding none
    /// of them replaces the composer's text and attachments, as the web's restore does.
    func restoreQueued(text queued: String, fileParts: [FilePart], sendIds: [String]) {
        let parsed = StagedAttachmentNotice.parse(queued)
        let pending = (text: parsed.text, attachments: fileParts.map { DraftAttachment(filePart: $0) } + parsed.attachments)
        let retained = sendIds.filter { id in pendingSends.contains { $0.sendId == id } }
        if retained.isEmpty {
            setText(pending.text)
            setAttachments(pending.attachments)
            return
        }
        triggerResolution()
        guard retained.count < sendIds.count else { return }
        let rest = withoutRetainedSends(retained, text: pending.text, attachments: pending.attachments)
        setText(Self.join(rest.text, text))
        addAttachmentsInFront(rest.attachments)
    }

    private func addAttachmentsInFront(_ added: [DraftAttachment]) {
        guard !added.isEmpty else { return }
        updateAttachments { added + $0 }
    }

    /// DraftStore.withoutRetainedSends: what a restored input holds beyond these pending sends.
    /// Text goes only where removeSentText finds it, file parts by url, staged files by path.
    func withoutRetainedSends(_ sendIds: [String], text input: String, attachments input2: [DraftAttachment]) -> (text: String, attachments: [DraftAttachment]) {
        withoutSends(pendingSends.filter { sendIds.contains($0.sendId) }, text: input, attachments: input2)
    }

    private func withoutSends(_ sends: [PendingSend], text input: String, attachments input2: [DraftAttachment]) -> (text: String, attachments: [DraftAttachment]) {
        var text = input
        var rest = input2
        for send in sends {
            let message = send.request["message"]?.string ?? send.text
            let without = Self.removeSentText(text, message)
            text = without != text ? without : Self.removeSentText(text, send.text)
            for id in send.attachmentIds {
                guard let a = attachments.first(where: { $0.id == id }) else { continue }
                let match: (DraftAttachment) -> Bool = switch a.kind {
                case .provider(let url): { if case .provider(let u) = $0.kind { u == url } else { false } }
                case .staged(let path, _): { if case .staged(let p, _) = $0.kind { p == path } else { false } }
                case .pendingFile: { _ in false }
                }
                if let i = rest.firstIndex(where: match) { rest.remove(at: i) }
            }
        }
        return (text, rest)
    }

    /// composerDraftText.ts removeSentText: the sent text out of `current`, only at its end or
    /// start on a whitespace boundary.
    nonisolated static func removeSentText(_ current: String, _ sent: String) -> String {
        if current == sent { return "" }
        if sent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return current }
        if current.hasSuffix(sent) {
            let before = String(current.dropLast(sent.count))
            if before.last?.isWhitespace == true { return String(before.reversed().drop(while: \.isWhitespace).reversed()) }
        }
        if current.hasPrefix(sent) {
            let after = String(current.dropFirst(sent.count))
            if after.first?.isWhitespace == true { return String(after.drop(while: \.isWhitespace)) }
        }
        return current
    }

    /// The text a send carries, as the web composer makes it from its input (#5695): a slash
    /// command fully trimmed, else only leading blank lines and trailing whitespace go, so a first
    /// line's indentation (pasted code) stays. The draft takes the input itself, so the backend
    /// finds it whole.
    static func messageText(_ input: String) -> String {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("/") { return trimmed }
        var s = Substring(input)
        while let nl = s.firstIndex(where: \.isNewline), s[..<nl].allSatisfy(\.isWhitespace) { s = s[s.index(after: nl)...] }
        while let last = s.last, last.isWhitespace { s = s.dropLast() }
        return String(s)
    }

    /// Whether `text` holds every paragraph of `part`, in order and next to each other.
    static func holdsBlocks(_ text: String, _ part: String) -> Bool {
        removingFirstBlocks(text, part) != nil
    }

    /// `text` without the first run of `part`'s paragraphs, or nil when it holds none.
    static func removingFirstBlocks(_ text: String, _ part: String) -> String? {
        var hay = text.components(separatedBy: "\n\n")
        let needle = part.components(separatedBy: "\n\n")
        guard !part.isEmpty, needle.count <= hay.count,
              let i = (0...(hay.count - needle.count)).first(where: { Array(hay[$0..<$0 + needle.count]) == needle }) else { return nil }
        hay.removeSubrange(i..<i + needle.count)
        return hay.joined(separator: "\n\n")
    }

    static func join(_ a: String, _ b: String) -> String {
        a.isEmpty ? b : b.isEmpty ? a : a + "\n\n" + b
    }

    private func scheduleWrite() {
        writeTask?.cancel()
        writeTask = Task { [weak self] in
            try? await Task.sleep(for: Self.writeDelay)
            guard !Task.isCancelled else { return }
            // Its own task: cancelling the next debounce must not cancel a write already sent.
            await Task { await self?.flush() }.value
        }
    }

    /// Writes the visible text now (a later edit schedules its own write). Before the draft
    /// loaded nothing is written: that would replace a draft another client holds.
    func flush() async {
        // A waiter can wake before the writer: clearing a finished write here keeps it from
        // awaiting that task again forever.
        while let w = writing {
            await w.value
            if writing == w { writing = nil }
        }
        guard loaded, dirty || attachmentsDirty else { return }
        let t = Task { await write() }
        writing = t
        await t.value
        if writing == t { writing = nil }
    }

    private func write() async {
        let written = edit, writtenAttach = attachEdit
        let wroteText = dirty, wroteAttach = attachmentsDirty
        var body: [String: JSONValue] = ["scope": scope, "basisSends": basisSends]
        if wroteText { body["text"] = .string(text) }
        if wroteAttach { body["attachments"] = .array(visibleAttachments.map(\.json)) }
        do {
            let v = try await call("drafts/update", .object(body))
            if wroteText, edit == written { savedEdit = written }
            if wroteAttach, attachEdit == writtenAttach { savedAttachEdit = writtenAttach }
            syncLedger()
            applyReply(v)
        } catch {
            // Keep the change and try again, as the web store does.
            if (wroteText && edit == written) || (wroteAttach && attachEdit == writtenAttach) { scheduleWrite() }
        }
    }

    /// Writes what the composer holds now and says whether the backend has it (the web's durable
    /// restored draft, before a held copy of the text is dropped).
    func save() async -> Bool {
        guard loaded else { return false }
        let target = edit, targetAttach = attachEdit
        if dirty || attachmentsDirty {
            writeTask?.cancel()
            await flush()
        }
        return savedEdit >= target && savedAttachEdit >= targetAttach
    }

    /// The pending sends this composer's text was written against (BasisSendSchema).
    private var basisSends: JSONValue {
        func ids(_ s: PendingSend) -> JSONValue { .array(s.attachmentIds.map { .string($0) }) }
        var basis: [JSONValue] = pendingSends.map { ["sendId": .string($0.sendId), "text": .string($0.text), "attachmentIds": ids($0)] }
        for u in undone.values where !pendingSends.contains(where: { $0.sendId == u.sendId }) {
            basis.append(["sendId": .string(u.sendId), "text": .string(u.text), "attachmentIds": ids(u), "undone": true])
        }
        return .array(basis)
    }

    // MARK: - Sending

    /// Takes `text` (the composer text at the tap, as the web's pending send keeps it) and
    /// `attachments` out of the composer and sends `message` (by default the trimmed text; a
    /// staged-file notice or a skill invocation overrides it) with the attachments' file parts.
    /// Returns once the draft holds the send (the composer is usable again at once); throws only
    /// when nothing was taken. Whether the backend accepted it arrives later through the draft, and
    /// `onNotAccepted` says why it did not. `taken` runs with the send's id in the step that clears
    /// the composer.
    @discardableResult
    func send(text sentText: String, message: String? = nil, attachments sent: [DraftAttachment] = [], options: [String: JSONValue],
              taken onTaken: (String) -> Void = { _ in }) async throws -> String? {
        // The receiver lookup comes before the text leaves the composer, so a second tap while it
        // runs would send the same text again under another id.
        guard !lookingUpReceiver else { return nil }
        lookingUpReceiver = true
        startingSend = true
        defer {
            startingSend = false
            let w = startWaiters
            startWaiters = []
            w.forEach { $0.resume() }
        }
        sendMark = (text, text == sentText, false)
        retriesStopped = false
        retryAttempt = 0
        let receiver: String
        do {
            receiver = try await currentReceiver()
        } catch {
            lookingUpReceiver = false
            sendMark = nil
            throw error
        }
        lookingUpReceiver = false
        // Keys typed during the lookup follow the sent text: take exactly that prefix, and let
        // the backend repeat that take (localTake) instead of its whitespace rule, which cannot
        // split `hello` from `hellonext`.
        // A text the user replaced or edited before its end is theirs now: the take removes
        // nothing ("edited"), so a duplicate can show but nothing they typed is lost.
        let typedAfter = sendMark.map { $0.intact && $0.last == text } ?? false
        let edited = !typedAfter && sendMark?.edited == true
        sendMark = nil
        let sendId = UUID().uuidString.lowercased()
        var request: [String: JSONValue] = options
        // File parts are rebuilt from the retained attachments, so the request does not store them twice.
        for key in ["sendId", "fileParts", "editMessageId", "historyEditPrecondition", "unfencedEdit"] { request.removeValue(forKey: key) }
        let pending = PendingSend(sendId: sendId, receiverId: receiver, text: sentText,
                                  request: ["message": .string(message ?? Self.messageText(sentText)), "options": .object(request)],
                                  attachmentIds: sent.map(\.id))
        let visible = text
        writeTask?.cancel()
        issuing.insert(sendId)
        // The composer shows what the user types from here on; the draft write takes the sent text.
        let after = typedAfter ? String(visible.dropFirst(sentText.count)) : edited ? visible : ""
        text = after
        onTaken(sendId)
        edit += 1
        let taken = edit
        let missing = sent.filter { a in !attachments.contains { $0.id == a.id } }
        attachments += missing
        self.taken.formUnion(pending.attachmentIds)
        var body: [String: JSONValue] = [
            "scope": scope,
            "pendingSend": ["sendId": .string(sendId), "receiverId": .string(receiver), "text": .string(sentText),
                            "attachmentIds": .array(pending.attachmentIds.map { .string($0) }), "request": pending.request],
            "attachments": .array(sent.map(\.json)),
            "text": .string(visible),
            "basisSends": basisSends,
        ]
        if typedAfter { body["localTake"] = ["kind": "typed-after"] }
        if edited { body["localTake"] = ["kind": "edited"] }
        do {
            let v = try await call("drafts/beginSend", .object(body))
            if edit == taken { savedEdit = taken }
            applyReply(v)
            self.taken.subtract(pending.attachmentIds)
            if dirty || attachmentsDirty { scheduleWrite() }
        } catch {
            issuing.remove(sendId)
            self.taken.subtract(pending.attachmentIds)
            // The write may have landed with its reply lost: show the text again, and let the
            // next write and lookup settle the entry the backend may hold.
            undone[sendId] = pending
            // Keys typed after the take still follow the sent text.
            if edited {
                text = Self.join(sentText, text)
            } else {
                text = !after.isEmpty && text.hasPrefix(after) ? sentText + text : Self.join(visible, text)
            }
            edit += 1
            scheduleWrite()
            throw error
        }
        unconfirmed[sendId] = receiver
        Task { [weak self] in await self?.issue(pending) }
        return sendId
    }

    private func issue(_ send: PendingSend) async {
        var reply: String?
        do {
            _ = try await call("workspace/sendMessage", await sendMessageBody(send))
        } catch {
            reply = error.localizedDescription
        }
        issuing.remove(send.sendId)
        unconfirmed.removeValue(forKey: send.sendId)
        settling[send.sendId] = .some(nil)
        await resolve()
        reportRefusal(send.sendId, reply: reply)
    }

    /// Reads the answer the lookup after an attempt recorded, and reports a refusal once.
    private func reportRefusal(_ sendId: String, reply: String?) {
        let status = settling.removeValue(forKey: sendId) ?? nil
        if status == "not-accepted", !discardedIds.contains(sendId) {
            onNotAccepted?(reply ?? "The server did not take the message.", sendId)
        }
    }

    /// The stored request with its file parts rebuilt from the draft's attachments (read again
    /// when a reload left payloads unloaded), as DraftStore.loadFileParts does.
    private func sendMessageBody(_ send: PendingSend) async -> JSONValue {
        var options = send.request["options"]?.object ?? [:]
        options["sendId"] = .string(send.sendId)
        if !send.attachmentIds.isEmpty {
            if !send.attachmentIds.allSatisfy({ id in attachments.contains { $0.id == id } }),
               let v = try? await call("drafts/get", ["scope": scope]) {
                applyView(v)
            }
            let parts = send.attachmentIds.compactMap { id in attachments.first { $0.id == id }?.filePart }
            if !parts.isEmpty { options["fileParts"] = .array(parts.map(\.json)) }
        }
        return ["workspaceId": .string(workspaceId), "message": send.request["message"] ?? .string(send.text), "options": .object(options)]
    }

    /// The backend process this connection reaches (an empty getSendStatus lookup).
    private func currentReceiver() async throws -> String {
        if let receiverId { return receiverId }
        let v = try await call("workspace/getSendStatus", ["workspaceId": .string(workspaceId), "sendIds": []])
        guard let id = v["data"]?["receiverId"]?.string ?? v["receiverId"]?.string else { throw APIError.decoding }
        receiverId = id
        return id
    }

    /// Whether this composer still retains the send (a restore must not insert it again).
    func retains(_ sendId: String) -> Bool {
        issuing.contains(sendId) || pendingSends.contains { $0.sendId == sendId }
    }

    private func isUnresolved(_ id: String) -> Bool {
        !issuing.contains(id) && (lastStatus[id] == "unknown" || lastStatus[id] == "failed")
    }

    // MARK: - Resolution

    /// Load, reconnect or a new send after Stop re-arm the retries; chat events only look up.
    func triggerResolution(afterStop: Bool = false) {
        if !retriesStopped || afterStop {
            retriesStopped = false
            retryAttempt = 0
        }
        Task { await resolve() }
    }

    /// A chat event that can change a send's status. A user row triggers only for a send pending
    /// here; a replayed one (`lookUp` false) only records that the send arrived.
    func onSendEvent(rowSendIds: [String]? = nil, lookUp: Bool = true) {
        arrive(rowSendIds ?? [])
        guard lookUp, !pendingSends.isEmpty || !undone.isEmpty else { return }
        if let rowSendIds, !pendingSends.contains(where: { rowSendIds.contains($0.sendId) }) { return }
        triggerResolution()
    }

    /// The queue holds these ids, so their requests arrived: a lookup can no longer get ahead of them.
    func onQueuedSends(_ ids: [String]) {
        arrive(ids)
        for id in ids { issuing.remove(id) }
        onSendEvent()
    }

    private func arrive(_ ids: [String]) {
        seen.formUnion(ids)
        for id in ids {
            unconfirmed.removeValue(forKey: id)
            takeBack(id)
        }
    }

    /// One resolution at a time; a trigger during one runs another right after.
    func resolve() async {
        if let resolving {
            rerun = true
            await resolving.value
            if let next = self.resolving { await next.value }
            return
        }
        let t = Task { [weak self] in
            guard let self else { return }
            repeat {
                rerun = false
                await resolveOnce()
            } while rerun
            // In the same step as the last `rerun` check: a trigger after it finds no task and
            // starts its own, instead of joining one that has already ended.
            resolving = nil
        }
        resolving = t
        await t.value
    }

    private func resolveOnce() async {
        let candidates = pendingSends.filter { !issuing.contains($0.sendId) }
        let undoneIds = undone.keys.filter { !issuing.contains($0) }
        guard !candidates.isEmpty || !undoneIds.isEmpty else { return }
        do {
            let v = try await call("drafts/resolveSends", ["scope": scope, "exceptSendIds": .array(issuing.map { .string($0) })])
            if let r = v["receiverId"]?.string { receiverId = r }
            for s in v["statuses"]?.array ?? [] {
                guard let id = s["sendId"]?.string, let status = s["status"]?.string else { continue }
                lastStatus[id] = status
                if settling[id] != nil { settling[id] = .some(status) }
                if status != "unknown" { undone.removeValue(forKey: id) }
            }
        } catch {
            for c in candidates { lastStatus[c.sendId] = "failed" }
        }
        // The backend applied the answers to the draft: read it (the subscription may lag).
        if let v = try? await call("drafts/get", ["scope": scope]) { applyView(v) }
        scheduleRetry()
    }

    private func scheduleRetry() {
        guard retryTask == nil, !retriesStopped else { return }
        guard retryAttempt < Self.retryLimit else { return giveUp() }
        guard pendingSends.contains(where: { isUnresolved($0.sendId) }) else { return }
        let delay = retryDelay(retryAttempt)
        retryAttempt += 1
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            retryTask = nil
            await retrySends()
        }
    }

    /// The retries ran out: a send still without an answer that never showed in the chat is not
    /// sent, so the chat does not wait for it with nothing in flight. A lost draft-write reply
    /// (`undone`) was already reported.
    private func giveUp() {
        let sends = pendingSends.filter { send in
            isUnresolved(send.sendId) && givenUp[send.sendId] == nil && undone[send.sendId] == nil
                && !seen.contains(send.sendId) && !discardedIds.contains(send.sendId)
        }
        for send in sends { givenUp[send.sendId] = GivenUp(send: send, copies: [:]) }
        restore(sends.map(\.sendId), onlyMissing: false)
        for send in sends { onNotAccepted?("The server did not confirm the message.", send.sendId) }
    }

    private func retrySends() async {
        // A refusal of a re-sent message is reported like one of its first attempt.
        var replies: [(sendId: String, reply: String?)] = []
        for send in pendingSends where isUnresolved(send.sendId) && lastStatus[send.sendId] == "unknown" {
            if retriesStopped { break }
            do {
                let receiver = try await currentReceiver()
                if send.receiverId != receiver {
                    // The draft write first: a lookup after the re-send must ask the receiver it went to.
                    let moved = try await call("drafts/setSendReceiver", ["scope": scope, "sendId": .string(send.sendId), "receiverId": .string(receiver)])
                    if moved["present"]?.bool == false { continue }
                }
                // Never sent (lost draft-write reply) or reported as not sent: moving it is
                // enough, the lookup refuses it if it never arrived.
                if undone[send.sendId] != nil || givenUp[send.sendId] != nil { continue }
                // Stop can land during the awaits above.
                if retriesStopped { break }
                issuing.insert(send.sendId)
                resending[send.sendId] = receiver
                defer {
                    issuing.remove(send.sendId)
                    resending.removeValue(forKey: send.sendId)
                }
                var reply: String?
                do {
                    _ = try await call("workspace/sendMessage", await sendMessageBody(send))
                } catch {
                    reply = error.localizedDescription
                }
                settling[send.sendId] = .some(nil)
                replies.append((send.sendId, reply))
            } catch {
                // The lookup below decides what happened to it.
            }
        }
        if !retriesStopped { await resolve() }
        for r in replies { reportRefusal(r.sendId, reply: r.reply) }
    }

    /// Stop: no automatic re-send or lookup until the next load, reconnect or send. A send or
    /// re-send already on its way is looked up at its receiver before the interrupt goes out: one
    /// that has not arrived is refused for good, one that has is where the interrupt reaches it.
    /// A send still before its request is waited for first, so the interrupt cannot overtake it.
    func abortRetries() async {
        retriesStopped = true
        retryTask?.cancel()
        retryTask = nil
        if startingSend { await withCheckedContinuation { startWaiters.append($0) } }
        for (id, receiver) in resending.merging(unconfirmed, uniquingKeysWith: { a, _ in a }) {
            _ = try? await call("workspace/getSendStatus", ["workspaceId": .string(workspaceId), "sendIds": [.string(id)], "receiverId": .string(receiver)])
        }
    }
}

/// Given-up sends of one chat by send id, kept past the draft that gave them up: a reopened chat
/// or a relaunched app must not send them again, and still settles their copies.
struct GivenUpLedger {
    /// Given up with its copy in the composer, or settled with the copy's removal not saved yet.
    enum Phase: String, Codable { case given, taken, returned }

    struct Entry: Codable, Equatable {
        var text: String
        var attachmentIds: [String]
        /// Original attachment id: id of its copy in the composer.
        var copies: [String: String]
        var phase: Phase
        /// A write saved the restore (given) or the removal of the copy (taken, returned).
        var saved: Bool
    }

    var load: () -> [String: Entry]
    var save: ([String: Entry]) -> Void

    static func memory() -> GivenUpLedger {
        final class Box { var value: [String: Entry] = [:] }
        let box = Box()
        return GivenUpLedger(load: { box.value }, save: { box.value = $0 })
    }

    static func defaults(_ workspaceId: String, _ store: UserDefaults = .standard) -> GivenUpLedger {
        let key = "givenUpSends.\(workspaceId)"
        return GivenUpLedger(
            load: { store.data(forKey: key).flatMap { try? JSONDecoder().decode([String: Entry].self, from: $0) } ?? [:] },
            save: { $0.isEmpty ? store.removeObject(forKey: key) : store.set(try? JSONEncoder().encode($0), forKey: key) })
    }
}
