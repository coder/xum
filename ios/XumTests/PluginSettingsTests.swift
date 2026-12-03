import Foundation
import Testing
@testable import Xum

/// Settings > Plugins, ported from PluginsSettingsSection.tsx, PluginHooksPanel.tsx,
/// updateAllPlugins.ts and the agentPlugins schemas.
@MainActor
struct PluginSettingsTests {
    /// A server that answers each procedure from a queue and throws a `{success: false}` body as
    /// APIClient does.
    @MainActor
    final class Server {
        var calls: [SettingsCall] = []
        var answers: [String: [JSONValue]] = [:]

        func answer(_ procedure: String, _ bodies: JSONValue...) { answers[procedure, default: []].append(contentsOf: bodies) }

        func calls(_ procedure: String) -> [SettingsCall] { calls.filter { $0.procedure == procedure } }

        var store: ServerSettingsStore {
            ServerSettingsStore { procedure, body in
                self.calls.append(SettingsCall(procedure, body))
                guard var queue = self.answers[procedure], !queue.isEmpty else { return ["success": true, "data": .null] }
                let next = queue.removeFirst()
                self.answers[procedure] = queue
                if next["success"]?.bool == false { throw APIError.rejected(APIClient.resultError(next["error"])) }
                return next
            }
        }
    }

    private static let change: JSONValue = [
        "summary": "Adds skill grill", "after": "grill v2",
        "component": ["kind": "skills", "name": "grill", "fingerprint": "fp1"],
    ]

    private static func review(_ name: String = "grill", changes: [JSONValue] = [change]) -> JSONValue {
        ["success": true, "data": ["name": .string(name), "fromSha": "aaa", "toSha": "bbb", "version": "2.0.0", "changes": .array(changes)]]
    }

    private static func listForSettings(_ rows: [JSONValue]) -> JSONValue {
        ["list": ["success": true, "data": .array(rows)], "pendingSignOuts": ["kind": "none"]]
    }

    private static func row(_ name: String, managed: Bool = true) -> JSONValue {
        ["name": .string(name), "managed": .bool(managed), "present": true, "location": managed ? "managed" : "user",
         "skillCount": 1, "mcpServerCount": 0]
    }

    // MARK: Parsing

    @Test func listRowsKeepManagedAndUnmanagedPluginsWithOneNameApart() {
        let managed = PluginListItem(json: [
            "name": "grill", "managed": true, "present": true, "location": "managed", "version": "1.0.0",
            "source": ["type": "git", "url": "git@github.com:foo/grill.git", "ref": "0123456789abcdef", "refType": "commit", "subpath": "plugins/grill"],
            "lockedSha": "fedcba9876543210", "importedComponents": ["skills": ["a"], "mcpServers": []], "importedSkillCount": 1,
            "reviewRequiredCount": 2, "skillCount": 3, "mcpServerCount": 1,
        ])
        let unmanaged = PluginListItem(json: Self.row("grill", managed: false))
        #expect(managed?.id != unmanaged?.id)
        #expect(managed?.needsReview == true)
        #expect(unmanaged?.needsReview == false)
        #expect(managed?.importedComponents == PluginImports(skills: ["a"], mcpServers: []))
        #expect(managed.flatMap(PluginSettings.sourceLine) == "github.com/foo/grill/plugins/grill @ 0123456789ab · fedcba987654")
        #expect(PluginListItem(json: ["managed": true]) == nil)
    }

    @Test func pendingSignOutsReadEachRecordKind() {
        #expect(PluginPendingSignOuts(json: ["kind": "pending", "servers": ["docs"], "lastError": "offline"]) == .pending(servers: ["docs"], lastError: "offline"))
        #expect(PluginPendingSignOuts(json: ["kind": "broken", "reason": "unreadable"]) == .broken(reason: "unreadable"))
        #expect(!PluginPendingSignOuts(json: ["kind": "none"]).shown)
        #expect(!PluginPendingSignOuts(json: nil).shown)
    }

    @Test func hooksParseEachHandlerAndTheFileReview() throws {
        let hooks = try #require(PluginHooks(json: [
            "hooks": [
                ["key": "k1", "hash": "h1", "event": "PostToolUse", "status": "runnable", "source": "hooks.json", "review": "changed",
                 "handler": ["type": "mcp_tool", "server": "docs", "tool": "lint", "input": ["path": "x"], "timeoutSeconds": 45]],
                ["key": "k2", "hash": "h2", "event": "stop", "status": "runnable", "source": "hooks.json",
                 "handler": ["type": "cursor-command", "command": "./run.sh", "declared": "{\"command\":\"./run.sh\"}"]],
                ["key": "k3", "hash": "h3", "event": "Stop", "status": "unsupported-handler", "handler": ["type": "command", "summary": "echo hi"]],
                ["key": "bad", "handler": ["type": "mcp_tool"]],
            ],
            "fileReview": ["digest": "d1", "changes": [["summary": "Adds hooks.json"]]],
        ]))
        #expect(hooks.hooks.map(\.key) == ["k1", "k2", "k3"])
        #expect(hooks.hooks[0].review == .changed)
        #expect(hooks.hooks[0].handler == .mcpTool(server: "docs", tool: "lint", input: ["path": "x"], timeoutSeconds: 45, statusMessage: nil))
        #expect(hooks.hooks[1].handler.isCursorCommand)
        #expect(!hooks.hooks[2].runnable)
        #expect(hooks.fileReview?.digest == "d1")
        #expect(hooks.fileReview?.changes.count == 1)
    }

    @Test func aPreviewNeedsItsShaDigestAndManifestName() throws {
        var json: [String: JSONValue] = [
            "source": ["type": "git", "url": "https://github.com/foo/grill", "ref": "main", "refType": "branch"],
            "method": ["kind": "agent-plugin"], "methods": [["kind": "agent-plugin"], ["kind": "skills"]],
            "lockedSha": "abc", "consentDigest": "digest", "manifest": ["name": "grill"],
            "skills": [["name": "s1"], ["name": "s2"]], "mcpServers": [["serverName": "docs", "transport": "http", "summary": "https://x"]],
        ]
        let preview = try #require(PluginInstallPreview(json: .object(json)))
        #expect(preview.allComponents == PluginImports(skills: ["s1", "s2"], mcpServers: ["docs"]))
        #expect(preview.methods.count == 2)
        json["consentDigest"] = nil
        #expect(PluginInstallPreview(json: .object(json)) == nil)
        #expect(PluginSourcePreview(json: ["kind": "other"]) == nil)
    }

    // MARK: Request shapes

    @Test func hookTrustSendsTheHashOnScreenAndTheFileDigestOnlyWhenThereIsOne() throws {
        let hook = try #require(PluginHook(json: ["key": "k1", "hash": "h1", "handler": ["type": "cursor-prompt", "declared": "p"]]))
        #expect(PluginCalls.setHookTrust("grill", hook: hook, state: .trusted, fileReviewDigest: "d1")
            == SettingsCall("agentPlugins/setHookTrust", ["name": "grill", "key": "k1", "hash": "h1", "state": "trusted", "fileReviewDigest": "d1"]))
        #expect(PluginCalls.setHookTrust("grill", hook: hook, state: .disabled, fileReviewDigest: nil)
            == SettingsCall("agentPlugins/setHookTrust", ["name": "grill", "key": "k1", "hash": "h1", "state": "disabled"]))
    }

    @Test func updateConsentNamesTheReviewedShasAndOnlyTheShownComponents() throws {
        let review = try #require(PluginUpdateReview(json: Self.review(changes: [Self.change, ["summary": "Removes a warning"]])["data"]))
        #expect(PluginCalls.update("grill", consent: PluginUpdateConsent(review: review)) == SettingsCall("agentPlugins/update", [
            "name": "grill",
            "consent": ["fromSha": "aaa", "toSha": "bbb", "reviewed": [["kind": "skills", "name": "grill", "fingerprint": "fp1"]]],
        ]))
        #expect(PluginCalls.update("grill", consent: nil) == SettingsCall("agentPlugins/update", ["name": "grill", "consent": .null]))
        #expect(PluginCalls.updateWithoutConsent("grill").body?["consent"] == nil)
        #expect(PluginCalls.confirmComponentReview(review) == SettingsCall("agentPlugins/confirmComponentReview", [
            "name": "grill", "expectedLockedSha": "aaa", "reviewed": [["kind": "skills", "name": "grill", "fingerprint": "fp1"]],
        ]))
    }

    @Test func previewTrimsItsFieldsAndSendsEmptyOnesAsNull() {
        #expect(PluginCalls.preview(input: " foo/grill ", ref: "  ", subpath: " plugins/a ", method: nil) == SettingsCall("agentPlugins/preview", [
            "input": "foo/grill", "ref": .null, "subpath": "plugins/a", "method": .null,
        ]))
        #expect(PluginCalls.preview(input: "x", ref: "v1", subpath: "", method: PluginInstallMethod(kind: "cursor-marketplace", entry: "grill"))
            .body?["method"] == ["kind": "cursor-marketplace", "entry": "grill"])
    }

    @Test func installAndComponentSavesCarryTheReviewedTreeAndSelection() throws {
        let preview = try #require(PluginInstallPreview(json: [
            "source": ["url": "https://github.com/foo/grill", "ref": "main", "refType": "branch", "subpath": "p"],
            "method": ["kind": "agent-plugin"], "lockedSha": "abc", "consentDigest": "digest", "manifest": ["name": "grill"],
        ]))
        let selected = PluginImports(skills: ["s1"], mcpServers: [])
        #expect(PluginCalls.install(preview, selected: selected) == SettingsCall("agentPlugins/install", [
            "source": ["type": "git", "url": "https://github.com/foo/grill", "ref": "main", "refType": "branch", "subpath": "p"],
            "method": ["kind": "agent-plugin"], "expectedSha": "abc", "expectedConsentDigest": "digest",
            "importedComponents": ["skills": ["s1"], "mcpServers": []],
        ]))
        let legacy = try #require(PluginInventory(json: ["lockedSha": "abc", "contentHash": "h", "skills": [["name": "s1"]], "mcpServers": []]))
        #expect(PluginCalls.setComponents("grill", inventory: legacy, selected: .empty) == SettingsCall("agentPlugins/setComponents", [
            "name": "grill", "expectedLockedSha": "abc", "expectedContentHash": "h", "expectedImportedComponents": .null,
            "importedComponents": ["skills": [], "mcpServers": []],
        ]))
    }

    // MARK: Update flows

    @Test func anUpdateWithChangesWaitsForItsReviewAndTheConfirmationSendsTheConsent() async throws {
        let server = Server()
        server.answer("agentPlugins/listForSettings", Self.listForSettings([Self.row("grill")]))
        server.answer("agentPlugins/previewUpdate", Self.review())
        let model = PluginsSettingsModel()
        let s = server.store
        await model.refresh(s)
        await model.update("grill", s)
        #expect(server.calls("agentPlugins/update").isEmpty)
        let open = try #require(model.openUpdateReview)
        #expect(open.name == "grill")

        server.answer("agentPlugins/listForSettings", Self.listForSettings([Self.row("grill")]))
        await model.confirmUpdate(open, s)
        #expect(server.calls("agentPlugins/update").map(\.body) == [[
            "name": "grill", "consent": ["fromSha": "aaa", "toSha": "bbb", "reviewed": [["kind": "skills", "name": "grill", "fingerprint": "fp1"]]],
        ]])
        #expect(model.openUpdateReview == nil)
    }

    @Test func anUpdateWithoutChangesAppliesRightAwayWithANullConsent() async {
        let server = Server()
        server.answer("agentPlugins/previewUpdate", Self.review(changes: []))
        let model = PluginsSettingsModel()
        await model.update("grill", server.store)
        #expect(server.calls("agentPlugins/update").map(\.body) == [["name": "grill", "consent": .null]])
        #expect(model.openUpdateReview == nil)
    }

    @Test func aRefusedConfirmationKeepsTheReviewOpenAndShowsTheRefusal() async throws {
        let server = Server()
        server.answer("agentPlugins/listForSettings", Self.listForSettings([Self.row("grill")]), Self.listForSettings([Self.row("grill")]))
        server.answer("agentPlugins/previewUpdate", Self.review())
        server.answer("agentPlugins/update", ["success": false, "error": "The plugin changed since the review."])
        let model = PluginsSettingsModel()
        let s = server.store
        await model.refresh(s)
        await model.update("grill", s)
        await model.confirmUpdate(try #require(model.openUpdateReview), s)
        #expect(model.error == "The plugin changed since the review.")
        #expect(model.openUpdateReview != nil)
    }

    @Test func updateAllAppliesOnlyUnchangedUpdatesWithoutConsentAndQueuesTheRest() async {
        let server = Server()
        server.answer("agentPlugins/previewUpdate", Self.review("a", changes: []), Self.review("b"), ["success": false, "error": "offline"])
        let checks = [
            PluginUpdateCheck(name: "a", status: .updateAvailable), PluginUpdateCheck(name: "b", status: .updateAvailable),
            PluginUpdateCheck(name: "c", status: .updateAvailable), PluginUpdateCheck(name: "d", status: .tagMoved),
            PluginUpdateCheck(name: "e", status: .error), PluginUpdateCheck(name: "f", status: .upToDate),
        ]
        var progress: [String] = []
        let s = server.store
        let result = await PluginSettings.updateAll(checks, perform: { try await s.perform($0) }, onProgress: { progress.append($0) })
        #expect(progress == ["a", "b", "c"])
        #expect(server.calls("agentPlugins/update") == [SettingsCall("agentPlugins/update", ["name": "a"])])
        #expect(result.updated == ["a"])
        #expect(result.reviews.map(\.name) == ["b"])
        #expect(result.failures == [.init(name: "c", error: "offline")])
        #expect(result.tagMoved == ["d"])
        #expect(result.checkFailures == ["e"])
        let status = PluginSettings.updateAllStatus(result, waiting: result.reviews)
        #expect(status?.warning == true)
        #expect(status?.message.contains("Review needed for b") == true)
        #expect(PluginSettings.updateAllStatus(result, waiting: [])?.message.contains("Review needed") == false)
    }

    @Test func updateAllCountsManagedRowsOnly() {
        let items = [Self.row("a"), Self.row("b", managed: false)].compactMap(PluginListItem.init(json:))
        let checks = ["a": PluginUpdateCheck(name: "a", status: .updateAvailable), "b": PluginUpdateCheck(name: "b", status: .updateAvailable)]
        #expect(PluginSettings.updateAllChecks(items, checks).map(\.name) == ["a"])
    }

    @Test func theReviewQueueSettlesByIdentityAndOpensOnlyReviewsWithAManagedRow() throws {
        let first = try #require(PluginUpdateReview(json: Self.review("a")["data"]))
        let again = try #require(PluginUpdateReview(json: Self.review("a")["data"]))
        let gone = try #require(PluginUpdateReview(json: Self.review("gone")["data"]))
        let items = [Self.row("a"), Self.row("gone", managed: false)].compactMap(PluginListItem.init(json:))
        var queue = PluginUpdateReviewQueue()
        queue.show([gone, first])
        #expect(queue.open(items)?.id == first.id)
        queue.settle(again)
        #expect(queue.reviews.count == 2)
        queue.settle(nil)
        #expect(queue.reviews.count == 2)
        queue.settle(first)
        #expect(queue.open(items) == nil)
        queue.drop("gone")
        #expect(queue.reviews.isEmpty)
    }

    @Test func hookDecisionsReloadAfterARefusalAndSendTheLoadedFileDigest() async throws {
        let hooks: JSONValue = ["success": true, "data": [
            "hooks": [["key": "k1", "hash": "h1", "event": "stop", "handler": ["type": "cursor-prompt", "declared": "p"]]],
            "fileReview": ["digest": "d1", "changes": []],
        ]]
        let server = Server()
        server.answer("agentPlugins/getHooks", hooks, hooks)
        server.answer("agentPlugins/setHookTrust", ["success": false, "error": "The hook changed."])
        let model = PluginHooksModel(name: "grill")
        let s = server.store
        await model.load(s)
        await model.decide(try #require(model.data?.hooks.first), .trusted, s)
        #expect(server.calls("agentPlugins/setHookTrust").first?.body?["fileReviewDigest"] == "d1")
        #expect(server.calls("agentPlugins/getHooks").count == 2)
        #expect(model.error == "The hook changed.")
        #expect(!model.busy)
    }

    // MARK: Helpers

    @Test func componentImportsTreatAMissingSelectionAsImportEverything() throws {
        let legacy = try #require(PluginInventory(json: ["lockedSha": "a", "contentHash": "h", "skills": [["name": "s1"], ["name": "s2"]],
                                                         "mcpServers": [["serverName": "docs", "transport": "http", "summary": ""]]]))
        #expect(PluginSettings.effectiveImports(legacy) == PluginImports(skills: ["s1", "s2"], mcpServers: ["docs"]))
        let picked = try #require(PluginInventory(json: ["lockedSha": "a", "contentHash": "h", "skills": [["name": "s1"], ["name": "s2"]],
                                                         "mcpServers": [], "importedComponents": ["skills": ["s2", "removed"], "mcpServers": []]]))
        #expect(PluginSettings.effectiveImports(picked) == PluginImports(skills: ["s2"], mcpServers: []))
        #expect(PluginSettings.sameImports(PluginImports(skills: ["a", "b"], mcpServers: []), PluginImports(skills: ["b", "a"], mcpServers: [])))
        #expect(!PluginSettings.sameImports(nil, .empty))
        #expect(PluginSettings.sameImports(nil, nil))
        let counts = PluginSettings.changeCounts(selected: PluginImports(skills: ["s1"], mcpServers: ["docs"]),
                                                 imported: PluginImports(skills: ["s2"], mcpServers: ["docs"]))
        #expect(counts.added == 1 && counts.removed == 1)
    }

    @Test func numbersFormatAsJavaScriptDoes() {
        let cases: [(Double, String)] = [(1, "1"), (0.5, "0.5"), (1e21, "1e+21"), (1e-7, "1e-7"), (123_456_789_012, "123456789012"),
                                         (-2.5, "-2.5"), (0.000001, "0.000001"), (1e16, "10000000000000000"), (1.5e300, "1.5e+300"),
                                         (100, "100"), (0.1 + 0.2, "0.30000000000000004"), (0, "0")]
        for (value, js) in cases { #expect(PluginSettings.jsNumber(value) == js) }
    }

    @Test func hookInputPrettyPrintsWhileSmallAndStaysCompactWhenLarge() {
        let input: JSONValue = ["b": 1, "a": ["x", true, .null]]
        #expect(PluginSettings.formatHookInput(input) == "{\n  \"a\": [\n    \"x\",\n    true,\n    null\n  ],\n  \"b\": 1\n}")
        let large: JSONValue = ["text": .string(String(repeating: "x", count: 3000))]
        #expect(PluginSettings.formatHookInput(large) == "{\"text\":\"\(String(repeating: "x", count: 3000))\"}")
        #expect(PluginSettings.jsQuote("a\"\\\n\u{1}") == "\"a\\\"\\\\\\n\\u0001\"")
    }

    @Test func hookDetailShowsTheWholeEntryWithInvisibleControlsMarked() {
        let declared = String(repeating: "y", count: 5000) + "\u{202E}"
        let detail = PluginSettings.hookDetail(.cursorPrompt(declared: declared))
        #expect(detail?.noun == "entry")
        #expect(detail?.text == String(repeating: "y", count: 5000) + "<U+202E>")
        #expect(PluginSettings.hookDetail(.mcpTool(server: "s", tool: "t", input: [:], timeoutSeconds: nil, statusMessage: nil)) == nil)
    }

    @Test func reviewTextMarksInvisibleCharactersAndKeepsLineBreaksOnMultilineText() {
        #expect(PluginSettings.showInvisibleControls("a\u{200B}b\r\nc\rd\te\u{202E}f\u{7}") == "a<U+200B>b\r\nc<U+000D>d\te<U+202E>f<U+0007>")
        #expect(PluginSettings.showOneLineControls("a\tb\nc") == "a<U+0009>b<U+000A>c")
    }

    @Test func hookStatusNotesFollowTheHandlerEventAndMatcher() throws {
        func hook(_ handler: JSONValue, event: String = "stop", matcher: String? = nil, status: String = "runnable") throws -> PluginHook {
            var json: [String: JSONValue] = ["key": "k", "hash": "h", "event": .string(event), "status": .string(status), "handler": handler]
            if let matcher { json["matcher"] = .string(matcher) }
            return try #require(PluginHook(json: .object(json)))
        }
        let command: JSONValue = ["type": "cursor-command", "command": "x", "declared": "x"]
        #expect(PluginSettings.hookStatusNote(try hook(command)) == nil)
        #expect(PluginSettings.hookStatusNote(try hook(command, event: "beforeShellExecution"))?.contains("event") == true)
        #expect(PluginSettings.hookStatusNote(try hook(command, matcher: "Edit"))?.contains("matcher") == true)
        #expect(PluginSettings.hookStatusNote(try hook(["type": "cursor-prompt", "declared": "p"]))?.contains("prompt") == true)
        let mcp: JSONValue = ["type": "mcp_tool", "server": "s", "tool": "t"]
        #expect(PluginSettings.hookStatusNote(try hook(mcp)) == nil)
        #expect(PluginSettings.hookStatusNote(try hook(mcp, status: "claude-plugin")) != nil)
    }

    @Test func timeoutsAreCappedAndNameWhatTheHookDeclares() {
        #expect(PluginSettings.describeTimeout(nil) == "default timeout 10s")
        #expect(PluginSettings.describeTimeout(5) == "timeout 5s")
        #expect(PluginSettings.describeTimeout(45) == "timeout 30s (declares 45s, capped)")
        #expect(PluginSettings.describeTimeout(2e9) == "timeout 30s (declares over 10^9s, capped)")
    }

    @Test func skillsCliSourcesMatchTheWebRules() {
        let ok = ["owner/repo", " owner/repo ", "https://github.com/o/r", "https://example.com/o/r.git", "git@github.com:o/r.git",
                  "https://dev.azure.com/o/p/_git/r"]
        for source in ok { #expect(PluginSettings.skillsCliSourceProblem(source) == nil) }
        #expect(PluginSettings.skillsCliSourceProblem("owner/repo/sub") == PluginSettings.skillsCliRefOrSubpathProblem)
        #expect(PluginSettings.skillsCliSourceProblem("owner/repo@main") == PluginSettings.skillsCliRefOrSubpathProblem)
        #expect(PluginSettings.skillsCliSourceProblem("./local") == PluginSettings.skillsCliNotRemoteProblem)
        #expect(PluginSettings.skillsCliSourceProblem("https://example.com/file.zip") == PluginSettings.skillsCliNotGitHttpsProblem)
        #expect(PluginSettings.skillsCliSourceProblem("owner/repo;rm") == PluginSettings.skillsCliUnsafeCharacterProblem)
        #expect(!PluginSettings.offersSkillsCli(input: "owner/repo", ref: "main", subpath: "", skills: ["s"]))
        #expect(!PluginSettings.offersSkillsCli(input: "owner/repo", ref: "", subpath: "", skills: []))
        #expect(PluginSettings.offersSkillsCli(input: "owner/repo", ref: "", subpath: " ", skills: ["s"]))
    }

    @Test func marketplacePicksTheEntryPreviewedBeforeBackElseTheFirstThatInstalls() {
        let build = { (file: PluginMarketplaceFile, ok: Bool) in PluginMarketplaceBuild(file: file, source: "", skillCount: nil, installable: ok, reason: nil) }
        let entries = [
            PluginMarketplaceEntry(name: "a", description: nil, builds: [build(.cursor, false)]),
            PluginMarketplaceEntry(name: "b", description: nil, builds: [build(.claude, true)]),
            PluginMarketplaceEntry(name: "c", description: nil, builds: [build(.cursor, true), build(.agents, true)]),
        ]
        #expect(PluginSettings.initialPick(entries, again: "c") == 2)
        #expect(PluginSettings.initialPick(entries, again: "a") == 1)
        #expect(PluginSettings.initialPick(entries, again: nil) == 1)
        #expect(PluginSettings.entrySelector(entries[2], entries[2].builds[1]) == PluginInstallMethod(kind: "agents-marketplace", entry: "c"))
        #expect(PluginSettings.installMethodChoicesShown(methods: [PluginInstallMethod(kind: "skills")], cliOffered: true))
        #expect(!PluginSettings.installMethodChoicesShown(methods: [PluginInstallMethod(kind: "skills")], cliOffered: false))
    }

    @Test func repositoryUrlsDisplayWithoutSchemeOrGitSuffix() {
        #expect(PluginSettings.displayRepoUrl("https://github.com/foo/grill.git") == "github.com/foo/grill")
        #expect(PluginSettings.displayRepoUrl("git@gitlab.com:foo/grill.git") == "gitlab.com/foo/grill")
        #expect(PluginSettings.displayRepoUrl("ssh://git@host/x") == "ssh://git@host/x")
    }
}
