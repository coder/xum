import Foundation

/// SshPromptDialog.tsx's side of `ssh.prompt`: while a subscriber is open the server asks it to
/// accept an unknown host key or enter a credential; with none, git's SSH question fails at once.
enum SSHPrompts {
    struct Prompt: Equatable, Identifiable {
        var id: String
        var kind: Kind

        enum Kind: Equatable {
            case hostKey(host: String, keyType: String, fingerprint: String, prompt: String)
            case credential(prompt: String, secret: Bool)
        }

        var title: String {
            if case .hostKey = kind { "Unknown SSH Host" } else { "SSH Authentication Required" }
        }

        var message: String {
            switch kind {
            case let .hostKey(host, keyType, fingerprint, prompt):
                let lead = prompt.isEmpty ? "The authenticity of host \(host) cannot be established." : prompt
                return "\(lead)\n\n\(keyType) key fingerprint:\n\(fingerprint)\n\nAccepting will add the host to your known_hosts file."
            case .credential(let prompt, _):
                return prompt
            }
        }

        /// The answer a dismissal sends, so the server's git stops waiting.
        var declined: String {
            if case .hostKey = kind { "no" } else { "" }
        }
    }

    enum Event: Equatable {
        case request(Prompt)
        case removed(String)

        init?(_ json: JSONValue) {
            guard let id = json["requestId"]?.string else { return nil }
            switch (json["type"]?.string, json["kind"]?.string) {
            case ("removed", _):
                self = .removed(id)
            case ("request", "host-key"):
                self = .request(Prompt(id: id, kind: .hostKey(host: json["host"]?.string ?? "", keyType: json["keyType"]?.string ?? "",
                                                            fingerprint: json["fingerprint"]?.string ?? "", prompt: json["prompt"]?.string ?? "")))
            case ("request", "credential"):
                self = .request(Prompt(id: id, kind: .credential(prompt: json["prompt"]?.string ?? "", secret: json["secret"]?.bool ?? true)))
            default:
                return nil
            }
        }
    }

    /// The web's FIFO queue: a repeated request is not queued twice.
    static func apply(_ event: Event, to queue: inout [Prompt]) {
        switch event {
        case .request(let p): if !queue.contains(where: { $0.id == p.id }) { queue.append(p) }
        case .removed(let id): queue.removeAll { $0.id == id }
        }
    }

    /// Runs `body` with the prompt subscription open, so the server has a responder before
    /// `body` reaches SSH. A server without the route still runs `body`.
    static func answering<T>(_ client: APIClient, onEvent: @escaping @MainActor (Event) -> Void,
                             _ body: () async -> T) async -> T {
        let gate = Gate()
        let listener = Task {
            do {
                for try await json in client.subscribe("ssh/prompt/subscribe", opened: { gate.open() }) {
                    if let event = Event(json) { onEvent(event) }
                }
            } catch {}
            gate.open()
        }
        defer { listener.cancel() }
        await withTaskCancellationHandler { await gate.wait() } onCancel: { listener.cancel() }
        return await body()
    }

    /// `ssh.prompt.respond`; an error Result keeps the prompt for another try, as the web does.
    static func respond(_ client: APIClient, id: String, response: String) async throws {
        do {
            try await client.call("ssh/prompt/respond", ["requestId": .string(id), "response": .string(response)])
        } catch APIError.rejected(let message) {
            throw ProjectManagement.Failure(message: message)
        }
    }

    @MainActor private final class Gate {
        private var isOpen = false
        private var waiters: [CheckedContinuation<Void, Never>] = []

        func open() {
            guard !isOpen else { return }
            isOpen = true
            waiters.forEach { $0.resume() }
            waiters = []
        }

        func wait() async {
            if isOpen { return }
            await withCheckedContinuation { waiters.append($0) }
        }
    }
}
