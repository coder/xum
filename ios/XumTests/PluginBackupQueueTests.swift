import Foundation
import Testing
@testable import Xum

/// The install queue of a settings backup's plugins, ported from pluginBackupQueue.tsx,
/// BackupInstallQueue and PluginsSettingsSection.backupQueue.test.tsx.
@MainActor
struct PluginBackupQueueTests {
    typealias Server = PluginSettingsTests.Server

    private static let pinned = String(repeating: "a", count: 40)
    private static let latest = String(repeating: "b", count: 40)

    private static func backedUp(_ name: String, url: String? = nil, ref: String = "main", refType: String = "branch",
                                 subpath: String? = nil, imported: JSONValue? = nil) -> JSONValue {
        var source: [String: JSONValue] = ["type": "git", "url": .string(url ?? "https://github.com/example/\(name).git"),
                                           "ref": .string(ref), "refType": .string(refType)]
        if let subpath { source["subpath"] = .string(subpath) }
        var o: [String: JSONValue] = ["name": .string(name), "source": .object(source), "lockedSha": .string(pinned)]
        if let imported { o["importedComponents"] = imported }
        return .object(o)
    }

    private static func entry(_ json: JSONValue) throws -> PluginBackupEntry { try #require(PluginBackupEntry(json: json)) }

    private static func previewJSON(_ name: String, ref: String = pinned, refType: String = "commit", sha: String = pinned,
                                    method: String = "agent-plugin", skills: [String] = [], servers: [String] = []) -> JSONValue {
        ["source": ["type": "git", "url": .string("https://github.com/example/\(name).git"), "ref": .string(ref), "refType": .string(refType)],
         "method": ["kind": .string(method)], "methods": [["kind": .string(method)]], "lockedSha": .string(sha),
         "manifest": ["name": .string(name)], "consentDigest": .string("digest-\(name)"),
         "skills": .array(skills.map { ["name": .string($0)] }),
         "mcpServers": .array(servers.map { ["serverName": .string($0), "transport": "http", "summary": ""] })]
    }

    private static func preview(_ name: String, ref: String = pinned, refType: String = "commit", sha: String = pinned,
                                method: String = "agent-plugin", skills: [String] = [], servers: [String] = []) throws -> PluginInstallPreview {
        try #require(PluginInstallPreview(json: previewJSON(name, ref: ref, refType: refType, sha: sha, method: method, skills: skills, servers: servers)))
    }

    private static func previewAnswer(_ json: JSONValue) -> JSONValue { ["success": true, "data": ["kind": "plugin", "preview": json]] }

    // MARK: Preview requests

    @Test func theReviewPreviewsThePinnedCommitAtAnHttpsAddress() throws {
        #expect(PluginBackupReview.previewRequest(try Self.entry(Self.backedUp("alpha")))?.call == SettingsCall("agentPlugins/preview", [
            "input": "https://github.com/example/alpha.git", "ref": .string(Self.pinned), "subpath": .null, "method": .null,
        ]))
        let ssh = try Self.entry(Self.backedUp("alpha", url: "git@github.com:example/alpha.git"))
        #expect(PluginBackupReview.previewRequest(ssh)?.input == "https://github.com/example/alpha.git")
        let monorepo = try Self.entry(Self.backedUp("alpha", subpath: "plugins/alpha"))
        #expect(PluginBackupReview.previewRequest(monorepo)?.subpath == "plugins/alpha")
        #expect(PluginBackupReview.seededForm(monorepo) == ("https://github.com/example/alpha.git", Self.pinned, "plugins/alpha"))
    }

    @Test func aSourceWithoutAPlainHttpsAddressIsNeverPreviewedOrOfferedToTheForm() throws {
        let urls = ["http://host.example/gone.git", "git://host.example/gone.git", "ssh://git@host.example",
                    "https://github.com\\@attacker.example/gone.git", "https://127.0.0.1/example/gone.git", "git@127.0.0.1:example/gone.git"]
        for url in urls {
            let entry = try Self.entry(Self.backedUp("gone", url: url))
            #expect(PluginBackupReview.previewRequest(entry) == nil, "\(url)")
            #expect(PluginBackupReview.seededForm(entry) == ("", "", ""), "\(url)")
        }
    }

    @Test func aNotPreviewedPluginShowsWhyAndFetchesNothing() async throws {
        let server = Server()
        let add = PluginAddModel(seed: try Self.entry(Self.backedUp("gone", url: "http://host.example/gone.git")))
        await add.previewBackedUp(server.store)
        #expect(server.calls.isEmpty)
        #expect(add.error?.contains("comes from a source that is not https") == true)
        #expect(add.input.isEmpty)
    }

    // MARK: Install

    @Test func theBackedUpPluginPreviewsOnceAndInstallsAtThePinnedCommitTrackingItsBranch() async throws {
        let server = Server()
        server.answer("agentPlugins/preview", Self.previewAnswer(Self.previewJSON("alpha")))
        let add = PluginAddModel(seed: try Self.entry(Self.backedUp("alpha", url: "git@github.com:example/alpha.git")))
        let s = server.store
        await add.previewBackedUp(s)
        await add.previewBackedUp(s)
        #expect(server.calls("agentPlugins/preview").count == 1)
        #expect(await add.install(s))
        #expect(server.calls("agentPlugins/install").map(\.body) == [[
            "source": ["type": "git", "url": "https://github.com/example/alpha.git", "ref": "main", "refType": "branch"],
            "method": ["kind": "agent-plugin"], "expectedSha": .string(Self.pinned), "expectedConsentDigest": "digest-alpha",
            "importedComponents": ["skills": [], "mcpServers": []],
        ]])
    }

    @Test func aFailedPreviewShowsItsError() async throws {
        let server = Server()
        server.answer("agentPlugins/preview", ["success": false, "error": "Could not fetch https://github.com/example/gone.git"])
        let add = PluginAddModel(seed: try Self.entry(Self.backedUp("gone")))
        await add.previewBackedUp(server.store)
        #expect(add.error == "Could not fetch https://github.com/example/gone.git")
        #expect(add.preview == nil)
        #expect(!add.busy)
    }

    @Test func anEditedRefRecordsWhatTheUserPreviewedNotTheBackupsBranch() throws {
        let seed = try Self.entry(Self.backedUp("alpha"))
        let otherCommit = try Self.preview("alpha", ref: Self.latest, sha: Self.latest)
        #expect(PluginBackupReview.installSource(otherCommit, seed) == otherCommit.source)
        let otherBranch = try Self.preview("alpha", ref: "develop", refType: "branch", sha: Self.latest)
        #expect(PluginBackupReview.installSource(otherBranch, seed) == otherBranch.source)
        // A branch whose tip is the pinned commit is still another checkout than the pinned commit.
        let tipIsPinned = try Self.preview("alpha", ref: "develop", refType: "branch")
        #expect(PluginBackupReview.installSource(tipIsPinned, seed).ref == "develop")
        let commitBackup = try Self.entry(Self.backedUp("alpha", ref: Self.pinned, refType: "commit"))
        #expect(PluginBackupReview.installSource(try Self.preview("alpha"), commitBackup).refType == "commit")
    }

    @Test func theOrdinaryAddFlowInstallsTheSourceItsPreviewResolved() async throws {
        let server = Server()
        server.answer("agentPlugins/preview", Self.previewAnswer(Self.previewJSON("alpha")))
        let add = PluginAddModel()
        add.input = "example/alpha"
        let s = server.store
        await add.preview(nil, s)
        _ = await add.install(s)
        #expect(server.calls("agentPlugins/install").first?.body?["source"]?["refType"] == "commit")
    }

    // MARK: Components

    @Test func onlyTheComponentsTheBackupKeptAndThePreviewStillOffersStartSelected() throws {
        let seed = try Self.entry(Self.backedUp("alpha", imported: ["skills": ["keep", "gone"], "mcpServers": ["docs"]]))
        let preview = try Self.preview("alpha", skills: ["keep", "drop"], servers: ["docs", "other"])
        #expect(PluginBackupReview.selectedComponents(preview, seed) == PluginImports(skills: ["keep"], mcpServers: ["docs"]))
        let noChoice = try Self.entry(Self.backedUp("alpha"))
        #expect(PluginBackupReview.selectedComponents(preview, noChoice) == preview.allComponents)
        let elsewhere = try Self.preview("alpha", ref: Self.latest, sha: Self.latest, skills: ["keep", "drop"])
        #expect(PluginBackupReview.selectedComponents(elsewhere, seed) == elsewhere.allComponents)
    }

    @Test func anotherInstallMethodStartsFromItsOwnDefaultsAndTheFirstBringsTheBackupBack() throws {
        let entry = try Self.entry(Self.backedUp("alpha"))
        var seed = PluginBackupSeed(entry)
        #expect(seed.seed(for: try Self.preview("alpha")) == entry)
        #expect(seed.seed(for: try Self.preview("alpha", method: "skills")) == nil)
        #expect(seed.seed(for: try Self.preview("alpha")) == entry)
        var none = PluginBackupSeed(nil)
        #expect(none.seed(for: try Self.preview("alpha")) == nil)
    }

    @Test func pickingAnotherMethodInstallsWithItsOwnComponentsAndSource() async throws {
        let server = Server()
        server.answer("agentPlugins/preview", Self.previewAnswer(Self.previewJSON("alpha", skills: ["a", "b"])),
                      Self.previewAnswer(Self.previewJSON("alpha", method: "skills", skills: ["a", "b"])))
        let add = PluginAddModel(seed: try Self.entry(Self.backedUp("alpha", imported: ["skills": ["a"], "mcpServers": []])))
        let s = server.store
        await add.previewBackedUp(s)
        #expect(add.selected.skills == ["a"])
        await add.pickMethod(PluginInstallMethod(kind: "skills"), s)
        #expect(add.selected.skills == ["a", "b"])
        _ = await add.install(s)
        #expect(server.calls("agentPlugins/preview").last?.body?["method"] == ["kind": "skills"])
        #expect(server.calls("agentPlugins/install").first?.body?["source"]?["ref"] == .string(Self.pinned))
    }

    // MARK: Queue

    @Test func theQueueReviewsEachPluginInOrderAndReportsInstallsWhenItEnds() throws {
        var queue = PluginBackupQueue(try [Self.backedUp("alpha"), Self.backedUp("beta"), Self.backedUp("gamma")].map(Self.entry))
        #expect(queue.current?.name == "alpha")
        #expect(queue.header == "From backup: 1 of 3 · ")
        #expect(queue.next(installed: true) == .review(index: 1))
        #expect(queue.current?.name == "beta")
        #expect(queue.next(installed: false) == .review(index: 2))
        #expect(queue.next(installed: false) == .finished(installedAny: true))
    }

    @Test func skippingEveryPluginEndsWithoutAnInstallNotice() throws {
        var queue = PluginBackupQueue(try [Self.backedUp("alpha"), Self.backedUp("beta")].map(Self.entry))
        #expect(queue.next(installed: false) == .review(index: 1))
        #expect(queue.next(installed: false) == .finished(installedAny: false))
    }

    @Test func cancellingReportsOnlyTheInstallsAlreadyMade() throws {
        var queue = PluginBackupQueue(try [Self.backedUp("alpha"), Self.backedUp("beta")].map(Self.entry))
        #expect(queue.close == .finished(installedAny: false))
        _ = queue.next(installed: true)
        #expect(queue.close == .finished(installedAny: true))
    }
}
