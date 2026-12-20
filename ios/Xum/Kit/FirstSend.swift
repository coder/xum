import Foundation

/// The web creation flow's first send (AppModel.startFirstSend): no draft entry, but a client send
/// id, so a failure that is not the server's own refusal can be looked up.
enum FirstSend {
    struct Request {
        let message: String
        let model: String
        let agentId: String
        let thinking: ThinkingLevel
        var selection: [String: JSONValue] = [:]
        var attachments: [DraftAttachment] = []

        var options: [String: JSONValue] {
            selection.merging(["model": .string(model), "agentId": .string(agentId), "thinkingLevel": .string(thinking.rawValue)]) { _, new in new }
        }
    }

    /// Why the first message did not send, with what goes back to the chat for the workspace's
    /// draft to restore: the typed text (without the staged-files notice) and the attachments
    /// (provider ones stay native, staged ones keep their worktree path, files that could not be
    /// staged stay pending). Nil when the message went in.
    struct Unsent {
        var reason: String
        var text: String
        var attachments: [DraftAttachment]
    }

    enum SkillDiscovery {
        case loading, failed, loaded([InvocableSkill])

        enum Action { case wait, retry, send }

        func action(for message: String) -> Action {
            if case .loaded = self { return .send }
            guard !InlineSkills.candidates(message).isEmpty else { return .send }
            if case .failed = self { return .retry }
            return .wait
        }

        var skills: [InvocableSkill] {
            if case .loaded(let skills) = self { return skills }
            return []
        }
    }

    static func options(_ selection: [String: JSONValue], message: String, skills: [InvocableSkill]) -> [String: JSONValue] {
        let refs = InlineSkills.refs(in: message, skills: skills)
        guard let metadata = InlineSkills.metadata(selection["muxMetadata"], adding: refs) else { return selection }
        var options = selection
        options["muxMetadata"] = metadata
        // A project skill the creation composer offered may not exist in the new worktree.
        if refs.contains(where: { $0.scope == "project" }) { options["disableWorkspaceAgents"] = true }
        return options
    }

    /// `PendingFileStagingFailure`'s message (pendingFileAttachments.ts), fail closed like the
    /// web: a partial notice would misrepresent the workspace contents.
    nonisolated static func stagingError(_ failures: [(filename: String, error: String)]) -> String {
        let details = failures.map { "\($0.filename): \($0.error)" }.joined(separator: "; ")
        return "Failed to save attached file(s) into the workspace. \(details)"
    }

    /// Stages the files the creation draft held. A creation draft has no worktree, so the files
    /// that are not images or PDFs wait there as pending-file attachments until the workspace
    /// exists; each becomes a staged attachment (the pending id is kept, so a retry's chips swap
    /// in place). Provider attachments need no staging: they ride the send as file parts. The
    /// workspace composer reuses this to stage the pending files a first send's failure handed
    /// back to it.
    static func stage(_ call: RPCCall, workspaceId id: String, _ attachments: [DraftAttachment])
    async -> (staged: [DraftAttachment], failures: [(filename: String, error: String)]) {
        var staged: [DraftAttachment] = []
        var failures: [(filename: String, error: String)] = []
        for a in attachments {
            guard case .pendingFile(let base64, _) = a.kind else { continue }
            guard let data = Data(base64Encoded: base64) else {
                failures.append((a.filename ?? "", "The file's data is gone"))
                continue
            }
            do {
                let body = try AttachmentRules.stageRequest(workspaceId: id, data: data, filename: a.filename ?? "", mediaType: a.mediaType)
                let r = try await call("workspace/stageAttachment", body)
                guard let d = r["data"], let path = d["stagedPath"]?.string else { throw APIError.decoding }
                staged.append(DraftAttachment(id: a.id, kind: .staged(stagedPath: path, sizeBytes: d["sizeBytes"]?.int ?? data.count),
                                              mediaType: d["mediaType"]?.string ?? "application/octet-stream",
                                              filename: d["filename"]?.string ?? a.filename))
            } catch {
                failures.append((a.filename ?? "", APIError.plainMessage(error) ?? error.localizedDescription))
            }
        }
        return (staged, failures)
    }

    /// Why the first message did not send, with its text for the chat to restore through its own
    /// draft (a write from here would race the open chat's writes); nil when it went in.
    static func run(_ call: RPCCall, workspaceId id: String, message: String, options: [String: JSONValue],
                    attachments: [DraftAttachment] = [],
                    sendId: String = UUID().uuidString.lowercased(),
                    lookupDelay: @escaping (Int) -> Duration = { .seconds(1 << $0) }) async -> Unsent? {
        var opts = options
        opts["sendId"] = .string(sendId)
        let provider = attachments.filter { $0.filePart != nil }
        // Files first: a failure here hands everything back before any send, so the retry can
        // stage again from the workspace composer (the web's fail-closed staging outcome).
        let (staged, stagingFailures) = await stage(call, workspaceId: id, attachments)
        if !stagingFailures.isEmpty {
            let failed = attachments.filter { a in
                guard case .pendingFile = a.kind else { return false }
                return !staged.contains { $0.id == a.id }
            }
            return Unsent(reason: stagingError(stagingFailures), text: message, attachments: provider + staged + failed)
        }
        let parts = provider.compactMap(\.filePart).map(\.json)
        if !parts.isEmpty { opts["fileParts"] = .array(parts) }
        do {
            try await call("workspace/sendMessage", ["workspaceId": .string(id), "message": .string(StagedAttachmentNotice.append(message, staged)), "options": .object(opts)])
            return nil
        } catch APIError.rejected(let reason) {
            return Unsent(reason: reason, text: message, attachments: provider + staged)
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
            return Unsent(reason: error.localizedDescription, text: message, attachments: provider + staged)
        }
    }
}
