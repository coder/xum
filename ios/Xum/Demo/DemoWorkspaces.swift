import Foundation

/// A project as `projects.list` names it; its workspaces follow `DemoState.workspaces`.
nonisolated struct DemoProject: Sendable {
    var path: String
    var config: JSONValue
}

nonisolated extension DemoState {
    /// `projects.list`: `[path, config]` pairs, each with its workspaces as the config file lists them.
    func projectList() -> JSONValue {
        func entries(_ belongs: (JSONValue) -> Bool) -> JSONValue { .array(workspaces.filter(belongs).map(Self.projectEntry)) }
        func isScratch(_ w: JSONValue) -> Bool { w["kind"]?.string == "scratch" }
        var list: [JSONValue] = projects.map { project in
            [.string(project.path), project.config.setting("workspaces", entries { !isScratch($0) && $0["projectPath"]?.string == project.path })]
        }
        if workspaces.contains(where: isScratch) {
            list.append(["_scratch", ["workspaces": entries(isScratch), "projectKind": "system", "trusted": true]])
        }
        return .array(list)
    }

    private static func projectEntry(_ workspace: JSONValue) -> JSONValue {
        var entry = workspace.object ?? [:]
        entry["path"] = entry["namedWorkspacePath"] ?? entry["projectPath"]
        for key in ["projectName", "projectPath", "namedWorkspacePath"] { entry[key] = nil }
        return .object(entry)
    }

    private func replies(_ id: String) -> [JSONValue] {
        (histories[id] ?? []).filter { $0["role"]?.string == "assistant" }
    }

    /// `workspace.getSessionUsage`: the tokens of the chat's replies, priced at a made-up rate.
    func usage(_ id: String) -> JSONValue {
        func component(_ tokens: Double, perMillion: Double) -> JSONValue {
            ["tokens": .number(tokens), "cost_usd": .number(tokens * perMillion / 1_000_000)]
        }
        func display(_ model: String, input: Double, output: Double) -> JSONValue {
            ["input": component(input, perMillion: 3), "cached": component(0, perMillion: 0), "cacheCreate": component(0, perMillion: 0),
             "output": component(output, perMillion: 15), "reasoning": component(0, perMillion: 0), "model": .string(model)]
        }
        var totals: [String: (input: Double, output: Double)] = [:]
        var last: JSONValue?
        for reply in replies(id) {
            guard let model = reply["metadata"]?["model"]?.string else { continue }
            let input = reply["metadata"]?["usage"]?["inputTokens"]?.double ?? 0
            let output = reply["metadata"]?["usage"]?["outputTokens"]?.double ?? 0
            totals[model, default: (0, 0)].input += input
            totals[model, default: (0, 0)].output += output
            last = ["model": .string(model), "usage": display(model, input: input, output: output), "timestamp": reply["metadata"]?["timestamp"] ?? 0]
        }
        let byModel = totals.reduce(into: [String: JSONValue]()) { $0[$1.key] = display($1.key, input: $1.value.input, output: $1.value.output) }
        return JSONValue.object(["byModel": .object(byModel), "version": 1]).setting("lastRequest", orRemoving: last)
    }

    /// `tokenizer.calculateStats`: what fills the chat's context, at about four characters a
    /// token. Each tool is a consumer; file_read output counts toward its file.
    func contextStats(_ id: String) -> JSONValue {
        func tokens(_ v: JSONValue?) -> Double {
            guard let v else { return 0 }
            return (Double(v.string?.count ?? v.prettyString.count) / 4).rounded(.up)
        }
        var consumers: [String: Double] = ["System": 2400]
        var files: [String: Double] = [:]
        for message in histories[id] ?? [] {
            let role = message["role"]?.string == "user" ? "User" : "Assistant"
            for part in message["parts"]?.array ?? [] {
                if let name = part["toolName"]?.string {
                    let n = tokens(part["input"]) + tokens(part["output"])
                    consumers[name, default: 0] += n
                    if name == "file_read", let path = part["input"]?["path"]?.string { files[path, default: 0] += n }
                } else if part["type"]?.string == "text" {
                    consumers[role, default: 0] += tokens(part["text"])
                }
            }
        }
        let total = consumers.values.reduce(0, +)
        let sorted = consumers.sorted { $0.value > $1.value }
        return ["consumers": .array(sorted.map { ["name": .string($0.key), "tokens": .number($0.value), "percentage": .number($0.value / total * 100)] }),
                "topFilePaths": .array(files.sorted { $0.value > $1.value }.map { ["path": .string($0.key), "tokens": .number($0.value)] }),
                "totalTokens": .number(total), "model": "anthropic:claude-sonnet-4-5"]
    }

    /// `workspace.getPostCompactionState`: the demo has no plans, so only the files the chat read.
    func postCompactionState(_ id: String) -> JSONValue {
        var paths: [String] = []
        for part in (histories[id] ?? []).flatMap({ $0["parts"]?.array ?? [] }) where part["toolName"]?.string?.hasPrefix("file_") == true {
            if let path = part["input"]?["path"]?.string, !paths.contains(path) { paths.append(path) }
        }
        return ["planPath": .null, "trackedFilePaths": .array(paths.map { .string($0) }),
                "excludedItems": .array((postCompactionExcluded[id] ?? []).sorted().map { .string($0) })]
    }

    /// One `workspace.stats.subscribe` snapshot: how long the chat's replies took.
    func stats(_ id: String) -> JSONValue {
        struct Timing { var total = 0.0, tool = 0.0, streaming = 0.0, ttft = 0.0, output = 0.0 }
        func timing(_ reply: JSONValue) -> Timing {
            let total = reply["metadata"]?["duration"]?.double ?? 0
            let tools = (reply["parts"]?.array ?? []).reduce(0.0) { $0 + ($1["output"]?["wall_duration_ms"]?.double ?? 0) }
            let tool = min(tools, total)
            let ttft = min(600, total - tool)
            return Timing(total: total, tool: tool, streaming: total - tool - ttft, ttft: ttft, output: reply["metadata"]?["usage"]?["outputTokens"]?.double ?? 0)
        }
        let cleared = statsCleared[id] ?? []
        let counted = replies(id).filter { !cleared.contains($0["id"]?.string ?? "") }
        func totals(_ all: [Timing]) -> [String: JSONValue] {
            func sum(_ value: (Timing) -> Double) -> JSONValue { .number(all.reduce(0) { $0 + value($1) }) }
            return ["totalDurationMs": sum(\.total), "totalToolExecutionMs": sum(\.tool), "totalStreamingMs": sum(\.streaming),
                    "totalTtftMs": sum(\.ttft), "ttftCount": .number(Double(all.count)), "responseCount": .number(Double(all.count)),
                    "totalOutputTokens": sum(\.output), "totalReasoningTokens": 0]
        }
        let all = counted.map(timing)
        // Keyed model:agentId, as SessionTimingService keys them.
        let groups = Dictionary(grouping: counted) { r in
            "\(r["metadata"]?["model"]?.string ?? ""):\(r["metadata"]?["agentId"]?.string ?? "exec")"
        }
        let byModel = groups.mapValues { rs -> JSONValue in
            var entry = totals(rs.map(timing))
            entry["model"] = rs[0]["metadata"]?["model"] ?? ""
            entry["agentId"] = rs[0]["metadata"]?["agentId"] ?? "exec"
            return .object(entry)
        }
        var sessionTotals = totals(all)
        sessionTotals["byModel"] = .object(byModel)
        let session = JSONValue.object(sessionTotals)
        var lastRequest: JSONValue?
        if let reply = counted.last, let t = all.last {
            lastRequest = ["messageId": reply["id"] ?? "", "model": reply["metadata"]?["model"] ?? "", "mode": "exec",
                           "agentId": reply["metadata"]?["agentId"] ?? "exec", "totalDurationMs": .number(t.total), "ttftMs": .number(t.ttft),
                           "toolExecutionMs": .number(t.tool), "modelTimeMs": .number(t.total - t.tool), "streamingMs": .number(t.streaming),
                           "outputTokens": .number(t.output), "reasoningTokens": 0, "invalid": false, "anomalies": []]
        }
        return JSONValue.object(["workspaceId": .string(id), "generatedAt": .number((Date().timeIntervalSince1970 * 1000).rounded()), "session": session])
            .setting("lastRequest", orRemoving: lastRequest)
    }

    /// Derives newest-first timeline events from the workspace's demo history rows.
    func timelineEvents(_ id: String) -> [JSONValue] {
        var events: [JSONValue] = []
        var seq = 0
        for row in histories[id] ?? [] {
            let role = row["role"]?.string ?? ""
            let msgId = row["id"]?.string ?? ""
            let meta = row["metadata"]
            let ts = meta?["timestamp"]?.double ?? (Date().timeIntervalSince1970 * 1000).rounded()
            let historySeq = meta?["historySequence"]?.int
            var anchor: [String: JSONValue] = [:]
            if let historySeq { anchor["historySequence"] = .number(Double(historySeq)) }
            if !msgId.isEmpty { anchor["messageId"] = .string(msgId) }
            let text = (row["parts"]?.array ?? [])
                .compactMap { $0["type"]?.string == "text" ? $0["text"]?.string : nil }
                .joined(separator: " ")
                .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)

            if role == "user" {
                seq += 1
                let digest = text.count <= 120 ? text : String(text.prefix(117)) + "..."
                var data: [String: JSONValue] = [:]
                if !digest.isEmpty { data["digest"] = .string(digest) }
                events.append([
                    "v": 1, "seq": .number(Double(seq)), "id": .string("demo-\(id)-\(seq)"),
                    "ts": .number(ts), "kind": "turn.user",
                    "source": ["system": "chat", "key": .string("message:\(msgId)")],
                    "anchor": .object(anchor),
                    "data": .object(data),
                ])
            } else if role == "assistant" {
                seq += 1
                var data: [String: JSONValue] = [:]
                if let model = meta?["model"]?.string { data["model"] = .string(model) }
                if let agentId = meta?["agentId"]?.string { data["agentId"] = .string(agentId) }
                if let duration = meta?["duration"]?.double { data["durationMs"] = .number(duration) }
                let partial = meta?["partial"]?.bool == true
                events.append([
                    "v": 1, "seq": .number(Double(seq)), "id": .string("demo-\(id)-\(seq)"),
                    "ts": .number(ts), "kind": partial ? "turn.interrupted" : "turn.completed",
                    "source": ["system": "chat", "key": .string("stream-end:\(msgId)")],
                    "anchor": .object(anchor),
                    "status": partial ? "interrupted" : "completed",
                    "data": .object(data),
                ])
            }
        }
        return events.reversed()
    }

    func timelinePage(_ id: String, cursor: Int?, limit: Int = 50) -> JSONValue {
        let all = timelineEvents(id)
        let filtered = cursor.map { c in all.filter { ($0["seq"]?.int ?? 0) < c } } ?? all
        let page = Array(filtered.prefix(max(1, limit)))
        let hasOlder = filtered.count > page.count
        let nextCursor: JSONValue = hasOlder ? (page.last?["seq"] ?? .null) : .null
        return ["events": .array(page), "nextCursor": nextCursor, "hasOlder": .bool(hasOlder)]
    }

    func timelineSnapshot(_ id: String) -> JSONValue {
        timelinePage(id, cursor: nil, limit: 50).setting("type", "snapshot")
    }

    func timelinePreview(_ id: String, body: JSONValue?) -> JSONValue {
        let targetMsgId = body?["messageId"]?.string
        let targetSeq = body?["historySequence"]?.int
        guard targetMsgId != nil || targetSeq != nil else { return .null }
        guard let row = (histories[id] ?? []).reversed().first(where: { r in
            if let m = targetMsgId, r["id"]?.string != m { return false }
            if let s = targetSeq, r["metadata"]?["historySequence"]?.int != s { return false }
            return true
        }) else { return .null }
        let role = row["role"]?.string ?? "assistant"
        let text = (row["parts"]?.array ?? [])
            .compactMap { ($0["type"]?.string == "text" || $0["type"]?.string == "reasoning") ? $0["text"]?.string : nil }
            .joined(separator: "\n")
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return ["role": .string(role), "textExcerpt": .string(String(text.prefix(600)))]
    }
}

/// Workspace actions: each changes the session's state and tells the open streams, as the
/// server does.
extension DemoServer {
    nonisolated static let home = "/home/demo"
    nonisolated private static let workspaceNotFound = Reply.failure("Workspace not found")

    nonisolated private static func nowISO() -> String { XumTimestamp.string(Date()) }

    nonisolated private static func workspaceId() -> String {
        String((0..<10).map { _ in "0123456789abcdef".randomElement() ?? "0" })
    }

    /// A branch name as the server makes one up when the request gives none.
    nonisolated private static func workspaceName() -> String {
        let words = [["quiet", "amber", "brisk", "calm", "bright", "mellow"], ["harbor", "tide", "lantern", "anchor", "gull", "reef"],
                     ["drifts", "turns", "glows", "holds", "sings", "rests"]]
        return words.map { $0.randomElement() ?? "" }.joined(separator: "-")
    }

    /// The title the server's naming model would give a chat that starts with `message`.
    nonisolated static func title(from message: String) -> String {
        // The first sentence, cut at a word once it runs long.
        let sentence = message.split(whereSeparator: { ".?!\n".contains($0) }).first.map(String.init) ?? ""
        var title = ""
        for word in sentence.split(whereSeparator: \.isWhitespace) where title.count + word.count < 48 {
            title += title.isEmpty ? String(word) : " \(word)"
        }
        title = title.trimmingCharacters(in: .punctuationCharacters.union(.whitespaces))
        return title.isEmpty ? "New chat" : title.capitalizingFirst
    }

    func workspaceReply(_ procedure: String, _ body: JSONValue?) -> Reply? {
        let id = body?["workspaceId"]?.string
        let exists = id.flatMap(state.workspace) != nil
        switch procedure {
        case "workspace/create": return create(body)
        case "nameGeneration/generate":
            guard let message = body?["message"]?.string else { return .badRequest }
            return .success(["name": .string(Self.workspaceName()), "title": .string(Self.title(from: message)), "modelUsed": "demo"])
        case "workspace/createScratch": return createScratch(body)
        case "workspace/fork": return fork(body)
        case "workspace/createSideChat": return createSideChat(body)
        case "workspace/updateTitle":
            guard let title = body?["title"]?.string, !title.isEmpty else { return .badRequest }
            return edit(id) { $0.setting("title", .string(title)).setting("pendingAutoTitle", orRemoving: nil) }
        case "workspace/setPinned":
            guard let pinned = body?["pinned"]?.bool else { return .badRequest }
            return edit(id) { $0.setting("pinnedAt", orRemoving: pinned ? .string(Self.nowISO()) : nil) }
        case "workspace/reorderPinned": return reorderPinned(body)
        case "workspace/regenerateTitle": return regenerateTitle(id)
        case "workspace/preflightArchive": return exists ? .success(["kind": "ready"]) : Self.workspaceNotFound
        case "workspace/archive": return edit(id, reply: .success(["kind": "archived"])) { $0.setting("archivedAt", .string(Self.nowISO())) }
        case "workspace/unarchive": return edit(id) { $0.setting("unarchivedAt", .string(Self.nowISO())) }
        case "workspace/runCleanup":
            // The demo's fixtures have no .xum/cleanup hooks, so every cleanup skips.
            guard let workspace = id.flatMap(state.workspace) else { return Self.workspaceNotFound }
            guard DemoState.isArchived(workspace), Workspace.ownsWorktree(workspace) else {
                return .failure("Cleanup requires an archived worktree")
            }
            return .success(["ran": false, "skipped": true])
        case "workspace/getStorageStatuses":
            guard let ids = body?["workspaceIds"]?.array else { return .badRequest }
            var statuses: [String: JSONValue] = [:]
            for id in ids.compactMap(\.string) {
                guard let workspace = state.workspace(id) else { statuses[id] = ["status": "missing"]; continue }
                statuses[id] = Workspace.ownsWorktree(workspace)
                    ? ["status": "ok", "allocatedBytes": 48_234_496, "apparentBytes": 50_266_112, "privateBytes": 39_845_888,
                       "sharedBytes": 8_388_608, "reclaimableEstimateBytes": 39_845_888]
                    : ["status": "unsupported"]
            }
            return .ok(.object(statuses))
        case "workspace/remove": return remove(id)
        case "workspace/clearQueue": return clearQueue(id)
        case "workspace/setQueuedMessageDispatchMode": return exists ? .success(false) : Self.workspaceNotFound
        case "workspace/resetContext": return exists ? .success("noop") : Self.workspaceNotFound
        case "workspace/truncateHistory": return truncateHistory(id)
        case "workspace/replaceChatHistory": return appendBoundary(id, body)
        case "workspace/getPlanContent": return planContent(id)
        case "workspace/getLastLlmRequest": return exists ? .success(.null) : Self.workspaceNotFound
        case "workspace/getFileCompletions": return fileCompletions(workspaceId: id, body: body)
        case "projects/getFileCompletions": return fileCompletions(projectPath: body?["projectPath"]?.string, body: body)
        case "workspace/executeBash": return executeBash(id, body)
        case "workspace/stageAttachment": return stageAttachment(body)
        case "workspace/uploadAttachmentChunk": return uploadAttachmentChunk(body)
        case "workspace/getRuntimeStatuses": return runtimeStatuses(body)
        case "workspace/stopRuntime": return stopRuntime(id)
        case "workspace/stats/clear":
            guard let id, state.workspace(id) != nil else { return Self.workspaceNotFound }
            state.statsCleared[id, default: []].formUnion(state.histories[id]?.compactMap { $0["id"]?.string } ?? [])
            publish(.stats(id), state.stats(id))
            return .success()
        case "workspace/getSessionUsage": return id.map { .ok(state.usage($0)) } ?? .badRequest
        case "tokenizer/calculateStats": return id.map { .ok(state.contextStats($0)) } ?? .badRequest
        case "workspace/getPostCompactionState": return id.map { .ok(state.postCompactionState($0)) } ?? .badRequest
        case "workspace/setPostCompactionExclusion":
            guard let id, let item = body?["itemId"]?.string, let excluded = body?["excluded"]?.bool else { return .badRequest }
            guard exists else { return Self.workspaceNotFound }
            if excluded { state.postCompactionExcluded[id, default: []].insert(item) } else { state.postCompactionExcluded[id]?.remove(item) }
            return .success()
        case "workspace/timeline/list": return id.map { .ok(state.timelinePage($0, cursor: body?["cursor"]?.int, limit: body?["limit"]?.int ?? 50)) } ?? .badRequest
        case "workspace/timeline/preview": return id.map { .ok(state.timelinePreview($0, body: body)) } ?? .badRequest
        case "workspace/getAdditionalSystemContext": return id.map { .ok(state.systemContext[$0] ?? ["content": "", "enabled": true]) } ?? .badRequest
        case "workspace/heartbeat/get": return id.flatMap(state.workspace).map { .ok($0["heartbeat"] ?? .null) } ?? Self.workspaceNotFound
        case "workspace/heartbeat/set": return setHeartbeat(id, body)
        case "workspace/mcp/get":
            guard let id, exists else { return Self.workspaceNotFound }
            return .ok(["overrides": state.mcpOverrides[id] ?? [:], "revision": .string(String(state.mcpRevisions[id] ?? 0))])
        case "workspace/mcp/set": return setMCPOverrides(id, body)
        case "workspace/watchers/stop": return stopWatcher(id, body)
        case "workspace/setAdditionalSystemContext":
            guard let id, let content = body?["content"]?.string, let enabled = body?["enabled"]?.bool else { return .badRequest }
            let saved: JSONValue = ["content": .string(content), "enabled": .bool(enabled)]
            state.systemContext[id] = saved
            return .ok(saved)
        default: return nil
        }
    }

    /// workspaceOperations.ts setWorkspaceHeartbeat: a present null clears the interval, trigger
    /// or when-busy and an absent key keeps it; an empty message clears the custom one. Saved
    /// sparse, as `heartbeat.get` answers.
    private func setHeartbeat(_ id: String?, _ body: JSONValue?) -> Reply {
        guard let body = body?.object, let enabled = body["enabled"]?.bool else { return .badRequest }
        if let ms = body["intervalMs"]?.double,
           ms.rounded() != ms || !(Double(HeartbeatSettings.minMinutes * 60_000)...Double(HeartbeatSettings.maxMinutes * 60_000)).contains(ms) {
            return .badRequest
        }
        return edit(id) { metadata in
            var next = metadata["heartbeat"]?.object ?? [:]
            next["enabled"] = .bool(enabled)
            for key in ["intervalMs", "trigger", "whenBusy"] where body.keys.contains(key) {
                next[key] = body[key].flatMap { $0.isNull ? nil : $0 }
            }
            if let message = body["message"]?.string {
                let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
                next["message"] = trimmed.isEmpty ? nil : .string(trimmed)
            }
            if let mode = body["contextMode"], !mode.isNull { next["contextMode"] = mode }
            return metadata.setting("heartbeat", .object(next))
        }
    }

    /// workspaceMcpOverridesService.setOverridesForWorkspace: a save from an older read is refused.
    private func setMCPOverrides(_ id: String?, _ body: JSONValue?) -> Reply {
        guard let id, state.workspace(id) != nil else { return Self.workspaceNotFound }
        guard let overrides = body?["overrides"], let expected = body?["expectedRevision"]?.string else { return .badRequest }
        let revision = state.mcpRevisions[id] ?? 0
        guard expected == String(revision) else {
            return .failure("Workspace MCP settings changed while this dialog was open. Close and reopen it to load the latest values, then reapply your changes.")
        }
        state.mcpOverrides[id] = overrides
        state.mcpRevisions[id] = revision + 1
        return .success()
    }

    /// As on the server, reassign just the requested live pins’ timestamps in the new order.
    private func reorderPinned(_ body: JSONValue?) -> Reply {
        guard let ids = body?["workspaceIds"]?.array?.compactMap(\.string) else { return .badRequest }
        var seen = Set<String>()
        var pins: [(id: String, stamp: String)] = []
        for id in ids where seen.insert(id).inserted {
            guard let row = state.workspace(id), !DemoState.isArchived(row), row["parentWorkspaceId"]?.string == nil,
                  let stamp = row["pinnedAt"]?.string, !stamp.isEmpty else { continue }
            pins.append((id, stamp))
        }
        for (pin, stamp) in zip(pins, pins.map(\.stamp).sorted()) where pin.stamp != stamp {
            _ = edit(pin.id) { $0.setting("pinnedAt", .string(stamp)) }
        }
        return .success()
    }

    /// Changes one workspace's metadata and tells the list.
    private func edit(_ id: String?, reply: Reply = .success(), _ change: (JSONValue) -> JSONValue) -> Reply {
        guard let id, let i = state.workspaces.firstIndex(where: { $0["id"]?.string == id }) else { return Self.workspaceNotFound }
        state.workspaces[i] = change(state.workspaces[i])
        publish(.metadata, ["workspaceId": .string(id), "metadata": state.workspaces[i]])
        return reply
    }

    /// A chat's first message names it, as the server's naming model does.
    func autoTitle(_ id: String, _ message: String) {
        guard let workspace = state.workspace(id), workspace["title"]?.string == nil else { return }
        _ = edit(id) { $0.setting("title", .string(Self.title(from: message))).setting("pendingAutoTitle", orRemoving: nil) }
    }

    private func add(_ metadata: [String: JSONValue], history: [JSONValue] = [], reply: [String: JSONValue] = [:]) -> Reply {
        guard let id = metadata["id"]?.string else { return .badRequest }
        state.workspaces.append(.object(metadata))
        state.histories[id] = history
        publish(.metadata, ["workspaceId": .string(id), "metadata": .object(metadata)])
        return .ok(.object(["success": true, "metadata": .object(metadata)].merging(reply) { a, _ in a }))
    }

    /// `workspace.stageAttachment`: the bytes land as a file under the workspace's checkout
    /// (stageAttachmentService), named and stamped like a real one. Media type nil is the
    /// octet-stream default the server infers.
    private func stageAttachment(_ body: JSONValue?) -> Reply {
        guard let id = body?["workspaceId"]?.string, let filename = body?["filename"]?.string,
              let size = body?["sizeBytes"]?.int else { return .badRequest }
        guard let workspace = state.workspace(id) else { return Self.workspaceNotFound }
        let uploadId = body?["uploadId"]?.string
        let received = uploadId.flatMap { state.uploads[$0] }
            ?? body?["dataBase64"]?.string.flatMap { Data(base64Encoded: $0)?.count }
        guard received == size else { return .badRequest }
        if let uploadId { state.uploads[uploadId] = nil }
        let root = workspace["namedWorkspacePath"]?.string ?? "\(Self.home)/.xum/scratch/\(id)"
        let media = body?["mediaType"].flatMap { $0.isNull ? nil : $0.string } ?? "application/octet-stream"
        return .success(["filename": .string(filename), "mediaType": .string(media),
                         "sizeBytes": .number(Double(size)),
                         "stagedPath": .string("\(root)/staged/\(UUID().uuidString.lowercased())-\(filename)")])
    }

    private func uploadAttachmentChunk(_ body: JSONValue?) -> Reply {
        guard let offset = body?["offset"]?.int,
              let chunk = body?["dataBase64"]?.string.flatMap({ Data(base64Encoded: $0) }) else { return .badRequest }
        let id = body?["uploadId"]?.string ?? UUID().uuidString.lowercased()
        guard state.uploads[id, default: 0] == offset else { return .failure("An upload chunk is missing.") }
        state.uploads[id] = offset + chunk.count
        return .success(["uploadId": .string(id)])
    }

    private func create(_ body: JSONValue?) -> Reply {
        guard let path = body?["projectPath"]?.string else { return .badRequest }
        guard state.projects.first(where: { $0.path == path })?.config["trusted"]?.bool == true else {
            return .failure("This project must be trusted before creating workspaces. Trust the project in Settings → Project trust, or create a workspace from the project page.")
        }
        let name = body?["branchName"]?.string ?? Self.workspaceName()
        let project = path.split(separator: "/").last.map(String.init) ?? path
        var metadata: [String: JSONValue] = ["id": .string(Self.workspaceId()), "name": .string(name), "projectName": .string(project),
                                             "projectPath": .string(path), "createdAt": .string(Self.nowISO()),
                                             "unrelatedWorkspaceConsent": .string(UUID().uuidString.lowercased())]
        if let title = body?["title"]?.string { metadata["title"] = .string(title) }
        if body?["nameGeneration"] != nil { metadata["pendingAutoTitle"] = true }
        // No runtime in the request is the project's default, a worktree under the server's source directory.
        if let runtime = body?["runtimeConfig"], runtime["type"]?.string != "worktree" {
            metadata["runtimeConfig"] = runtime
            metadata["namedWorkspacePath"] = .string(path)
        } else {
            let source = "\(Self.home)/.xum/src"
            metadata["runtimeConfig"] = ["type": "worktree", "srcBaseDir": .string(source)]
            metadata["namedWorkspacePath"] = .string("\(source)/\(project)/\(name)")
        }
        return add(metadata)
    }

    private func createScratch(_ body: JSONValue?) -> Reply {
        let id = Self.workspaceId()
        let path = "\(Self.home)/.xum/scratch/\(id)"
        var metadata: [String: JSONValue] = ["kind": "scratch", "id": .string(id), "name": .string("scratch-\(id)"), "projectName": "Scratch",
                                             "projectPath": .string(path), "createdAt": .string(Self.nowISO()), "runtimeConfig": ["type": "local"],
                                             "unrelatedWorkspaceConsent": .string(UUID().uuidString.lowercased()), "namedWorkspacePath": .string(path)]
        if let title = body?["title"]?.string, !title.isEmpty { metadata["title"] = .string(title) }
        return add(metadata)
    }

    /// `workspace.fork`: a copy of the chat up to `sourceMessageId`, named after its source.
    private func fork(_ body: JSONValue?) -> Reply {
        guard let sourceId = body?["sourceWorkspaceId"]?.string else { return .badRequest }
        guard var metadata = state.workspace(sourceId)?.object, let sourceName = metadata["name"]?.string else { return Self.workspaceNotFound }
        let family = metadata["forkFamilyBaseName"]?.string ?? sourceName
        let number = state.workspaces.filter { $0["forkFamilyBaseName"]?.string == family }.count + 1
        let id = Self.workspaceId()
        metadata["id"] = .string(id)
        metadata["name"] = .string(body?["newName"]?.string ?? "\(family)-\(number)")
        metadata["title"] = .string("\(metadata["title"]?.string ?? sourceName) (\(number))")
        metadata["forkFamilyBaseName"] = .string(family)
        metadata["createdAt"] = .string(Self.nowISO())
        metadata["unrelatedWorkspaceConsent"] = .string(UUID().uuidString.lowercased())
        metadata["pendingAutoTitle"] = body?["pendingAutoTitle"]?.bool == true ? true : nil
        for key in ["pinnedAt", "archivedAt", "unarchivedAt"] { metadata[key] = nil }
        var history = state.histories[sourceId] ?? []
        if let cut = body?["sourceMessageId"]?.string, let i = history.firstIndex(where: { $0["id"]?.string == cut }) {
            history = Array(history[...i])
        }
        if var draft = state.drafts[sourceId] {
            draft.pendingSends = []
            if !draft.isEmpty { _ = state.store(id, draft) }
        }
        if let activity = state.activity[sourceId] {
            // A fork copies history, not the source workspace's running jobs.
            state.activity[id] = activity.setting("streaming", false)
                .setting("activeWorkflowRunIds", orRemoving: nil)
                .setting("activeBashMonitorCount", orRemoving: nil)
        }
        return add(metadata, history: history, reply: ["projectPath": metadata["projectPath"] ?? .null])
    }

    /// `workspace.createSideChat`: a hidden copy of the chat that shares its checkout.
    private func createSideChat(_ body: JSONValue?) -> Reply {
        guard let parentId = body?["parentWorkspaceId"]?.string else { return .badRequest }
        guard var metadata = state.workspace(parentId)?.object else { return Self.workspaceNotFound }
        if metadata["sideChatParentWorkspaceId"] != nil { return .failure("Side chats cannot be nested. Press Esc to return to the main chat first.") }
        if metadata["kind"]?.string == "scratch" { return .failure("Side chats are not supported in scratch chats yet.") }
        let id = Self.workspaceId()
        metadata["id"] = .string(id)
        metadata["name"] = .string("side-\(id)")
        metadata["title"] = "New chat"
        metadata["pendingAutoTitle"] = true
        metadata["createdAt"] = .string(Self.nowISO())
        metadata["taskIsolation"] = "none"
        metadata["sideChatParentWorkspaceId"] = .string(parentId)
        for key in ["pinnedAt", "archivedAt", "unarchivedAt", "forkFamilyBaseName"] { metadata[key] = nil }
        return add(metadata, history: state.histories[parentId] ?? [])
    }

    private func regenerateTitle(_ id: String?) -> Reply {
        guard let id, state.workspace(id) != nil else { return Self.workspaceNotFound }
        let first = (state.histories[id] ?? []).first { $0["role"]?.string == "user" }
        guard let text = first?["parts"]?.array?.compactMap({ $0["text"]?.string }).first else {
            return .failure("No user messages in workspace history")
        }
        let title = Self.title(from: text)
        return edit(id, reply: .success(["title": .string(title)])) { $0.setting("title", .string(title)) }
    }

    /// `workspace.remove` answers success for a workspace that is already gone.
    func remove(_ id: String?) -> Reply {
        guard let id else { return .badRequest }
        if let turn = state.turns.removeValue(forKey: id) {
            turn.task?.cancel()
            turn.waiting.values.forEach { $0.finish() }
        }
        state.workspaces.removeAll { $0["id"]?.string == id }
        state.histories[id] = nil
        state.queued[id] = nil
        state.activity[id] = nil
        state.pendingSendIds[id] = nil
        state.lifecycles[id] = nil
        state.lastScripts[id] = nil
        state.systemContext[id] = nil
        state.watchers[id] = nil
        state.branchCheckout[id] = nil
        if state.drafts[id] != nil { _ = state.store(id, DemoDraft()) }
        publish(.metadata, ["workspaceId": .string(id), "metadata": .null])
        return .success()
    }

    /// workspaceOperations.ts stopWatcher: the list then arrives without it.
    private func stopWatcher(_ id: String?, _ body: JSONValue?) -> Reply {
        guard let id, let name = body?["name"]?.string else { return .badRequest }
        guard let rows = state.watchers[id], rows.contains(where: { $0["name"]?.string == name }) else {
            return .failure(.string("No watcher named \"\(name)\""))
        }
        state.watchers[id] = rows.filter { $0["name"]?.string != name }
        publish(.watchers(id), state.watcherList(id))
        return .success()
    }

    private func clearQueue(_ id: String?) -> Reply {
        guard let id, state.workspace(id) != nil else { return Self.workspaceNotFound }
        if state.queued.removeValue(forKey: id) != nil {
            state.pendingSendIds[id] = nil
            publish(.chat(id), state.queuedMessageChanged(id))
        }
        return .success()
    }

    /// The app only clears the whole chat (`percentage: 1`).
    private func truncateHistory(_ id: String?) -> Reply {
        guard let id, state.workspace(id) != nil else { return Self.workspaceNotFound }
        guard state.turns[id] == nil else { return .failure("Cannot truncate history while a stream is active") }
        let sequences = (state.histories[id] ?? []).compactMap { $0["metadata"]?["historySequence"] }
        state.histories[id] = []
        publish(.chat(id), ["type": "delete", "historySequences": .array(sequences)])
        publish(.stats(id), state.stats(id))
        return .success()
    }

    /// "Start Here": the summary the app wrote becomes the chat's next row, marked as the
    /// boundary later requests start from. The history before it stays.
    private func appendBoundary(_ id: String?, _ body: JSONValue?) -> Reply {
        guard let id, state.workspace(id) != nil else { return Self.workspaceNotFound }
        guard body?["mode"]?.string == "append-compaction-boundary", let summary = body?["summaryMessage"], summary.object != nil else { return .unavailable }
        guard state.turns[id] == nil else { return .failure("Cannot replace history while a stream is active") }
        let rows = state.histories[id] ?? []
        let sequence = (rows.compactMap { $0["metadata"]?["historySequence"]?.int }.max() ?? -1) + 1
        let epoch = (rows.compactMap { $0["metadata"]?["compactionEpoch"]?.int }.max() ?? 0) + 1
        let metadata = (summary["metadata"] ?? [:]).setting("compacted", summary["metadata"]?["compacted"] ?? "user")
            .setting("compactionBoundary", true).setting("compactionEpoch", .number(Double(epoch))).setting("historySequence", .number(Double(sequence)))
        let row = summary.setting("metadata", metadata)
        state.histories[id, default: []].append(row)
        publish(.chat(id), row.setting("type", "message"))
        return .success()
    }

    private func planContent(_ id: String?) -> Reply {
        guard let id, let workspace = state.workspace(id) else { return Self.workspaceNotFound }
        let project = workspace["projectName"]?.string ?? ""
        return .failure(.string("Plan file not found at \(Self.home)/.xum/plans/\(project)/\(workspace["name"]?.string ?? id).md"))
    }

    private func fileCompletions(workspaceId: String? = nil, projectPath: String? = nil, body: JSONValue?) -> Reply {
        guard let query = body?["query"]?.string else { return .badRequest }
        let limit = max(1, min(50, body?["limit"]?.int ?? FileCompletions.defaultLimit))
        let resolvedProject: String?
        if let workspaceId {
            guard let workspace = state.workspace(workspaceId) else { return .ok(["paths": []]) }
            resolvedProject = workspace["projectPath"]?.string
        } else {
            guard let projectPath else { return .badRequest }
            resolvedProject = projectPath
        }
        guard let resolvedProject else { return .ok(["paths": []]) }
        var seen = Set<String>()
        var all: [String] = []
        for ws in state.workspaces where ws["projectPath"]?.string == resolvedProject {
            guard let id = ws["id"]?.string else { continue }
            for file in state.fixtures.changes[id]?["files"]?.array ?? [] {
                if let path = file["path"]?.string, seen.insert(path).inserted { all.append(path) }
            }
        }
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        let matched = needle.isEmpty ? all : all.filter { $0.lowercased().contains(needle) }
        return .ok(["paths": .array(matched.prefix(limit).map(JSONValue.string))])
    }

    /// The three `git` scripts the app runs (the list's diff badge, the Changes list, one file's
    /// diff), answered from the fixtures. Nothing is executed, and any other script is refused.
    /// `workspace.getRuntimeStatuses`: devcontainers answer from state, other runtimes
    /// "unsupported", an unknown workspace "unknown" (workspaceService.getRuntimeStatuses).
    private func runtimeStatuses(_ body: JSONValue?) -> Reply {
        let ids = (body?["workspaceIds"]?.array ?? []).compactMap(\.string)
        var map: [String: JSONValue] = [:]
        for id in ids {
            if let status = state.runtimeStatuses[id] {
                map[id] = .string(status)
            } else {
                map[id] = state.workspace(id) != nil ? .string("unsupported") : .string("unknown")
            }
        }
        return .ok(.object(map))
    }

    /// `workspace.stopRuntime` (workspaceService.stopRuntime): a running devcontainer stops;
    /// anything else reports the refusal the backend would give.
    private func stopRuntime(_ id: String?) -> Reply {
        guard let id, state.workspace(id) != nil else { return Self.workspaceNotFound }
        let type = state.workspace(id)?["runtimeConfig"]?["type"]?.string
        guard type == "devcontainer" else {
            return Reply.failure(.string("Runtime stop is unsupported for \(type ?? "unknown") workspaces"))
        }
        guard state.runtimeStatuses[id] == "running" else {
            return Reply.failure(.string("Failed to stop runtime: the dev container is not running"))
        }
        state.runtimeStatuses[id] = "stopped"
        return .success()
    }

    private func executeBash(_ id: String?, _ body: JSONValue?) -> Reply {
        guard let id, state.workspace(id) != nil else { return Self.workspaceNotFound }
        let script = body?["script"]?.string ?? ""
        let changes = state.fixtures.changes[id]
        let files = changes?["files"]?.array ?? []
        func ran(_ output: String) -> Reply {
            .success(["success": true, "wall_duration_ms": 12, "output": .string(output), "exitCode": 0])
        }
        func count(_ file: JSONValue, _ key: String) -> Int { file[key]?.int ?? 0 }
        let tracked = files.filter { $0["untracked"]?.bool != true }
        let untracked = files.filter { $0["untracked"]?.bool == true }
        if script.contains("printf 'BASE %s") {
            let records = ["BASE \(changes?["base"]?.string ?? "")"]
                + tracked.map { "\(count($0, "added"))\t\(count($0, "removed"))\t\($0["path"]?.string ?? "")" }
                + ["UNTRACKED"]
                + untracked.flatMap { ["\(count($0, "added"))", $0["path"]?.string ?? ""] }
            return ran(records.map { $0 + "\0" }.joined())
        }
        if script.contains("git diff --no-index") || script.contains(" -M -- ") {
            let file = files.first { f in
                let quoted = "'\(f["path"]?.string ?? "")'"
                return script.hasSuffix(quoted) || script.contains(quoted + ";")
            }
            return ran(file?["diff"]?.string ?? "")
        }
        if script.contains("git diff --numstat") {
            return ran("\(files.reduce(0) { $0 + count($1, "added") }) \(tracked.reduce(0) { $0 + count($1, "removed") })")
        }
        let command = body?["command"]?.string
        let args = (body?["args"]?.array ?? []).compactMap(\.string)
        if let reply = branchBash(id, script, command, args) { return reply }
        return .success(["success": false, "error": .string(Self.unavailableMessage), "exitCode": 1, "wall_duration_ms": 0])
    }

    // MARK: - Branches (the picker's git calls, answered from fixtures)

    private func demoBranches(_ id: String) -> JSONValue? {
        guard let workspace = state.workspace(id), workspace["kind"]?.string != "scratch",
              let name = workspace["name"]?.string else { return nil }
        if let branches = state.fixtures.changes[id]?["branches"] { return branches }
        let local: [JSONValue] = name == "main" ? ["main"] : [.string(name), "main"]
        return ["current": .string(name), "local": .array(local), "remotes": ["origin"],
                "remoteBranches": ["origin": ["origin/main"]]]
    }

    private func branchBash(_ id: String, _ script: String, _ command: String?, _ args: [String]) -> Reply? {
        // Side chats share the parent's checkout, not a copy of its initial branch.
        let checkoutId = state.workspace(id)?["sideChatParentWorkspaceId"]?.string ?? id
        let fixture = demoBranches(checkoutId)
        func ran(_ output: String) -> Reply {
            .success(["success": true, "wall_duration_ms": 12, "output": .string(output), "exitCode": 0])
        }
        func failed(_ output: String) -> Reply {
            // The real route reports a command failure inside the Result's data.
            .success(["success": false, "output": .string(output), "exitCode": 1, "wall_duration_ms": 3])
        }
        func list(_ key: String) -> [String] { fixture?[key]?.array?.compactMap(\.string) ?? [] }
        let current = state.branchCheckout[checkoutId] ?? fixture?["current"]?.string ?? ""
        if script.contains("rev-parse --is-inside-work-tree") {
            return fixture == nil ? failed("fatal: not a git repository (or any of the parent directories): .git") : ran("true\n")
        }
        if script.contains("branch --show-current") { return ran(current + "\n") }
        if script.contains("branch --sort=-committerdate") {
            var names = list("local")
            if !names.contains(current) { names.insert(current, at: 0) }
            return ran(names.map { $0 + "\n" }.joined())
        }
        if script.contains("git remote") { return ran(list("remotes").map { $0 + "\n" }.joined()) }
        if command == "git", args.first == "for-each-ref",
           let namespace = args.last(where: { $0.hasPrefix("refs/remotes/") }) {
            let remote = String(namespace.dropFirst("refs/remotes/".count))
            let refs = fixture?["remoteBranches"]?[remote]?.array?.compactMap(\.string) ?? []
            return ran(refs.map { $0 + "\n" }.joined())
        }
        if command == "git", args.first == "checkout", args.count == 3, args.last == "--" {
            let target = args[1]
            var known = list("local") + list("remotes").flatMap { remote in
                (fixture?["remoteBranches"]?[remote]?.array?.compactMap(\.string) ?? []).map { WorkspaceInfoStore.shortRemoteBranch($0) }
            }
            if !known.contains(current) { known.append(current) }
            guard known.contains(target) else {
                return failed("error: pathspec '\(target)' did not match any file(s) known to git")
            }
            state.branchCheckout[checkoutId] = target
            return ran("Switched to branch '\(target)'")
        }
        return nil
    }
}
