import Foundation
import Testing
@testable import Xum

/// The Workspace Info branch picker runs the web BranchSelector's exact git commands through
/// `workspace/executeBash`: a repo probe, the current branch, the local list capped like the
/// web, expandable remote lists with their pseudo-refs hidden, and an argv checkout whose
/// remote rows check out the short name. A failed checkout surfaces git's own error text.
@MainActor
struct WorkspaceInfoBranchTests {
    nonisolated final class Server: @unchecked Sendable {
        private let lock = NSLock()
        private(set) var bodies: [[String: Any]] = []
        var current = "main"
        var locals: [String] = ["feature/a", "main"]
        var remoteRefs: [String] = ["origin/HEAD", "origin/main", "origin/feature/b"]
        /// A checkout of this branch fails like a dirty tree would.
        var blockedCheckout = "feature/a"
        /// The listing commands fail after a good probe, like a hung git would.
        var failListing = false
        /// The workspace checkout is not inside a git repository.
        var nonGit = false
        /// The repo probe fails inconclusively (HTTP 500), like a stopped runtime's executeBash.
        var transientProbeFailure = false

        /// Every procedure called, in order.
        private(set) var procedures: [String] = []

        func reply(_ req: URLRequest) async throws -> (Data, URLResponse) {
            let path = req.url?.path() ?? ""
            lock.withLock { procedures.append(String(path.dropFirst("/api/".count))) }
            guard path.hasSuffix("executeBash") else {
                return (Data("{}".utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
            let body = (try? JSONSerialization.jsonObject(with: req.httpBody ?? Data())) as? [String: Any] ?? [:]
            lock.withLock { bodies.append(body) }
            let script = body["script"] as? String ?? ""
            let command = body["command"] as? String ?? ""
            let args = (body["args"] as? [Any])?.compactMap { $0 as? String } ?? []
            if transientProbeFailure, script.contains("is-inside-work-tree") {
                return (Data("{}".utf8), HTTPURLResponse(url: req.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!)
            }
            func ok(_ out: String) -> Data {
                try! JSONSerialization.data(withJSONObject: ["success": true, "output": out])
            }
            func commandFailed(_ text: String) -> Data {
                try! JSONSerialization.data(withJSONObject: ["success": true, "data": ["success": false, "output": text]])
            }
            let out: Data
            if script == "git rev-parse --is-inside-work-tree" {
                out = nonGit
                    ? commandFailed("fatal: not a git repository (or any of the parent directories): .git")
                    : ok("true\n")
            } else if failListing, script.contains("branch --show-current") || script.contains("branch --sort=-committerdate") || script.contains("git remote") {
                out = commandFailed("timed out")
            } else if script.contains("branch --show-current") {
                out = ok("\(current)\n")
            } else if script.contains("branch --sort=-committerdate") {
                out = ok(locals.map { "\($0)\n" }.joined())
            } else if script.contains("git remote") {
                out = ok(remoteRefs.isEmpty ? "" : "origin\n")
            } else if command == "git", args.first == "for-each-ref" {
                out = ok(remoteRefs.map { "\($0)\n" }.joined())
            } else if command == "git", args.first == "checkout", args.count == 3, args.last == "--" {
                let target = args[1]
                if target == blockedCheckout {
                    out = commandFailed("error: Your local changes to the following files would be overwritten by checkout:\n\tfile.ts\nPlease commit your changes or stash them before you switch branches.")
                } else {
                    lock.withLock { current = target }
                    out = ok("Switched to branch '\(target)'")
                }
            } else {
                out = commandFailed("unexpected command: \(command) \(args) \(script)")
            }
            return (out, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }

        func checkoutBodies() -> [[String: Any]] {
            lock.withLock { bodies.filter { ($0["command"] as? String) == "git" && (($0["args"] as? [Any])?.first as? String) == "checkout" } }
        }
    }

    private func store(_ server: Server) -> WorkspaceInfoStore {
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:9/")!, credential: nil, transport: HTTPTransport { try await server.reply($0) })
        return WorkspaceInfoStore(workspaceId: "w", client: client)
    }

    /// Issue #8512: the web BranchSelector lets an explicit open wake a stopped runtime (its
    /// fetchLocalBranches runs executeBash with no runtime check), so opening the picker on a
    /// stopped devcontainer runs the repo probe without asking for the runtime status first.
    /// Opening Workspace Info itself runs no command, so only the picker can wake it.
    @Test func onlyOpeningThePickerRunsCommandsOnAStoppedDevcontainer() async throws {
        let server = Server()
        let s = store(server)
        await WorkspaceInfoView.refresh(.stats, visible: WorkspaceInfoView.visibleTabs(memoryOn: false), store: s, consolidationOn: false)
        #expect(!server.procedures.contains("workspace/executeBash"))
        await s.openBranchPicker()
        #expect(server.procedures.filter { $0 == "workspace/executeBash" }.count == 4)
        #expect(!server.procedures.contains("workspace/getRuntimeStatuses"))
        #expect(s.branch == "main")
    }

    @Test func loadBranchesFetchesTheCurrentBranchListAndRemotesLikeTheWeb() async throws {
        let server = Server()
        let s = store(server)
        await s.loadBranches()
        #expect(s.branchIsGit == true)
        #expect(s.branch == "main")
        // The web prepends the current branch when the list (sorted by committerdate) lacks it.
        #expect(s.localBranches == ["feature/a", "main"])
        #expect(s.localBranchesTruncated == false)
        #expect(s.remotes == ["origin"])
    }

    @Test func checkoutRunsGitsArgvCheckoutAndRefreshesTheBranch() async throws {
        let server = Server()
        let s = store(server)
        await s.loadBranches()
        await s.loadRemoteBranches("origin")
        #expect(s.remoteBranches["origin"] == ["origin/main", "origin/feature/b"])
        await s.checkoutBranch("origin/feature/b", isRemote: true)
        #expect(s.branch == "feature/b")
        #expect(s.checkoutError == nil)
        // The branch name reaches git as an opaque argv element, never shell text.
        let checkout = try #require(server.checkoutBodies().last)
        #expect(checkout["command"] as? String == "git")
        #expect((checkout["args"] as? [Any]).map { $0.compactMap { $0 as? String } } == ["checkout", "feature/b", "--"])
        #expect((checkout["options"] as? [String: Any])?["timeout_secs"] as? Double == 30)
        // The refreshed current branch agrees with the optimistic write: a second --show-current ran.
        let showCurrent = server.bodies.filter { (($0["script"] as? String)?.contains("branch --show-current")) == true }
        #expect(showCurrent.count >= 2)
    }

    @Test func checkoutTheCurrentBranchRunsNothing() async throws {
        let server = Server()
        let s = store(server)
        await s.loadBranches()
        let before = server.bodies.count
        await s.checkoutBranch("main")
        #expect(server.bodies.count == before)
        #expect(s.checkoutError == nil)
    }

    @Test func aFailedCheckoutSurfacesGitsErrorAndKeepsTheBranch() async throws {
        let server = Server()
        let s = store(server)
        await s.loadBranches()
        await s.checkoutBranch("feature/a")
        #expect(s.checkoutError?.contains("local changes") == true)
        #expect(s.branch == "main")
        #expect(s.isSwitchingBranch == false)
    }

    @Test func aCheckoutTargetStartingWithAHyphenIsRefusedWithoutRunningGit() async throws {
        let server = Server()
        let s = store(server)
        await s.loadBranches()
        let before = server.bodies.count
        await s.checkoutBranch("-f")
        #expect(server.bodies.count == before)
        #expect(s.checkoutError != nil)
        #expect(s.branch == "main")
    }

    @Test func aWorkspaceOutsideGitIsNotOfferedTheSelector() async throws {
        let server = Server()
        server.nonGit = true
        let s = store(server)
        await s.loadBranches()
        #expect(s.branchIsGit == false)
        #expect(s.localBranches.isEmpty)
    }

    @Test func anEmptySearchListsEveryLocalAndRemoteBranch() async throws {
        let server = Server()
        server.locals = ["feature/a", "main", "rate-limit-v2"]
        server.remoteRefs = ["origin/HEAD", "origin/main", "origin/feature/b"]
        let s = store(server)
        await s.loadBranches()
        await s.loadRemoteBranches("origin")

        // The web's contains("") is false with Foundation, so an empty needle filtered
        // everything out: the picker opened on "No matching branches" / "No branches".
        // One rule for header and rows: an empty needle matches every branch.
        let empty: String = ""
        let locals = s.localBranches.filter(matches(s, needle: empty))
        #expect(locals == ["feature/a", "main", "rate-limit-v2"])
        let remote = (s.remoteBranches["origin"] ?? []).filter(matches(s, needle: empty))
        #expect(remote == ["origin/main", "origin/feature/b"])
    }

    /// Mirror of the picker's row filter, called through the same helper the view uses.
    private func matches(_ s: WorkspaceInfoStore, needle: String) -> (String) -> Bool {
        WorkspaceInfoStore.matchesBranchFilter(needle)
    }

    @Test func openingThePickerClearsAPreviousCheckoutError() async throws {
        let server = Server()
        let s = store(server)
        await s.loadBranches()
        await s.checkoutBranch("feature/a")
        #expect(s.checkoutError != nil)
        server.blockedCheckout = "feature/b"
        await s.openBranchPicker()
        #expect(s.checkoutError == nil)
        #expect(s.branch == "main")
    }

    /// The Stats tab's refresh runs no branch probe: opening Workspace Info must not wake a stopped
    /// container runtime (executeBash calls ensureReady), so the Branch row keeps the workspace's
    /// metadata name until the picker is explicitly opened, which is what runs the web's commands.
    @Test func aStatsRefreshRunsNoExecuteBashCallAndKeepsTheMetadataName() async throws {
        let server = Server()
        let s = store(server)
        await s.loadUsage()
        await s.loadPostCompaction()
        #expect(server.bodies.isEmpty)
        #expect(s.branchIsGit == nil)
        #expect(s.branch == nil)
    }

    @Test func openingThePickerRunsTheWebProbeAndCommands() async throws {
        let server = Server()
        let s = store(server)
        await s.openBranchPicker()
        #expect(s.branchIsGit == true)
        #expect(s.branch == "main")
        let probe = server.bodies.filter { (($0["script"] as? String)?.contains("is-inside-work-tree")) == true }
        #expect(probe.count == 1)
    }

    @Test func aMissingSuccessFieldIsNotASuccessfulCommand() async throws {
        final class OddServer: @unchecked Sendable {
            func reply(_ req: URLRequest) async throws -> (Data, URLResponse) {
                let out = try JSONSerialization.data(withJSONObject: ["output": "true\n"])
                return (out, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
        }
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:9/")!, credential: nil, transport: HTTPTransport { try await OddServer().reply($0) })
        let s = WorkspaceInfoStore(workspaceId: "w", client: client)
        await s.loadBranches()
        #expect(s.branchIsGit == nil)
    }

    @Test func failedListingCommandsDoNotMarkTheWorkspaceNonGit() async throws {
        let server = Server()
        let s = store(server)
        server.failListing = true
        await s.loadBranches()
        #expect(s.branchIsGit != false)
    }

    @Test func theLocalListIsCappedLikeTheWeb() async throws {
        let server = Server()
        server.locals = (0..<102).map { "b\($0)" }
        let s = store(server)
        await s.loadBranches()
        #expect(s.localBranches.count == 100)
        #expect(s.localBranchesTruncated == true)
    }

    @Test func remoteBranchListsHideTheRemoteAndItsHeadPseudoRef() async throws {
        let server = Server()
        server.remoteRefs = ["origin", "origin/HEAD", "origin/main", "origin/feature/b"]
        let s = store(server)
        await s.loadBranches()
        await s.loadRemoteBranches("origin")
        #expect(s.remoteBranches["origin"] == ["origin/main", "origin/feature/b"])
        #expect(s.remotesFetched("origin") == true)
        // An already fetched remote is not refetched while the picker stays open.
        await s.loadRemoteBranches("origin")
        #expect(server.bodies.filter { (($0["args"] as? [Any])?.first as? String) == "for-each-ref" }.count == 1)
    }

    /// A transient failure (runtime not ready, IPC loss) is not an empty repository: the probe's
    /// unknown answer keeps the old state like the web (repoState unknown), and the picker shows
    /// the failure instead of "No matching branches", which reads like an empty repository.
    @Test func aFailedRepoProbeShowsAnErrorNotAnEmptyRepository() async throws {
        let server = Server()
        server.transientProbeFailure = true
        let s = store(server)
        await s.openBranchPicker()
        #expect(s.branchIsGit == nil)
        #expect(s.branchError != nil)
    }
}
