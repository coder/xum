import Foundation

/// The web creation flow's first send (AppModel.startFirstSend): no draft entry, but a client send
/// id, so a failure that is not the server's own refusal can be looked up.
enum FirstSend {
    typealias Call = (String, JSONValue?) async throws -> JSONValue

    /// Why the first message did not send, with its text for the chat to restore through its own
    /// draft (a write from here would race the open chat's writes); nil when it went in.
    static func run(_ call: Call, workspaceId id: String, message: String, options: [String: JSONValue],
                    sendId: String = UUID().uuidString.lowercased(),
                    lookupDelay: @escaping (Int) -> Duration = { .seconds(1 << $0) }) async -> (reason: String, text: String)? {
        var opts = options
        opts["sendId"] = .string(sendId)
        do {
            try await call("workspace/sendMessage", ["workspaceId": .string(id), "message": .string(message), "options": .object(opts)])
            return nil
        } catch APIError.rejected(let reason) {
            return (reason, message)
        } catch {
            // The reply only comes at turn end, so a dropped connection often cuts a turn the
            // server took. The lookup refuses the id if it has not arrived, so the answer is final.
            for attempt in 0..<3 {
                if attempt > 0 { try? await Task.sleep(for: lookupDelay(attempt - 1)) }
                guard let v = try? await call("workspace/getSendStatus", ["workspaceId": .string(id), "sendIds": [.string(sendId)]]) else { continue }
                let status = (v["data"] ?? v)["statuses"]?.array?.first { $0["sendId"]?.string == sendId }?["status"]?.string
                if status == "accepted" || status == "pending" { return nil }
                break
            }
            return (error.localizedDescription, message)
        }
    }
}
