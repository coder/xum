import Foundation
import Observation

/// What the activity line reads beyond the chat stream and the workspace list: the chat's
/// background bashes (BackgroundBashStore), its durable watchers (WatchersList) and its Chat
/// Instructions (additionalSystemContextStore).
@MainActor
@Observable
final class ActivityLineStore {
    typealias Call = @MainActor (String, JSONValue?) async throws -> JSONValue
    typealias Subscribe = @MainActor (String, JSONValue?) -> AsyncThrowingStream<JSONValue, Error>

    let workspaceId: String
    private(set) var processes: [BackgroundProcess] = []
    /// Rows whose terminate is in flight: dimmed, their button a spinner.
    private(set) var terminating: Set<String> = []
    private(set) var lastError: String?
    /// Nil until the first read answers.
    private(set) var instructions: ChatInstructions?
    private(set) var watchers: [Watcher] = []
    /// Watchers whose stop is in flight or not yet reflected in the list.
    private(set) var stoppingWatchers: Set<String> = []
    private(set) var watcherErrors: [String: String] = [:]

    @ObservationIgnored private let call: Call
    @ObservationIgnored private let subscribe: Subscribe

    init(workspaceId: String, call: @escaping Call, subscribe: @escaping Subscribe) {
        self.workspaceId = workspaceId
        self.call = call
        self.subscribe = subscribe
    }

    convenience init(workspaceId: String, client: APIClient) {
        self.init(workspaceId: workspaceId, call: { try await client.call($0, $1) }, subscribe: { client.subscribe($0, $1) })
    }

    var visibleProcesses: [BackgroundProcess] { BackgroundBashes.visible(processes) }

    private var scope: JSONValue { ["workspaceId": .string(workspaceId)] }

    func followBashes() async { await follow("workspace/backgroundBashes/subscribe", apply) }

    func followWatchers() async { await follow("workspace/watchers/subscribe", applyWatchers) }

    /// Follows a full-list subscription until the task is cancelled, again after a drop with the
    /// web store's backoff (1 s doubling to 30 s).
    private func follow(_ procedure: String, _ apply: (JSONValue) -> Void) async {
        var delay: UInt64 = 1
        while !Task.isCancelled {
            do {
                for try await ev in subscribe(procedure, scope) {
                    delay = 1
                    apply(ev)
                }
            } catch {}
            if Task.isCancelled { return }
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            delay = min(delay * 2, 30)
        }
    }

    func apply(_ ev: JSONValue) {
        guard let list = ev["processes"]?.array else { return }
        processes = list.compactMap(BackgroundProcess.init(json:))
        terminating.formIntersection(processes.filter(\.isRunning).map(\.id))
    }

    /// No confirmation, as on the web: the row dims until the process leaves the list.
    func terminate(_ processId: String) async {
        guard processes.contains(where: { $0.id == processId && $0.isRunning }), terminating.insert(processId).inserted else { return }
        do {
            try await call("workspace/backgroundBashes/terminate", ["workspaceId": .string(workspaceId), "processId": .string(processId)])
        } catch {
            terminating.remove(processId)
            lastError = "Could not terminate the process: \(error.localizedDescription)"
        }
    }

    func dismissError() { lastError = nil }

    func applyWatchers(_ ev: JSONValue) {
        guard let list = ev["watchers"]?.array else { return }
        watchers = list.compactMap(Watcher.init(json:))
        let names = Set(watchers.map(\.name))
        stoppingWatchers.formIntersection(names)
        watcherErrors = watcherErrors.filter { names.contains($0.key) }
    }

    /// No confirmation, as on the web. The row stays dimmed until the list drops it, so it does
    /// not flash back between the reply and the next list.
    func stopWatcher(_ name: String) async {
        guard watchers.contains(where: { $0.name == name }), stoppingWatchers.insert(name).inserted else { return }
        watcherErrors[name] = nil
        do {
            _ = try await call("workspace/watchers/stop", ["workspaceId": .string(workspaceId), "name": .string(name)])
        } catch {
            guard stoppingWatchers.remove(name) != nil else { return }
            watcherErrors[name] = "Stop failed: \(error.localizedDescription)"
        }
    }

    func dismissWatcherError(_ name: String) { watcherErrors[name] = nil }

    /// One `getOutput` read after what `buffer` holds.
    func readOutput(_ processId: String, after buffer: BashOutputBuffer) async throws -> JSONValue {
        var body: [String: JSONValue] = ["workspaceId": .string(workspaceId), "processId": .string(processId)]
        body.merge(buffer.request) { $1 }
        let v = try await call("workspace/backgroundBashes/getOutput", .object(body))
        return v["data"] ?? v
    }

    func loadInstructions() async {
        guard let v = try? await call("workspace/getAdditionalSystemContext", scope) else { return }
        instructions = ChatInstructions(json: v)
    }

    /// An edit not yet written, and whether a write is in flight (queueAdditionalSystemContextSave).
    private(set) var pendingInstructions: ChatInstructions?
    private(set) var savingInstructions = false
    private(set) var instructionsSaveError: String?
    /// The newest edit until the server settled it: a read that answers meanwhile holds the text
    /// from before it. Kept after a failed write, so a reopened editor still shows the edit.
    private var unsettledEdit: ChatInstructions?

    /// What a newly opened editor shows: the user's unsettled edit over the server's text.
    var editorInstructions: ChatInstructions? { unsettledEdit ?? instructions }

    /// Queues an edit as it is made, as the web editor does, so the next turn already sends it.
    /// One write at a time; edits made meanwhile coalesce into the next, and each reply is the
    /// settled value.
    func queueInstructions(_ next: ChatInstructions) async {
        pendingInstructions = next
        unsettledEdit = next
        guard !savingInstructions else { return }
        savingInstructions = true
        defer {
            savingInstructions = false
            if instructionsSaveError == nil { unsettledEdit = nil }
        }
        while let next = pendingInstructions {
            pendingInstructions = nil
            guard next != instructions else { continue }
            do {
                let v = try await call("workspace/setAdditionalSystemContext", [
                    "workspaceId": .string(workspaceId), "content": .string(next.content), "enabled": .bool(next.enabled),
                ])
                instructions = ChatInstructions(json: v)
                instructionsSaveError = nil
            } catch {
                instructionsSaveError = "Not saved: \(error.localizedDescription)"
            }
        }
    }
}
