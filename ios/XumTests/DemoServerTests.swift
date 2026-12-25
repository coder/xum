import Foundation
import Testing
@testable import Xum

/// Request URLs a fake network saw.
nonisolated final class SeenRequests: @unchecked Sendable {
    private let lock = NSLock()
    private var urls: [String] = []
    func add(_ url: String) { lock.withLock { urls.append(url) } }
    var all: [String] { lock.withLock { urls } }
}

/// The real network, for demo tests: any request or stream that reaches it fails the test.
nonisolated func noNetwork(_ seen: SeenRequests = SeenRequests()) -> HTTPTransport {
    HTTPTransport(stream: { req in
        seen.add(req.url?.absoluteString ?? "")
        Issue.record("the demo opened a real stream: \(req.url?.absoluteString ?? "")")
        throw URLError(.notConnectedToInternet)
    }) { req in
        seen.add(req.url?.absoluteString ?? "")
        Issue.record("the demo sent a real request: \(req.url?.absoluteString ?? "")")
        throw URLError(.notConnectedToInternet)
    }
}

extension DemoServer.Pace {
    /// No waits between a turn's frames.
    static let instant = DemoServer.Pace(frame: .zero, step: .zero)
}

@MainActor
func demoStore(live: HTTPTransport, demo: DemoServer = DemoServer(pace: .instant), secrets: MemorySecrets = MemorySecrets()) -> ServerStore {
    let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
    let defaults = UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!
    return ServerStore(fileURL: file, secrets: secrets, defaults: defaults, transport: live, routeClients: true, demo: demo)
}

@MainActor
func demoWait(_ until: () -> Bool) async {
    let end = Date().addingTimeInterval(10)
    while !until(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
}

@MainActor
struct DemoServerTests {
    private let workspaceId = "4b1e9a70c2"

    private func demoClient(_ demo: DemoServer = DemoServer(pace: .instant)) -> APIClient {
        APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
    }

    @Test func theDemoRecordProbesConnectedWithoutTheNetworkOrKeychain() async throws {
        let secrets = MemorySecrets()
        secrets.items["unrelated"] = "kept"
        let servers = demoStore(live: noNetwork(), secrets: secrets)
        let rec = try servers.save(address: .demo, name: DemoServer.name, version: nil, credential: nil)
        #expect(rec.isDemo)
        #expect(rec.credentialKind == .none)
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id]?.isConnected == true)
        #expect(servers.server(rec.id)?.lastVersion == "v0.32.6")
        #expect(servers.credential(for: rec.id) == nil)
        servers.forget(rec.id)
        #expect(secrets.items == ["unrelated": "kept"])
    }

    @Test func aRealHostStillGoesToTheLiveTransport() async throws {
        let base = "https://real.example.com/"
        let seen = SeenRequests()
        let answer = xumServer(base, token: nil)
        let servers = demoStore(live: fakeNet { req in
            seen.add(req.url?.absoluteString ?? "")
            return answer(req)
        })
        let rec = try servers.save(address: ServerAddress(url: URL(string: base)!), name: "real", version: nil, credential: nil)
        #expect(!rec.isDemo)
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id]?.isConnected == true)
        try await servers.client(for: rec).call("projects/list")
        #expect(seen.all == [base + "version", base + "api/projects/list", base + "api/projects/list"])
    }

    @Test func everyListAndSettingsProcedureAnswersInItsWireShape() async throws {
        let client = demoClient()
        #expect(try await client.call("projects/list").array?.count == 3)
        let listed = try await client.call("workspace/list", [:]).array ?? []
        #expect(listed.compactMap(Workspace.init(json:)).map(\.id).contains(workspaceId))
        #expect(listed.count == 6)
        let archived = try await client.call("workspace/list", ["archived": true]).array?.compactMap(Workspace.init(json:)) ?? []
        #expect(archived.map(\.id) == ["a91c0e55d7"] && archived.allSatisfy(\.isArchived))
        let activity = try await client.call("workspace/activity/list").object ?? [:]
        #expect(Set(activity.keys) == Set(listed.compactMap { $0["id"]?.string }))
        let config = try await client.call("config/getConfig")
        let providers = try await client.call("providers/getConfig")
        let builtIns = ModelSettings.catalogPage(try await client.call(ModelCalls.builtIns.procedure, ModelCalls.builtIns.body)).models.filter(\.builtIn).map(\.id)
        #expect(config["defaultModel"]?.string.map(ModelName.catalog(providers: providers, builtIn: builtIns).contains) == true)
        let scope: JSONValue = ["workspaceId": .string(workspaceId)]
        #expect(try await client.call("agents/list", scope).array?.compactMap(AgentDescriptor.init(json:)).contains { $0.id == "exec" } == true)
        #expect(!InvocableSkill.list(try await client.call("agentSkills/list", scope)).isEmpty)
        #expect(try await client.call("workspace/plugins/slashCommands/list", scope).array?.isEmpty == true)
    }

    @Test func sendStatusNamesTheReceiverAndRefusesAnUnknownWorkspace() async throws {
        let client = demoClient()
        let status = try await client.call("workspace/getSendStatus", ["workspaceId": .string(workspaceId), "sendIds": []])
        let receiver = try #require(status["data"]?["receiverId"]?.string)
        #expect(!receiver.isEmpty)
        let unknown = try await client.call("workspace/getSendStatus", ["workspaceId": .string(workspaceId), "sendIds": ["never-sent"]])
        #expect(unknown["data"]?["statuses"]?[0]?["status"]?.string == "not-accepted")
        let elsewhere = try await client.call("workspace/getSendStatus", ["workspaceId": .string(workspaceId), "sendIds": ["other"], "receiverId": "another-process"])
        #expect(elsewhere["data"]?["statuses"]?[0]?["status"]?.string == "unknown")
        await #expect(throws: APIError.rejected("Workspace missing not found")) {
            try await client.call("workspace/getSendStatus", ["workspaceId": "missing", "sendIds": []])
        }
    }

    @Test func aProcedureTheDemoDoesNotServeFailsLikeAServerError() async throws {
        let client = demoClient()
        do {
            try await client.call("general/restartApp")
            Issue.record("general/restartApp answered")
        } catch let error as APIError {
            guard case .http(501, let body) = error else { Issue.record("\(error)"); return }
            #expect(JSONValue.parse(Data(body.utf8))?["code"]?.string == "NOT_IMPLEMENTED")
            #expect(error.localizedDescription == "Not available in the demo.")
        }
        await #expect(throws: APIError.http(501, "")) {
            for try await _ in client.subscribe("workspace/noSuchStream", ["workspaceId": .string(workspaceId)]) {}
        }
        await #expect(throws: APIError.http(501, "")) {
            for try await _ in client.subscribe("workspace/onChat", ["workspaceId": "missing"]) {}
        }
    }

    private func replay(_ client: APIClient) async throws -> [JSONValue] {
        var events: [JSONValue] = []
        for try await event in client.subscribe("workspace/onChat", ["workspaceId": .string(workspaceId), "mode": ["type": "full"]]) {
            events.append(event)
            if event["type"]?.string == "caught-up" { break }
        }
        return events
    }

    @Test func theWorkflowsTabLoadsAnEmptyRunList() async throws {
        let store = WorkflowRunsStore(workspaceId: workspaceId, client: demoClient())
        let follow = Task { await store.follow() }
        defer { follow.cancel() }
        await demoWait { store.loaded }
        #expect(store.loaded)
        #expect(store.runs.isEmpty)
        #expect(store.error == nil)
    }

    @Test func everySubscriptionCanBeOpenedAgainAndStartsTheSame() async throws {
        let client = demoClient()
        for _ in 0..<2 {
            for try await event in client.subscribe("workspace/onMetadata", [:]) {
                #expect(event["type"]?.string == "snapshot")
                #expect(event["workspaces"]?.array?.count == 6)
                break
            }
            for try await event in client.subscribe("drafts/subscribe") {
                #expect(event["type"]?.string == "snapshot")
                #expect(event["drafts"]?.array?.isEmpty == true)
                break
            }
        }
        let first = try await replay(client)
        #expect(try await replay(client) == first)
        #expect(first.first?["type"]?.string == "stream-lifecycle")
        #expect(first.first?["phase"]?.string == "idle")
        #expect(first.filter { $0["type"]?.string == "message" }.count == 4)
        #expect(first.dropLast().last?["type"]?.string == "queued-message-changed")
        #expect(first.last?["historyReplayStatus"]?.string == "complete")
    }

    @Test func theVoidConfigStreamOpensAndStaysQuiet() async throws {
        let client = demoClient()
        var opened = false
        let task = Task {
            for try await _ in client.subscribe("config/onConfigChanged", nil, opened: { opened = true }) {
                Issue.record("the demo's config did not change")
            }
        }
        await demoWait { opened }
        #expect(opened)
        task.cancel()
    }

    @Test func aDraftIsSharedAndPushedLikeTheServers() async throws {
        let client = demoClient()
        let phone = ComposerDraft(workspaceId: workspaceId, client: client)
        await phone.load()
        #expect(phone.loaded && phone.text.isEmpty)
        phone.setText("half typed")
        await phone.flush()

        let desktop = ComposerDraft(workspaceId: workspaceId, client: client)
        desktop.start()
        await desktop.load()
        #expect(desktop.text == "half typed")

        phone.setText("")
        await phone.flush()
        await demoWait { desktop.text.isEmpty }
        #expect(desktop.text.isEmpty)
        desktop.stop()
    }

    /// The demo must hydrate the review state like the real server does (#8623): the empty
    /// snapshot opens the stream, a write lands in the state and comes back on the channel.
    @Test func theDemoReviewStateOpensEmptyAndTakesWrites() async throws {
        let client = demoClient()
        let store = ReviewStateStore(workspaceId: workspaceId, client: client)
        let follow = Task { await store.follow() }
        await demoWait { store.hydrated }
        #expect(store.hydrated)
        #expect(store.attached.isEmpty)
        // A hydrated state answers a send's read immediately, without the load wait.
        let started = Date()
        #expect(await store.attachedForSend()?.isEmpty == true)
        #expect(Date().timeIntervalSince(started) < 1)
        // Review state counts its own revisions: a review write must not move the draft's.
        let draftScope: JSONValue = ["scope": ["kind": "workspace", "workspaceId": .string(workspaceId)]]
        let draftRevisionBefore = try await client.call("drafts/get", draftScope)["revision"]?.double

        let added = await store.add(["filePath": "a.swift", "lineRange": "+2", "selectedCode": "x()", "userNote": "rename"])
        #expect(added)
        await demoWait { !store.attached.isEmpty }
        #expect(store.attached.count == 1)
        #expect(store.attached[0].status == .attached)

        let checked = await store.setStatus(store.attached.map(\.id), .checked)
        #expect(checked)
        await demoWait { store.attached.isEmpty }
        #expect(store.notes(for: "a.swift").count == 1)
        #expect(store.notes(for: "a.swift")[0].status == .checked)
        #expect(try await client.call("drafts/get", draftScope)["revision"]?.double == draftRevisionBefore)
        follow.cancel()
    }
}

extension DemoServerTests {
    /// The creation draft's routes, the ones the "new workspace" composer on the phone saves
    /// through, in their wire shapes.
    @Test func theCreationDraftRoutesRoundTripThroughTheDemo() async throws {
        let client = demoClient()
        let scope: JSONValue = ["kind": "creation", "draftId": "ios-abc123"]
        // No record yet: null, not a refusal.
        #expect(try await client.call("drafts/getCreation", ["scope": scope]) == .null)
        // A create carries every required field and answers the summary and the record with the
        // content fields left out.
        let create: JSONValue = ["scope": scope, "projectPath": "/p/app", "createdAt": .number(1_000), "manualName": "",
                                 "text": .string("hello"), "attachments": [], "ai": .object([:]), "intent": .object([:]),
                                 "auto": .object([:]), "execution": .null]
        let created = try #require(try await client.call("drafts/updateCreation", create))
        #expect(created["summary"]?["draftId"]?.string == "ios-abc123")
        #expect(created["summary"]?["preview"]?.string == "hello")
        #expect(created["summary"]?["projectPath"]?.string == "/p/app")
        #expect(created["summary"]?["manualName"]?.string == "")
        #expect(created["record"]?["id"]?.string == "ios-abc123")
        #expect(created["record"]?["text"] == nil && created["record"]?["attachments"] == nil)
        #expect(created["record"]?["manualName"]?.string == "")
        // A partial update merges its fields only.
        _ = try await client.call("drafts/updateCreation", ["scope": scope, "text": .string("hello\n\nmore")])
        let view = try await client.call("drafts/getCreation", ["scope": scope])
        #expect(view["text"]?.string == "hello\n\nmore")
        #expect(view["projectPath"]?.string == "/p/app")
        // A create for a record the server already holds is refused when a required field is missing.
        do {
            _ = try await client.call("drafts/updateCreation", ["scope": ["kind": "creation", "draftId": "ios-new"], "text": .string("x")])
            Issue.record("a required-field-less create answered")
        } catch let error as APIError {
            guard case .http(400, _) = error else { Issue.record("\(error)"); return }
        }
        // So is one whose projectPath is empty (the schema's z.string().min(1)).
        do {
            _ = try await client.call("drafts/updateCreation", ["scope": ["kind": "creation", "draftId": "ios-fresh"], "projectPath": "",
                                                                "createdAt": .number(1_000), "manualName": "", "ai": .object([:]),
                                                                "intent": .object([:]), "auto": .object([:]), "execution": .null])
            Issue.record("an empty projectPath answered")
        } catch let error as APIError {
            guard case .http(400, _) = error else { Issue.record("\(error)"); return }
        }
        // A first delete removes whatever the record holds; a conditioned retry that no longer
        // matches is a no-op success, so another client's newer draft survives.
        _ = try await client.call("drafts/deleteCreation", ["scope": scope])
        #expect(try await client.call("drafts/getCreation", ["scope": scope]) == .null)
        _ = try await client.call("drafts/updateCreation", create)
        let stale = try #require(try await client.call("drafts/getCreation", ["scope": scope]))
        _ = try await client.call("drafts/updateCreation", ["scope": scope, "text": .string("rewritten elsewhere")])
        _ = try await client.call("drafts/deleteCreation", ["scope": scope, "ifStored": stale])
        #expect(try await client.call("drafts/getCreation", ["scope": scope])["text"]?.string == "rewritten elsewhere")
        // A delete whose record still matches removes it.
        let current = try #require(try await client.call("drafts/getCreation", ["scope": scope]))
        _ = try await client.call("drafts/deleteCreation", ["scope": scope, "ifStored": current])
        #expect(try await client.call("drafts/getCreation", ["scope": scope]) == .null)
    }

    /// `workspace.stageAttachment` saves a non-image file into the workspace and names it.
    @Test func stageAttachmentAnswersTheStagedFileFacts() async throws {
        let client = demoClient()
        let data = Data("hello".utf8)
        let out = try #require(try await client.call("workspace/stageAttachment",
            ["workspaceId": .string(workspaceId), "filename": "notes.txt", "mediaType": .null,
             "sizeBytes": .number(Double(data.count)), "dataBase64": .string(data.base64EncodedString())])["data"])
        #expect(out["filename"]?.string == "notes.txt")
        #expect(out["mediaType"]?.string == "application/octet-stream")
        #expect(out["sizeBytes"]?.int == 5)
        #expect(out["stagedPath"]?.string?.contains("staged/") == true)
        // A byte count that does not match the payload is refused, and so is an unknown workspace.
        do {
            _ = try await client.call("workspace/stageAttachment",
                ["workspaceId": .string(workspaceId), "filename": "notes.txt", "mediaType": .null,
                 "sizeBytes": .number(3), "dataBase64": .string(data.base64EncodedString())])
            Issue.record("a mismatched size answered")
        } catch let error as APIError {
            guard case .http(400, _) = error else { Issue.record("\(error)"); return }
        }
    }

    @Test func aLargeFileUploadsAndStages() async throws {
        let client = demoClient()
        let kind = try await AttachmentRules.pendingKind({ try await client.call($0, $1) }, data: Data(count: AttachmentRules.maxInlineStagedBytes + 1))
        // New chat saves the upload in its draft before the send stages it.
        let pending = DraftAttachment(kind: kind, mediaType: "application/zip", filename: "big.zip")
        let scope: JSONValue = ["kind": "creation", "draftId": "ios-upload"]
        _ = try await client.call("drafts/updateCreation", [
            "scope": scope, "projectPath": "/demo", "text": "hi", "createdAt": 1, "manualName": .null, "ai": .null,
            "intent": .null, "auto": .null, "execution": .null, "attachments": [pending.json],
        ])
        let saved = try await client.call("drafts/getCreation", ["scope": scope])
        #expect(saved["attachments"]?.array?.first.flatMap(DraftAttachment.init(json:)) == pending)
        let request = AttachmentRules.stageRequest(workspaceId: workspaceId, kind: kind, filename: "big.zip", mediaType: nil)
        let out = try #require(try await client.call("workspace/stageAttachment", request)["data"])
        #expect(out["sizeBytes"]?.int == AttachmentRules.maxInlineStagedBytes + 1)
    }
}
