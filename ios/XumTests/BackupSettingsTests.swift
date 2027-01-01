import Testing
@testable import Xum

/// Settings > Backup rules, ported from BackupSection.tsx, BackupPluginsCard.tsx and
/// src/common/utils/agentPluginSource.ts.
@MainActor
struct BackupSettingsTests {
    private typealias B = BackupSettings

    private static let saved: JSONValue = ["repoUrl": "git@github.com:me/dots.git", "branch": "main", "path": "xum/",
                                           "includeProjects": true, "includeMcp": false, "lastPushedCommit": "abc"]

    @Test func draftResolvesMissingFlagsToDefaultsAndSendsEveryFlag() {
        let d = B.Draft(json: Self.saved)
        #expect(d[.includeProjects])
        #expect(!d[.includeMcp])
        #expect(d[.includeSkills])
        #expect(!d[.includeGlobalArtifacts])
        let body = d.json().object ?? [:]
        #expect(body.count == 3 + B.Flag.allCases.count)
        #expect(body["lastPushedCommit"] == nil)
        #expect(B.Draft() == B.Draft(json: ["repoUrl": "", "branch": "main", "path": "xum/"]))
    }

    @Test func saveTrimsTheTypedFieldsAndOtherCallsSendTheSavedOnes() {
        var d = B.Draft()
        d.repoUrl = "  https://x/r.git "
        d.branch = " dev"
        #expect(BackupCalls.save(d).body?["repoUrl"] == "https://x/r.git")
        #expect(BackupCalls.save(d).body?["branch"] == "dev")
        #expect(BackupCalls.preview(d).body?["branch"] == " dev")
        #expect(BackupCalls.getSettings.body == nil)
    }

    @Test func missingFieldsAreReportedInFormOrder() {
        var d = B.Draft()
        d.branch = " "
        #expect(B.missingFieldError(d) == "Repository URL is required.")
        d.repoUrl = "r"
        #expect(B.missingFieldError(d) == "Branch is required.")
        d.branch = "main"
        d.path = ""
        #expect(B.missingFieldError(d) == "Subdirectory is required.")
        d.path = "xum/"
        #expect(B.missingFieldError(d) == nil)
    }

    @Test func artifactsExperimentGatesTheGlobalShelfRowAndRequest() {
        #expect(!B.contentOptions(artifactsEnabled: false).contains { $0.flag == .includeGlobalArtifacts })
        #expect(B.contentOptions(artifactsEnabled: true).contains { $0.flag == .includeGlobalArtifacts })
        let projectsOff = B.contentOptions(artifactsEnabled: false).first { $0.flag == .includeProjects }
        let projectsOn = B.contentOptions(artifactsEnabled: true).first { $0.flag == .includeProjects }
        #expect(projectsOff?.label != projectsOn?.label)
        #expect(B.contentOptions(artifactsEnabled: true).filter { $0.parent == .includeMcp }.map(\.flag) == [.includeMcpHeaders, .includeMcpCommands])
        var d = B.Draft()
        d[.includeGlobalArtifacts] = true
        #expect(!d.request(artifactsEnabled: false)[.includeGlobalArtifacts])
        #expect(d.request(artifactsEnabled: true)[.includeGlobalArtifacts])
    }

    @Test func refreshKeepsEditsAndReportsAChangeOfTheSavedSettings() {
        let saved = B.Draft(json: Self.saved)
        var next = saved
        next.branch = "other"
        let follow = B.refreshed(draft: saved, saved: saved, next: next)
        #expect(follow.draft == next && follow.changed)
        var edited = saved
        edited.path = "mine/"
        let r = B.refreshed(draft: edited, saved: saved, next: next)
        #expect(r.draft == edited)
        #expect(r.changed)
        #expect(!B.refreshed(draft: edited, saved: saved, next: saved).changed)
    }

    @Test func resultsUnwrapDataOrTheTypedError() {
        #expect(B.result(["success": true, "data": ["x": 1]]) == .success(["x": 1]))
        guard case let .failure(e) = B.result(["success": false, "error": ["code": "SECRET_DETECTED", "message": "Secrets found", "files": ["a", "b"], "secretApproval": "d1"]]) else {
            Issue.record("expected failure")
            return
        }
        #expect(e.code == "SECRET_DETECTED")
        #expect(e.text == "Secrets found: a, b")
        #expect(e.secretApproval == "d1")
        #expect(B.OperationError(.string("boom")).text == "boom")
    }

    // MARK: Approvals

    private static func error(_ code: String, _ extra: [String: JSONValue] = [:]) -> B.OperationError {
        var o: [String: JSONValue] = ["code": .string(code), "message": "m"]
        o.merge(extra) { $1 }
        return B.OperationError(.object(o))
    }

    private static let candidate: JSONValue = ["sourcePath": "/old/app", "name": "app", "memoryFileCount": 2, "token": "t1"]

    @Test func secretDigestIsSentOnlyWhileTheOverrideIsOnForTheBlockOnScreen() {
        let req = B.Draft(json: Self.saved)
        var f = BackupFlow()
        f.pushFailed(Self.error("SECRET_DETECTED", ["secretApproval": "d1"]))
        #expect(f.secretScanBlocked)
        #expect(f.pushCall(req).body?["approvedSecretDigest"] == nil)
        f.overrideSecretScan = true
        #expect(f.pushCall(req).body?["approvedSecretDigest"] == "d1")
        // Same digest again keeps the approval; a new digest means new bytes and resets it.
        f.pushFailed(Self.error("SECRET_DETECTED", ["secretApproval": "d1"]))
        #expect(f.overrideSecretScan)
        f.pushFailed(Self.error("SECRET_DETECTED", ["secretApproval": "d2"]))
        #expect(!f.overrideSecretScan)
        f.overrideSecretScan = true
        f.pushFailed(Self.error("GIT_ERROR"))
        #expect(!f.secretScanBlocked && !f.overrideSecretScan)
        #expect(f.pushCall(req).body?["approvedSecretDigest"] == nil)
    }

    @Test func pluginRemovalDigestRidesAlongOnlyAfterConfirmUntilAPushSucceeds() {
        let req = B.Draft(json: Self.saved)
        var f = BackupFlow()
        let nothingToConfirm = f.confirmPluginRemoval()
        #expect(!nothingToConfirm)
        f.pushFailed(Self.error("PLUGIN_REMOVAL_APPROVAL_REQUIRED", ["pluginRemoval": ["names": ["p"], "wholeList": false, "unreadable": true, "approval": "r1"]]))
        #expect(f.pluginRemoval?.names == ["p"])
        #expect(f.pushCall(req).body?["approvedPluginRemovalDigest"] == nil)
        let confirmed = f.confirmPluginRemoval()
        #expect(confirmed)
        #expect(f.pushCall(req).body?["approvedPluginRemovalDigest"] == "r1")
        // A later secret refusal keeps the removal approval for the next push.
        f.pushFailed(Self.error("SECRET_DETECTED", ["secretApproval": "d"]))
        #expect(f.pushCall(req).body?["approvedPluginRemovalDigest"] == "r1")
        f.pushed(B.PushResult(["commit": "c0ffee", "credential": "gh"]))
        #expect(f.pluginRemoval == nil)
        #expect(f.pushCall(req).body?["approvedPluginRemovalDigest"] == nil)
        #expect(f.statusMessage?.contains("c0ffee") == true)
    }

    @Test func removalCardTextFollowsWholeListNamesAndUnreadableEntries() {
        let whole = B.PluginRemoval(names: [], wholeList: true, unreadable: true, approval: "a")
        #expect(whole.intro != nil && whole.unreadableNote == nil)
        let named = B.PluginRemoval(names: ["p"], wholeList: false, unreadable: true, approval: "a")
        let unnamed = B.PluginRemoval(names: [], wholeList: false, unreadable: true, approval: "a")
        #expect(named.intro != nil && unnamed.intro == nil)
        #expect(named.unreadableNote != nil && unnamed.unreadableNote != nil && named.unreadableNote != unnamed.unreadableNote)
        #expect(B.PluginRemoval(names: ["p"], wholeList: false, unreadable: false, approval: "a").unreadableNote == nil)
    }

    @Test func restoreSendsCommandTokensOnlyOnceApprovedAndOnlyCheckedImports() {
        let req = B.Draft(json: Self.saved)
        var p = B.Preview()
        p.commandApprovals = [.init(path: "mcp.jsonc", command: "npx srv", token: "c1")]
        var f = BackupFlow()
        f.previewed(p)
        let withImports = B.Preview([
            "commandApprovals": [["path": "mcp.jsonc", "command": "npx srv", "token": "c1"]],
            "projectImports": [Self.candidate, ["sourcePath": "/old/lib", "name": "lib", "memoryFileCount": 1, "token": "t2"]],
        ])
        f.previewed(withImports)
        #expect(f.restoreCall(req).body?["approvedCommandTokens"] == [])
        #expect(f.restoreCall(req).body?["projectImports"] == [])
        f.approveCommands = true
        f.selections["t1"] = .init(approved: true, targetPath: "  /Users/me/app ")
        f.selections["t2"] = .init(approved: false, targetPath: "/Users/me/lib")
        let body = f.restoreCall(req).body
        #expect(body?["approvedCommandTokens"] == ["c1"])
        #expect(body?["projectImports"] == [["token": "t1", "targetPath": "/Users/me/app"]])
        #expect(body?["repoUrl"] == req.json()["repoUrl"])
    }

    @Test func aChangedCommandListMustBeApprovedAgainButTheSameOneKeepsItsApproval() {
        var p = B.Preview()
        p.commandApprovals = [.init(path: "a", command: "x", token: "c1")]
        var f = BackupFlow()
        f.previewed(p)
        f.approveCommands = true
        f.beginPreview()
        f.previewed(p)
        #expect(f.approveCommands)
        p.commandApprovals = [.init(path: "a", command: "y", token: "c2")]
        f.previewed(p)
        #expect(!f.approveCommands)
    }

    @Test func importSelectionsCarryOverByTokenAcrossPreviews() {
        var f = BackupFlow()
        let p = B.Preview(["projectImports": [Self.candidate]])
        f.previewed(p)
        f.selections["t1"] = .init(approved: true, targetPath: "/x")
        f.beginPreview()
        #expect(f.projectImports.isEmpty)
        f.previewed(p)
        #expect(f.selection("t1") == .init(approved: true, targetPath: "/x"))
        f.previewed(B.Preview(["projectImports": [["sourcePath": "/old/app", "name": "app", "memoryFileCount": 3, "token": "t9"]]]))
        #expect(f.selection("t9") == .init())
        #expect(f.selections["t1"] == nil)
    }

    @Test func restoreRefusalsReplaceTheStaleApprovalListsWithFreshUncheckedOnes() {
        var f = BackupFlow()
        f.previewed(B.Preview(["projectImports": [Self.candidate], "commandApprovals": [["path": "a", "command": "x", "token": "c1"]]]))
        f.approveCommands = true
        f.selections["t1"] = .init(approved: true, targetPath: "/x")
        f.restoreFailed(Self.error("COMMAND_APPROVAL_REQUIRED", ["commandApprovals": [["path": "a", "command": "z", "token": "c3"]]]))
        #expect(f.commandApprovals.map(\.token) == ["c3"])
        #expect(!f.approveCommands)
        #expect(f.selection("t1").approved)
        f.restoreFailed(Self.error("PROJECT_IMPORT_APPROVAL_REQUIRED", ["projectImports": [["sourcePath": "/s", "name": "n", "memoryFileCount": 0, "token": "t5"]]]))
        #expect(f.projectImports.map(\.token) == ["t5"])
        #expect(f.selection("t5") == .init())
        f.restoreFailed(Self.error("IO_ERROR", ["snapshotPath": "/snap"]))
        #expect(f.actionError?.hasSuffix("/snap") == true)
        #expect(f.projectImports.map(\.token) == ["t5"])
    }

    @Test func restoreOffersUnapprovedImportsAndMergesResults() {
        var f = BackupFlow()
        f.importResults = [.init(sourcePath: "/s", targetPath: "/t", name: "app", writtenFiles: ["a.md"], registered: true)]
        f.restored(B.RestoreResult([
            "snapshotPath": "/snap", "changedFiles": [], "projectBundleSkipped": false, "plugins": ["rows": [], "skipped": true, "warnings": []],
            "projectImportResults": [["sourcePath": "/s", "targetPath": "/t", "name": "app", "status": "imported", "writtenFiles": ["b.md"],
                                      "skippedFiles": ["c.md"], "registered": false]],
            "unapprovedProjectImports": [Self.candidate],
        ]))
        #expect(f.importResults.count == 1)
        #expect(f.importResults[0].writtenFiles == ["a.md", "b.md"])
        #expect(f.importResults[0].registered)
        #expect(f.importResults[0].tone == .warning)
        #expect(f.projectImports.map(\.token) == ["t1"])
        #expect(f.selection("t1") == .init())
        #expect(f.plugins.skipped)
        #expect(f.statusMessage?.contains("no files changed") == true)
        #expect(f.statusMessage?.contains("1 backed-up project was") == true)
    }

    @Test func aSettingsChangeClearsEverythingButImportResults() {
        var f = BackupFlow()
        f.previewed(B.Preview(["projectImports": [Self.candidate]]))
        f.importResults = [.init(sourcePath: "/s", targetPath: "/t", name: "n")]
        f.pushFailed(Self.error("SECRET_DETECTED", ["secretApproval": "d"]))
        f.settingsChanged()
        var expected = BackupFlow()
        expected.importResults = f.importResults
        #expect(f == expected)
    }

    @Test func pushReplacesTheBundleSoImportCandidatesGo() {
        var f = BackupFlow()
        f.previewed(B.Preview(["projectImports": [Self.candidate], "plugins": ["rows": [], "skipped": true, "warnings": []]]))
        f.pushed(B.PushResult(["commit": "c", "credential": "ssh", "shelfSkipped": ["big.png: over 8 MiB"]]))
        #expect(f.projectImports.isEmpty && f.selections.isEmpty)
        #expect(f.plugins == .empty)
        #expect(f.shelfSkipped == ["big.png: over 8 MiB"])
        #expect(f.preview == nil)
    }

    // MARK: Plugins

    private static func row(_ url: String, status: String = "missing", subpath: String? = nil) -> JSONValue {
        var source: [String: JSONValue] = ["type": "git", "url": .string(url), "ref": "main", "refType": "branch"]
        if let subpath { source["subpath"] = .string(subpath) }
        return ["name": .string(url), "source": .object(source), "lockedSha": .string(String(repeating: "a", count: 40)), "status": .string(status)]
    }

    @Test func reviewURLTakesPlainHttpsAndTheHttpsFormOfSshSources() {
        #expect(B.reviewURL(of: "https://github.com/o/r.git") == "https://github.com/o/r.git")
        #expect(B.reviewURL(of: "git@github.com:o/r.git") == "https://github.com/o/r.git")
        #expect(B.reviewURL(of: "ssh://git@gitlab.com:22/o/r") == "https://gitlab.com/o/r")
        #expect(B.reviewURL(of: "http://github.com/o/r") == nil)
        #expect(B.reviewURL(of: "https://u@github.com/o/r") == nil)
        #expect(B.reviewURL(of: "https://github.com/o/r?x=1") == nil)
        #expect(B.reviewURL(of: "https://github.com/o/%72") == nil)
        #expect(B.reviewURL(of: "h:o/r") == nil)
        #expect(B.reviewURL(of: "git@host:ext::x") == nil)
    }

    @Test func reviewURLRefusesHostsOnThisMachineInAnySpelling() {
        for url in ["https://localhost/r", "https://a.localhost/r", "https://127.0.0.1/r", "https://127.1/r", "https://0x7f000001/r",
                    "https://2130706433/r", "https://0/r", "https://017700000001/r", "https://github.com:70000/r", "https://foo.123/r"] {
            #expect(B.reviewURL(of: url) == nil, "\(url)")
        }
        #expect(B.reviewURL(of: "https://128.0.0.1/r") != nil)
        #expect(B.reviewURL(of: "https://github.com:443/o/r") != nil)
    }

    @Test func pluginsToReviewAreMissingRowsWithAReviewableSourceAsEntries() {
        let report = B.PluginReport(["rows": [Self.row("https://github.com/o/a"), Self.row("http://h.example/o/b"),
                                              Self.row("https://github.com/o/c", status: "installed"), Self.row("git@github.com:o/d.git")],
                                     "skipped": false, "warnings": []])
        let entries = B.pluginsToReview(report)
        #expect(entries.map { $0["source"]?["url"]?.string } == ["https://github.com/o/a", "git@github.com:o/d.git"])
        #expect(entries.allSatisfy { $0["status"] == nil && $0["lockedSha"] != nil })
        #expect(report.rows[1].addedByHand)
        #expect(report.rows[3].previewedOverHttps)
        #expect(!report.rows[0].previewedOverHttps)
        #expect(B.shownPlugins(report, dirty: true) == .empty)
        #expect(B.pluginsToReview(B.shownPlugins(report, dirty: true)).isEmpty)
    }

    @Test func pluginRowsShowTheShortRepoFolderAndPin() {
        let r = B.PluginRow(Self.row("git@github.com:o/r.git", subpath: "plugins/x"))
        #expect(r?.location == "github.com/o/r/plugins/x")
        #expect(r?.pin == "main · aaaaaaaaaaaa")
        #expect(PluginSettings.displayRepoUrl("https://github.com/o/r.git") == "github.com/o/r")
        #expect(B.PluginRow(Self.row("https://x/y", status: "bogus")) == nil)
    }

    @Test func restoredFileCountAndCredentialLabels() {
        #expect(B.describeRestoredFiles(1) == "1 file")
        #expect(B.describeRestoredFiles(3) == "3 files")
        #expect(B.credentialLabel("unknown") == "unknown")
        #expect(B.credentialLabel("gh") != B.credentialLabel("ssh"))
    }
}
