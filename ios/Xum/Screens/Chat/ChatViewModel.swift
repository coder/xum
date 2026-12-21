import Foundation
import Observation

/// One presentation of a chat. The transcript can outlive the view, but its panels, plan
/// and send preparation belong to this presentation and the server it opened on.
@Observable
final class ChatViewModel {
    let store: ChatStore
    let info: WorkspaceInfoStore
    let lineStore: ActivityLineStore
    let prBadge: PRBadgeStore?
    let choices: ComposerChoiceMemory
    private let client: APIClient
    private(set) var planFile: (toolId: String, content: String)?
    /// The draft is still visible while waiting on reviews. A prior send completing must
    /// not release the lock on the next one.
    private(set) var preparingSend: UUID?

    init?(workspaceId: String, model: AppModel) {
        guard let client = model.servers.currentClient, let store = model.chatStore(workspaceId) else { return nil }
        self.client = client
        self.store = store
        choices = model.composerChoices
        let workspace = model.list?.workspace(workspaceId)
        info = WorkspaceInfoStore(workspaceId: workspaceId, client: client, artifactWrites: model.artifactWrites)
        lineStore = ActivityLineStore(workspaceId: workspaceId, client: client)
        // A side chat shares its parent's checkout and shows no badges, so it probes nothing.
        prBadge = workspace?.isSideChat == true ? nil : PRBadgeStore(workspaceId: workspaceId, runtimeKind: workspace?.runtime ?? .local, client: client)
        info.projectPath = workspace?.projectPath
        info.taskTrunkBranch = workspace?.raw["taskTrunkBranch"]?.string
    }

    func loadPlanFile() async {
        guard let toolId = store.latestPlanToolId else { return }
        var delay = Duration.seconds(1)
        while !Task.isCancelled {
            if let plan = try? await WorkspaceActions.plan(store.workspaceId, call: client.call) {
                if store.latestPlanToolId == toolId, !Task.isCancelled { planFile = (toolId, plan.content) }
                return
            }
            try? await Task.sleep(for: delay)
            delay = min(delay * 2, .seconds(30))
        }
    }

    /// `/model` can rewrite the provider's custom list. Read it fresh before that read-modify-write.
    func prepareModelSelection(_ id: String, typed: String, model: AppModel) async -> Bool {
        guard choices === model.composerChoices else { return false }
        store.draft.setText("")
        let settings = model.serverSettings
        var providers = try? await settings.perform(ProviderCalls.getConfig)
        guard choices === model.composerChoices else { return false }
        do {
            switch SlashCommands.modelSet(id, providers: providers, providersLoadFailed: providers == nil,
                                          builtIns: model.builtInModels) {
            case .refuse(let reason): throw APIError.rejected(reason)
            case .apply(let save):
                if let save {
                    _ = try await settings.perform(ModelCalls.setModels(save.provider, save.models))
                    providers = try await settings.perform(ProviderCalls.getConfig)
                }
            }
            guard choices === model.composerChoices else { return false }
            if let providers { model.providersChanged(providers) }
            guard model.offersModel(id) else { throw APIError.rejected("This server does not offer \(id).") }
            return true
        } catch {
            store.draft.restore(typed)
            store.report(error.localizedDescription)
            return false
        }
    }

    private static let editReviewPrefix = "edit-review-"
    private static let restoredReviewPrefix = "restored-review-"

    /// What the composer shows and sends: the edited message's notes while editing, a taken-back
    /// queued message's notes, else the notes attached from the Changes tab.
    var composerReviews: [ReviewNote] {
        let prefix = store.editing == nil ? Self.restoredReviewPrefix : Self.editReviewPrefix
        guard let own = store.editing.map(\.reviews) ?? store.restoredReviews else {
            return info.reviewState.attached.filter { !store.heldReviewIds.contains($0.id) }
        }
        return own.enumerated().compactMap { i, data in
            ReviewNote(json: ["id": .string(prefix + String(i)), "status": "attached", "data": data])
        }
    }

    func removeReview(_ id: String, delete: Bool) {
        if id.hasPrefix(Self.editReviewPrefix), let i = Int(id.dropFirst(Self.editReviewPrefix.count)) {
            store.removeEditReview(at: i)
        } else if id.hasPrefix(Self.restoredReviewPrefix), let i = Int(id.dropFirst(Self.restoredReviewPrefix.count)) {
            store.removeRestoredReview(at: i)
        } else {
            Task {
                let state = info.reviewState
                let ok = delete ? await state.delete(id) : await state.setStatus([id], .pending)
                if !ok { store.report("The review note was not changed: \(state.error ?? "Unknown error")") }
            }
        }
    }

    private func settleSent(_ reviews: [ReviewNote], restored: Bool, accepted: Bool) async {
        let ids = reviews.map(\.id).filter { !$0.hasPrefix(Self.editReviewPrefix) && !$0.hasPrefix(Self.restoredReviewPrefix) }
        if accepted, !ids.isEmpty, await info.reviewState.setStatus(ids, .checked) == false {
            store.report("The sent review notes could not be checked off, so they are still attached to the next message.")
        }
        store.releaseReviews(reviews.map(\.id), restored: restored, refused: !accepted)
    }

    /// readReviewsForSend: a new message waits for the review state to load, so it does not leave
    /// out notes it has not seen yet; if they never load it sends none and says so.
    private func reviewsForSend(editReviews: [ReviewNote]?) async -> [ReviewNote] {
        if let editReviews { return editReviews }
        let state = info.reviewState
        if let attached = await state.attachedForSend() { return attached.filter { !store.heldReviewIds.contains($0.id) } }
        store.report("Review notes could not be loaded, so none were attached. They are kept; send them once they load.")
        return []
    }

    /// A message, a skill's message or a one-shot: the notes it takes are held until the backend settles it.
    /// `aiSelectionIntent` is a deliberate pick captured before its send consumed it (ChatView's dispatch).
    func sendMessage(typed: String, message: String? = nil, metadata: JSONValue?, attachments: [DraftAttachment],
                     options: [String: JSONValue], dispatch: QueuedMessage.DispatchMode, aiSelectionIntent: JSONValue? = nil,
                     oneShot: SlashCommands.OneShot? = nil) {
        let editReviews = store.editing != nil || store.restoredReviews != nil ? composerReviews : nil
        let restored = store.editing == nil && store.restoredReviews != nil
        let token = UUID()
        preparingSend = token
        let release: @MainActor () -> Void = { if self.preparingSend == token { self.preparingSend = nil } }
        Task {
            let reviews = await reviewsForSend(editReviews: editReviews)
            store.holdReviews(reviews.map(\.id), restored: restored)
            let sent = try? await store.send(typed, message: message, metadata: metadata, attachments: attachments, reviews: reviews.map(\.data),
                                             options: options, dispatch: dispatch, oneShot: oneShot, aiSelectionIntent: aiSelectionIntent,
                                             taken: release, settled: { await self.settleSent(reviews, restored: restored, accepted: $0) })
            if sent != true { await settleSent(reviews, restored: restored, accepted: false) }
            release()
        }
    }
}
