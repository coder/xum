import Foundation

private func outcome(_ s: ServerSettingsStore, _ call: SettingsCall) async throws -> PluginOutcome {
    try await PluginOutcome.of({ try await s.perform($0) }, call)
}

/// Settings > Plugins: the list, update checks, update reviews, component reviews, uninstall
/// and the pending sign-out record (PluginsSettingsSection.tsx). Only one plugin action runs at
/// a time (`busyPlugin`), as on the web.
@MainActor
@Observable
final class PluginsSettingsModel {
    private(set) var items: [PluginListItem]?
    /// List and action errors. Update-check errors live apart: a later list refresh must not
    /// clear a check failure, or an unreachable remote would read as up to date.
    var error: String?
    private(set) var updateCheckError: String?
    private(set) var updateChecks: [String: PluginUpdateCheck] = [:]
    private(set) var checkingUpdates = false
    private(set) var containerLocation: String?
    private(set) var pendingSignOuts: PluginPendingSignOuts?
    private(set) var busyPlugin: String?
    private(set) var installSucceeded = false
    private(set) var reviewQueue = PluginUpdateReviewQueue()
    private(set) var componentReview: PluginUpdateReview?
    private(set) var updateAllRun: PluginUpdateAllResult?
    private(set) var updateAllRunning = false
    var uninstallTarget: String?
    private(set) var signingOut = false
    private(set) var signOutError: String?
    /// Only the latest list or check request may commit: an older answer arriving last would
    /// bring back removed rows or an update badge an update just cleared.
    private var listGeneration = 0
    private var checkGeneration = 0

    var openUpdateReview: PluginUpdateReview? { reviewQueue.open(items) }

    var updateAllCount: Int {
        PluginSettings.updateAllChecks(items, updateChecks).filter { $0.status == .updateAvailable }.count
    }

    var updateAllStatus: PluginStatusMessage? {
        updateAllRun.flatMap { PluginSettings.updateAllStatus($0, waiting: reviewQueue.reviews) }
    }

    var componentReviewNoticeShown: Bool { (items ?? []).contains(where: \.needsReview) }

    /// Update checks are keyed by managed-registry name, so an unmanaged row never shows one.
    func check(_ item: PluginListItem) -> PluginUpdateCheck? { item.managed ? updateChecks[item.name] : nil }

    func item(_ id: String) -> PluginListItem? { items?.first { $0.id == id } }

    /// Section open: the list, the update check and the container path.
    func load(_ s: ServerSettingsStore) async {
        async let list: Void = refresh(s)
        async let checks: Void = checkForUpdates(s)
        if let location = try? await s.perform(PluginCalls.containerLocation).string { containerLocation = location }
        _ = await (list, checks)
    }

    func refresh(_ s: ServerSettingsStore) async {
        listGeneration += 1
        let generation = listGeneration
        do {
            // One call returns the list and the record it was read with (#6627).
            let r = try await s.perform(PluginCalls.listForSettings)
            guard generation == listGeneration else { return }
            pendingSignOuts = PluginPendingSignOuts(json: r["pendingSignOuts"])
            if r["list"]?["success"]?.bool == true {
                items = (r["list"]?["data"]?.array ?? []).compactMap(PluginListItem.init(json:))
                error = nil
            } else {
                items = []
                error = APIClient.resultError(r["list"]?["error"])
            }
        } catch {
            guard generation == listGeneration, !Task.isCancelled else { return }
            items = []
            self.error = error.localizedDescription
        }
    }

    func checkForUpdates(_ s: ServerSettingsStore) async {
        checkGeneration += 1
        let generation = checkGeneration
        checkingUpdates = true
        defer { if generation == checkGeneration { checkingUpdates = false } }
        do {
            let result = try await outcome(s, PluginCalls.checkUpdates)
            guard generation == checkGeneration else { return }
            switch result {
            case .ok(let r):
                let checks = (r["data"]?.array ?? []).compactMap(PluginUpdateCheck.init(json:))
                updateChecks = Dictionary(checks.map { ($0.name, $0) }, uniquingKeysWith: { $1 })
                updateCheckError = nil
            case .refused(let message):
                updateCheckError = message
            }
        } catch {
            if generation == checkGeneration, !Task.isCancelled { updateCheckError = error.localizedDescription }
        }
    }

    /// What a new update run replaces: the shown error, the open reviews and the last status. An
    /// update moves lockedSha, so an open component review would confirm against a stale tree.
    private func startUpdate() {
        error = nil
        reviewQueue.clear()
        updateAllRun = nil
        componentReview = nil
    }

    /// Update: review first. An update without capability changes applies right away; one with
    /// changes opens its review, and only the review's confirmation applies it.
    func update(_ name: String, _ s: ServerSettingsStore) async {
        guard busyPlugin == nil else { return }
        busyPlugin = name
        startUpdate()
        defer { busyPlugin = nil }
        do {
            switch try await outcome(s, PluginCalls.previewUpdate(name)) {
            case .refused(let message):
                error = message
            case .ok(let r):
                guard let review = PluginUpdateReview(json: r["data"]) else { throw APIError.decoding }
                if review.changes.isEmpty {
                    try await applyUpdate(name, consent: nil, settled: nil, s)
                } else {
                    reviewQueue.show([review])
                }
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Apply update: the consent names the reviewed SHAs and only the components the review showed.
    func confirmUpdate(_ review: PluginUpdateReview, _ s: ServerSettingsStore) async {
        guard busyPlugin == nil else { return }
        busyPlugin = review.name
        error = nil
        defer { busyPlugin = nil }
        do {
            try await applyUpdate(review.name, consent: PluginUpdateConsent(review: review), settled: review, s)
        } catch {
            self.error = error.localizedDescription
        }
    }

    func cancelUpdateReview(_ review: PluginUpdateReview) { reviewQueue.settle(review) }

    /// Refreshes whatever the outcome (the swap may be partly visible), then shows the refusal,
    /// since a successful refresh clears the error. The next queued review opens only after that.
    private func applyUpdate(_ name: String, consent: PluginUpdateConsent?, settled: PluginUpdateReview?, _ s: ServerSettingsStore) async throws {
        let result = try await outcome(s, PluginCalls.update(name, consent: consent))
        await refresh(s)
        await checkForUpdates(s)
        switch result {
        case .ok: reviewQueue.settle(settled)
        case .refused(let message): error = message
        }
    }

    func updateAll(_ s: ServerSettingsStore) async {
        guard busyPlugin == nil else { return }
        updateAllRunning = true
        startUpdate()
        let checks = PluginSettings.updateAllChecks(items, updateChecks)
        // The progress keeps `busyPlugin` set, which disables every per-plugin action.
        let result = await PluginSettings.updateAll(checks, perform: { try await s.perform($0) }, onProgress: { self.busyPlugin = $0 })
        await refresh(s)
        await checkForUpdates(s)
        // Reviews and status appear together with the busy state clearing, so no review can be
        // settled while the run still holds it.
        reviewQueue.show(result.reviews)
        updateAllRun = result
        busyPlugin = nil
        updateAllRunning = false
    }

    /// Returns whether the plugin was uninstalled. A refusal keeps the confirmation open.
    @discardableResult
    func uninstall(_ name: String, deletePluginData: Bool, _ s: ServerSettingsStore) async -> Bool {
        guard busyPlugin == nil else { return false }
        busyPlugin = name
        error = nil
        defer { busyPlugin = nil }
        do {
            switch try await outcome(s, PluginCalls.uninstall(name, deletePluginData: deletePluginData)) {
            case .ok:
                uninstallTarget = nil
                await refresh(s)
                reviewQueue.drop(name)
                return true
            case .refused(let message):
                await refresh(s)
                error = message
            }
        } catch {
            self.error = error.localizedDescription
        }
        return false
    }

    private func runAction(_ name: String, _ action: () async throws -> Void) async {
        guard busyPlugin == nil else { return }
        busyPlugin = name
        error = nil
        defer { busyPlugin = nil }
        do {
            try await action()
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Review: the components not reviewed on this install (#6498). With nothing left to review,
    /// the list refreshes instead.
    func openComponentReview(_ name: String, _ s: ServerSettingsStore) async {
        await runAction(name) {
            // A panel open for another plugin must not stay actionable under this one's error.
            componentReview = nil
            switch try await outcome(s, PluginCalls.previewComponentReview(name)) {
            case .refused(let message):
                error = message
            case .ok(let r):
                guard let review = PluginUpdateReview(json: r["data"]) else { throw APIError.decoding }
                componentReview = review.changes.isEmpty ? nil : review
                if review.changes.isEmpty { await refresh(s) }
            }
        }
    }

    func confirmComponentReview(_ review: PluginUpdateReview, _ s: ServerSettingsStore) async {
        await runAction(review.name) {
            let result = try await outcome(s, PluginCalls.confirmComponentReview(review))
            if case .ok = result { componentReview = nil }
            // Refresh first: its success path clears the error.
            await refresh(s)
            switch result {
            case .ok(let r): if let warning = r["data"]?["cleanupWarning"]?.string { error = warning }
            case .refused(let message): error = message
            }
        }
    }

    func closeComponentReview() { componentReview = nil }

    /// The broken record's sign-out: the backend signs out of the plugin servers from the plugin
    /// trees and deletes the record only after that succeeds.
    func signOutPluginServers(_ s: ServerSettingsStore) async {
        signingOut = true
        signOutError = nil
        defer { signingOut = false }
        do {
            switch try await outcome(s, PluginCalls.signOutPluginServers) {
            case .ok: await refresh(s)
            case .refused(let message): signOutError = message
            }
        } catch {
            signOutError = error.localizedDescription
        }
    }

    /// Install feedback belongs to the completed install, not the next attempt.
    func addPanelOpened() { installSucceeded = false }

    func installed(_ s: ServerSettingsStore) async {
        installSucceeded = true
        async let list: Void = refresh(s)
        async let checks: Void = checkForUpdates(s)
        _ = await (list, checks)
    }
}

/// The hooks.json review of one managed plugin (PluginHooksPanel.tsx). Codex trusts each hook by
/// the hash of its exact definition: a hook runs only while trusted and unchanged.
@MainActor
@Observable
final class PluginHooksModel {
    let name: String
    private(set) var data: PluginHooks?
    /// The last load's error and the last decision's error, apart: a refused decision stays
    /// visible after the reload it causes.
    private(set) var loadError: String?
    private(set) var error: String?
    private(set) var busy = true

    init(name: String) { self.name = name }

    func load(_ s: ServerSettingsStore) async {
        do {
            switch try await outcome(s, PluginCalls.getHooks(name)) {
            case .ok(let r):
                // A failed reload clears the list: after a decision, the old review states are stale.
                data = PluginHooks(json: r["data"])
                loadError = data == nil ? APIError.decoding.localizedDescription : nil
            case .refused(let message):
                data = nil
                loadError = message
            }
        } catch {
            data = nil
            loadError = error.localizedDescription
        }
        busy = false
    }

    /// Trust or turn off one hook, then reload either way: a refusal means the definition changed
    /// and must be shown again.
    func decide(_ hook: PluginHook, _ state: PluginHookTrust, _ s: ServerSettingsStore) async {
        guard !busy else { return }
        busy = true
        error = nil
        do {
            let call = PluginCalls.setHookTrust(name, hook: hook, state: state, fileReviewDigest: data?.fileReview?.digest)
            if case .refused(let message) = try await outcome(s, call) { error = message }
        } catch {
            self.error = error.localizedDescription
        }
        await load(s)
    }
}

/// Manage components: which skills and MCP servers of the installed tree are imported
/// (ManageComponentsPanel in PluginsSettingsSection.tsx). No remote fetch.
@MainActor
@Observable
final class PluginComponentsModel {
    static let staleMessage = "The installed plugin or selection changed. Inventory refreshed; review your choices and save again."

    let name: String
    /// The raw baseline (legacy absence included), apart from the visible selection.
    private(set) var inventory: PluginInventory?
    private(set) var selected = PluginImports.empty
    private(set) var error: String?
    private(set) var busy = true
    private(set) var saved = false

    init(name: String) { self.name = name }

    var imported: PluginImports { inventory.map(PluginSettings.effectiveImports) ?? .empty }
    var changes: (added: Int, removed: Int) { PluginSettings.changeCounts(selected: selected, imported: imported) }
    var canSave: Bool { inventory != nil && !busy && changes.added + changes.removed > 0 }

    func select(_ selection: PluginImports) {
        selected = selection
        saved = false
    }

    func load(_ s: ServerSettingsStore) async {
        do {
            switch try await outcome(s, PluginCalls.getComponents(name)) {
            case .ok(let r):
                guard let inv = PluginInventory(json: r["data"]) else { throw APIError.decoding }
                inventory = inv
                selected = PluginSettings.effectiveImports(inv)
            case .refused(let message):
                error = message
            }
        } catch {
            self.error = error.localizedDescription
        }
        busy = false
    }

    func retry(_ s: ServerSettingsStore) async {
        error = nil
        busy = true
        await load(s)
    }

    /// Saves, then reads the inventory back even after a lost response: a transport failure does
    /// not mean the write failed. `onSaved` refreshes the plugin list.
    func save(_ s: ServerSettingsStore, onSaved: () async -> Void) async {
        guard let inventory, canSave else { return }
        busy = true
        error = nil
        saved = false
        defer { busy = false }
        var confirmed = false
        var responseLost = false
        var savedImports: PluginImports? = selected
        var warning: String?
        do {
            switch try await outcome(s, PluginCalls.setComponents(name, inventory: inventory, selected: selected)) {
            case .ok(let r):
                confirmed = true
                warning = r["cleanupWarning"]?.string
                savedImports = PluginImports(json: r["data"]?["importedComponents"])
            case .refused(let message):
                error = message
            }
        } catch {
            responseLost = true
            self.error = error.localizedDescription
        }
        do {
            let current: PluginInventory
            switch try await outcome(s, PluginCalls.getComponents(name)) {
            case .ok(let r):
                guard let inv = PluginInventory(json: r["data"]) else { throw APIError.decoding }
                current = inv
            case .refused(let message):
                throw APIError.rejected(message)
            }
            let sameTree = current.lockedSha == inventory.lockedSha && current.contentHash == inventory.contentHash
            if confirmed || responseLost, sameTree, PluginSettings.sameImports(current.importedComponents, savedImports) {
                self.inventory = current
                selected = PluginSettings.effectiveImports(current)
                saved = true
                error = warning
                await onSaved()
            } else if confirmed || !sameTree || !PluginSettings.sameImports(current.importedComponents, inventory.importedComponents) {
                saved = false
                self.inventory = current
                selected = PluginSettings.effectiveImports(current)
                error = Self.staleMessage
                // A rejected stale save still found newer counts for the list.
                await onSaved()
            }
        } catch {
            let message = error.localizedDescription
            self.error = confirmed
                ? "Components saved, but refreshing failed: \(message). Reopen to read the saved selection."
                : "Could not confirm the saved selection: \(message). Reopen to refresh before retrying."
            if confirmed || responseLost { await onSaved() }
        }
    }
}

/// Add plugin: source → consent preview (or a marketplace's entries) → install (AddPluginPanel).
@MainActor
@Observable
final class PluginAddModel {
    var input = ""
    var ref = ""
    var subpath = ""
    private(set) var busy = false
    private(set) var error: String?
    private(set) var preview: PluginInstallPreview?
    private(set) var marketplace: PluginMarketplaceListing?
    var selected = PluginImports.empty
    /// The Skills CLI choice of Install as: not a managed install.
    private(set) var cliChosen = false
    /// The marketplace entry of the current preview. Its plugin can live in another repository
    /// than the typed source, which the Skills CLI would install from, so it offers no CLI choice.
    private(set) var previewedEntry: String?
    /// A plugin a settings backup lists: it fills the form, and its pinned commit is previewed
    /// when the panel opens.
    private var backupSeed: PluginBackupSeed
    private var seedPreviewed = false

    init(seed: PluginBackupEntry? = nil) {
        backupSeed = PluginBackupSeed(seed)
        let form = PluginBackupReview.seededForm(seed)
        input = form.input
        ref = form.ref
        subpath = form.subpath
    }

    var canPreview: Bool { !busy && !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var cliOffered: Bool {
        guard let preview, previewedEntry == nil else { return false }
        return PluginSettings.offersSkillsCli(input: input, ref: ref, subpath: subpath, skills: preview.skillsCliSkills)
    }

    /// `method`: the Install as choice; nil takes the first method that fits.
    func preview(_ method: PluginInstallMethod?, _ s: ServerSettingsStore) async {
        guard canPreview else { return }
        busy = true
        error = nil
        defer { busy = false }
        await fetch(PluginCalls.preview(input: input, ref: ref, subpath: subpath, method: method), method: method, s)
    }

    /// A backed-up plugin previews itself once; its fields stay editable, so a preview that fails
    /// (a repository that moved, a host that is down) can be fixed by hand.
    func previewBackedUp(_ s: ServerSettingsStore) async {
        guard let entry = backupSeed.entry, !seedPreviewed else { return }
        seedPreviewed = true
        guard let request = PluginBackupReview.previewRequest(entry) else {
            error = PluginBackupReview.notPreviewedMessage(entry)
            return
        }
        busy = true
        error = nil
        defer { busy = false }
        await fetch(request.call, method: request.method, s)
    }

    private func fetch(_ call: SettingsCall, method: PluginInstallMethod?, _ s: ServerSettingsStore) async {
        do {
            switch try await outcome(s, call) {
            case .refused(let message):
                error = message
            case .ok(let r):
                switch PluginSourcePreview(json: r["data"]) {
                case .marketplace(let listing):
                    marketplace = listing
                case .plugin(let next):
                    preview = next
                    previewedEntry = method?.entry
                    // An accepted preview starts a new consent decision; a failed one keeps the choices.
                    selected = PluginBackupReview.selectedComponents(next, backupSeed.seed(for: next))
                case nil:
                    throw APIError.decoding
                }
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Back from a preview: to the marketplace entries when they led here, else to the source.
    func backToSource() {
        preview = nil
        error = nil
        cliChosen = false
    }

    func backFromMarketplace() {
        marketplace = nil
        previewedEntry = nil
        error = nil
    }

    func clearError() { error = nil }

    func pickCurrentMethod() {
        error = nil
        cliChosen = false
    }

    func pickCli() {
        error = nil
        cliChosen = true
    }

    func pickMethod(_ method: PluginInstallMethod, _ s: ServerSettingsStore) async {
        cliChosen = false
        await preview(method, s)
    }

    /// Returns whether the plugin installed.
    func install(_ s: ServerSettingsStore) async -> Bool {
        guard let preview, !busy else { return false }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let source = PluginBackupReview.installSource(preview, backupSeed.seed(for: preview))
            switch try await outcome(s, PluginCalls.install(preview, selected: selected, source: source)) {
            case .ok: return true
            case .refused(let message): error = message
            }
        } catch {
            self.error = error.localizedDescription
        }
        return false
    }
}

/// The Skills CLI method: pick skills, then copy the pinned CLI's command (SkillsCliInstall).
@MainActor
@Observable
final class PluginSkillsCliModel {
    let source: String
    let skills: [String]
    private(set) var selected: [String]
    private(set) var command: String?
    private(set) var error: String?
    private(set) var loading = false

    init(source: String, skills: [String]) {
        self.source = source
        self.skills = skills
        selected = skills
    }

    /// Keeps the skills' order; the shown command names the old selection, so it goes.
    func toggle(_ name: String, _ on: Bool) {
        setSelected(on ? skills.filter { $0 == name || selected.contains($0) } : selected.filter { $0 != name })
    }

    func setSelected(_ next: [String]) {
        command = nil
        selected = next
    }

    func show(_ s: ServerSettingsStore) async {
        guard !loading, !selected.isEmpty else { return }
        loading = true
        error = nil
        command = nil
        defer { loading = false }
        do {
            switch try await outcome(s, PluginCalls.skillsCliCommand(source: source, skills: selected)) {
            case .ok(let r): command = r["data"]?["command"]?.string
            case .refused(let message): error = message
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}
