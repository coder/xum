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

        /// `destination` is the SSH server of the clone URL the user typed. The server sends every
        /// pending SSH request of any operation, without its origin, so the phone states what it
        /// knows (this clone's host) without claiming the request comes from it. The prompt text
        /// can be written by a remote host to look local, so the phone's lines come first.
        func message(destination: String?) -> String {
            switch kind {
            case let .hostKey(host, keyType, fingerprint, prompt):
                let lead = prompt.isEmpty ? "The authenticity of host \(host) cannot be established." : prompt
                return "\(lead)\n\n\(keyType) key fingerprint:\n\(fingerprint)\n\nAccepting will add the host to your known_hosts file."
            case .credential(let prompt, _):
                let clone = destination.map { "This clone connects to \($0). " } ?? ""
                return "\(clone)SSH requests from any connection on the server appear here, so this one may not come "
                    + "from the clone, and a remote host can write its text. Answer only if you expect it.\n\nSSH asks:\n\(prompt)"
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

    /// parseCloneTransport's SSH endpoint of a clone URL (`[user@]host:path`, or `ssh://`,
    /// `git+ssh://` and `ssh+git://` URLs), with its port when not 22; nil for any other URL.
    nonisolated static func destination(cloneURL: String) -> String? {
        let url = cloneURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if url.wholeMatch(of: /^[a-zA-Z]:[\\\/].*/) != nil { return nil }
        if url.firstMatch(of: /^[a-zA-Z][a-zA-Z0-9+.\-]*:\/\//) != nil {
            guard let c = URLComponents(string: url), let scheme = c.scheme?.lowercased(),
                  ["ssh", "git+ssh", "ssh+git"].contains(scheme), let host = c.host, !host.isEmpty else { return nil }
            return c.port.map { $0 == 22 ? host : "\(host):\($0)" } ?? host
        }
        guard let m = url.wholeMatch(of: /(?:[a-zA-Z0-9._\-]+@)?(\[[^\]]+\]|[^:\/\s][^:\/\s]*):(.+)/) else { return nil }
        return String(m.1)
    }

    /// SshPromptDialog's FIFO queue. An answer takes its prompt off at once (an alert closes
    /// itself); a failed answer puts it back with the reason, unless the server already finished
    /// that request, whose answer could no longer count.
    struct Queue: Equatable {
        private(set) var pending: [Prompt] = []
        private var finished: Set<String> = []
        private var failure: (id: String, message: String)?

        var front: Prompt? { pending.first }
        /// The failure of the front prompt's own answer, never an earlier prompt's.
        var error: String? { failure.flatMap { $0.id == front?.id ? $0.message : nil } }

        mutating func apply(_ event: Event) {
            switch event {
            case .request(let p):
                if !finished.contains(p.id), !pending.contains(where: { $0.id == p.id }) { pending.append(p) }
            case .removed(let id):
                finished.insert(id)
                pending.removeAll { $0.id == id }
            }
        }

        mutating func answering(_ id: String) {
            pending.removeAll { $0.id == id }
            if failure?.id == id { failure = nil }
        }

        mutating func failed(_ p: Prompt, _ message: String) {
            guard !finished.contains(p.id) else { return }
            failure = (p.id, message)
            if !pending.contains(where: { $0.id == p.id }) { pending.insert(p, at: 0) }
        }

        static func == (a: Queue, b: Queue) -> Bool {
            a.pending == b.pending && a.finished == b.finished && a.failure?.id == b.failure?.id && a.failure?.message == b.failure?.message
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
