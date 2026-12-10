import Foundation
import Testing
@testable import Xum

/// A server whose `projects/clone` stream sends `frames` (SSE `data:` payloads), then stays
/// open until the test ends it or the client goes away.
@MainActor
private final class CloneServer {
    var frames: [String] = []
    var finishes = true
    var bodies: [JSONValue] = []
    var streamEnded = false
    private var streams: [AsyncThrowingStream<Data, Error>.Continuation] = []

    var transport: HTTPTransport {
        HTTPTransport(stream: { req in await self.open(req) }) { req in
            (Data("{}".utf8), HTTPURLResponse(url: req.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!)
        }
    }

    private func open(_ req: URLRequest) -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        bodies.append(req.httpBody.flatMap(JSONValue.parse) ?? .null)
        let (body, c) = AsyncThrowingStream<Data, Error>.makeStream()
        c.onTermination = { _ in Task { @MainActor in self.streamEnded = true } }
        for f in frames { c.yield(Data("event: message\ndata: \(f)\n\n".utf8)) }
        if finishes { c.finish() }
        streams.append(c)
        return (body, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!)
    }
}

@MainActor
struct ProjectManagementTests {
    private func client(_ transport: HTTPTransport) -> APIClient {
        APIClient(baseURL: URL(string: "https://projects.invalid/")!, credential: nil, transport: transport)
    }

    // MARK: - Add

    @Test func addingAPathTheServerAlreadyListsIsRefused() async throws {
        let net = fakeNet { req in
            switch req.url?.path() {
            case "/api/projects/list": (200, #"[["/home/me/app",{}]]"#)
            case "/api/projects/create": (200, #"{"success":true,"data":{"normalizedPath":"/home/me/app","projectConfig":{}}}"#)
            default: nil
            }
        }
        await #expect(throws: ProjectManagement.Failure(message: "This project has already been added.")) {
            try await ProjectManagement.create(client(net), path: "~/app/")
        }
    }

    @Test func addSendsTheTrimmedPathAndShowsTheServersRefusal() async throws {
        let sent = SentBodies()
        let net = fakeNet { req in
            switch req.url?.path() {
            case "/api/projects/list": return (200, "[]")
            case "/api/projects/create":
                sent.add(req.httpBody.flatMap(JSONValue.parse))
                return (200, #"{"success":false,"error":"Path does not exist: /nope"}"#)
            default: return nil
            }
        }
        await #expect(throws: ProjectManagement.Failure(message: "Path does not exist: /nope")) {
            try await ProjectManagement.create(client(net), path: "  /nope \n", initGit: true)
        }
        #expect(sent.all == [["projectPath": "/nope", "initGit": true]])
        await #expect(throws: ProjectManagement.Failure(message: "Please enter a project name or path")) {
            try await ProjectManagement.create(client(net), path: "   ")
        }
        #expect(sent.all.count == 1)
    }

    @Test func anAddedProjectCanStartAChatBeforeTheListIsReadAgain() async throws {
        let list = WorkspaceListStore(client: client(fakeNet { _ in nil }), defaults: UserDefaults(suiteName: "projects-\(UUID().uuidString)")!)
        list.added(ProjectManagement.Added(path: "/srv/new-app", config: ["trusted": true]))
        #expect(list.creatableProjects.map(\.path) == ["/srv/new-app"])
        #expect(list.creatableProjects.first?.name == "new-app")
        #expect(list.isTrusted("/srv/new-app") == true)
        list.added(ProjectManagement.Added(path: "/srv/new-app", config: ["displayName": "New App"]))
        #expect(list.creatableProjects.map(\.name) == ["New App"])
    }

    // MARK: - Clone

    @Test func aCloneReportsItsProgressThenTheProject() async throws {
        let server = CloneServer()
        server.frames = [
            #"{"type":"progress","line":"Cloning into 'repo'...\n"}"#,
            #"{"type":"progress","line":"Receiving objects:  50%\r"}"#,
            #"{"type":"progress","line":"Receiving objects: 100%\r\n"}"#,
            #"{"type":"success","normalizedPath":"/src/repo","projectConfig":{"trusted":false}}"#,
        ]
        var raw = ""
        let outcome = await ProjectManagement.clone(client(server.transport), repoUrl: " owner/repo ", parentDir: "/src") { raw += $0 }
        #expect(outcome == .added(.init(path: "/src/repo", config: ["trusted": false])))
        #expect(server.bodies == [["repoUrl": "owner/repo", "cloneParentDir": "/src"]])
        #expect(ProjectManagement.terminalOutput(raw) == "Cloning into 'repo'...\nReceiving objects: 100%\n")
    }

    @Test func aCloneIntoAnExistingFolderOffersThatFolder() async throws {
        let server = CloneServer()
        server.frames = [#"{"type":"error","code":"destination_exists","error":"Destination already exists: /src/repo","normalizedPath":"/src/repo"}"#]
        let outcome = await ProjectManagement.clone(client(server.transport), repoUrl: "owner/repo", parentDir: "") { _ in }
        #expect(outcome == .failed("Destination already exists: /src/repo", existingPath: "/src/repo"))
        #expect(server.bodies == [["repoUrl": "owner/repo"]])

        server.frames = [#"{"type":"error","code":"ssh_prompt_timeout","error":"timeout"}"#]
        #expect(await ProjectManagement.clone(client(server.transport), repoUrl: "git@h:o/r", parentDir: "") { _ in }
            == .failed("SSH authentication timed out.", existingPath: nil))

        server.frames = []
        #expect(await ProjectManagement.clone(client(server.transport), repoUrl: "git@h:o/r", parentDir: "") { _ in }
            == .failed("Clone did not return a completion event", existingPath: nil))
    }

    @Test func cancellingACloneClosesItsStream() async throws {
        let server = CloneServer()
        server.frames = [#"{"type":"progress","line":"Cloning...\n"}"#]
        server.finishes = false
        var lines = 0
        let c = client(server.transport)
        let task = Task { await ProjectManagement.clone(c, repoUrl: "owner/repo", parentDir: "") { _ in lines += 1 } }
        await demoWait { lines == 1 }
        task.cancel()
        #expect(await task.value == .cancelled)
        await demoWait { server.streamEnded }
        #expect(server.streamEnded)
    }

    @Test func theClonePreviewNamesTheFolderTheRepositoryLandsIn() {
        #expect(ProjectManagement.repoName("https://github.com/coder/xum.git/") == "xum")
        #expect(ProjectManagement.repoName("git@github.com:coder/xum.git?x=1") == "xum")
        #expect(ProjectManagement.repoName("coder/xum#readme") == "xum")
        #expect(ProjectManagement.destination(parentDir: "/home/me/src/", repoName: "xum") == "/home/me/src/xum")
        #expect(ProjectManagement.destination(parentDir: "C:\\src", repoName: "xum") == "C:\\src\\xum")
        #expect(ProjectManagement.destination(parentDir: " ", repoName: "xum").isEmpty)
    }

    // MARK: - Remove

    @Test func aRefusedRemovalSaysWhatBlocksIt() async throws {
        let net = fakeNet { req in
            req.url?.path() == "/api/projects/remove"
                ? (200, #"{"success":false,"error":{"type":"workspace_blockers","activeCount":2,"archivedCount":1}}"#) : nil
        }
        await #expect(throws: ProjectManagement.Failure(message: "Has 2 active and 1 archived workspace(s)")) {
            try await ProjectManagement.remove(client(net), path: "/p", force: false)
        }
        #expect(ProjectManagement.removeError(["type": "project_not_found"]) == "Project not found")
        #expect(ProjectManagement.deleteWarning(.init(active: 2, archived: 1))
            == "This will permanently delete 3 workspaces (2 active, 1 archived). All chat transcripts and worktrees will be lost.")
        #expect(ProjectManagement.deleteWarning(.init(active: 0, archived: 1))
            == "This will permanently delete 1 workspace. All chat transcripts and worktrees will be lost.")
    }

    @Test func aForcedRemovalDropsTheProjectBeforeItsWorkspaceEventsArrive() async throws {
        let removed = SentBodies()
        let net = fakeNet { req in
            let gone = !removed.all.isEmpty
            switch req.url?.path() {
            case "/api/projects/list": return (200, gone ? "[]" : #"[["/srv/app",{}]]"#)
            case "/api/workspace/list": return (200, gone ? "[]" : #"[{"id":"w1","name":"w1","projectPath":"/srv/app","projectName":"app"}]"#)
            case "/api/workspace/activity/list": return (200, "{}")
            case "/api/projects/remove":
                removed.add(req.httpBody.flatMap(JSONValue.parse))
                return (200, #"{"success":true}"#)
            default: return (200, "null")
            }
        }
        let list = WorkspaceListStore(client: client(net), defaults: UserDefaults(suiteName: "projects-\(UUID().uuidString)")!)
        await list.refresh()
        var gone: [String] = []
        list.onRemoved = { gone.append($0) }
        #expect(list.userProjects.map(\.path) == ["/srv/app"])
        try await list.removeProject("/srv/app", force: true)
        #expect(list.userProjects.isEmpty)
        #expect(list.workspaces.isEmpty)
        // Its chats' selection and watchers are cleaned up as for any removed workspace.
        #expect(gone == ["w1"])
    }

    /// The server's git init commits, which runs an existing repository's hooks: an untrusted
    /// project is trusted (after the user confirmed) before the git init request, never after.
    @Test func gitInitRunsOnlyInATrustedProject() async throws {
        let sent = SentBodies()
        let net = fakeNet { req in
            let route = req.url?.path() ?? ""
            sent.add(.string(route))
            switch route {
            case "/api/projects/list": return (200, #"[["/srv/app",{"trusted":false}]]"#)
            case "/api/workspace/list": return (200, "[]")
            case "/api/workspace/activity/list": return (200, "{}")
            default: return (200, #"{"success":true,"data":null}"#)
            }
        }
        let list = WorkspaceListStore(client: client(net), defaults: UserDefaults(suiteName: "projects-\(UUID().uuidString)")!)
        await list.refresh()
        #expect(try await list.gitInit("/srv/app", trusting: false) == false)
        #expect(!sent.all.contains(.string("/api/projects/gitInit")))
        #expect(try await list.gitInit("/srv/app", trusting: true))
        let routes = sent.all.compactMap(\.string).filter { $0 == "/api/projects/setTrust" || $0 == "/api/projects/gitInit" }
        #expect(routes == ["/api/projects/setTrust", "/api/projects/gitInit"])
    }

    /// A project removed and added again at the same path is untrusted on the server: the trust
    /// the phone granted the old one must not let git init run in the new one unconfirmed.
    @Test func aReAddedProjectAsksForTrustAgain() async throws {
        let net = fakeNet { req in
            switch req.url?.path() {
            case "/api/projects/list": return (200, #"[["/srv/app",{"trusted":false}]]"#)
            case "/api/workspace/list": return (200, "[]")
            case "/api/workspace/activity/list": return (200, "{}")
            default: return (200, #"{"success":true,"data":null}"#)
            }
        }
        let list = WorkspaceListStore(client: client(net), defaults: UserDefaults(suiteName: "projects-\(UUID().uuidString)")!)
        await list.refresh()
        try await list.trust("/srv/app")
        #expect(list.isTrusted("/srv/app") == true)
        try await list.removeProject("/srv/app", force: false)
        #expect(list.isTrusted("/srv/app") == false)
        #expect(try await list.gitInit("/srv/app", trusting: false) == false)
    }

    @Test func anAddedSubProjectIsListedButDoesNotOpenNewChat() {
        let list = WorkspaceListStore(client: client(fakeNet { _ in nil }), defaults: UserDefaults(suiteName: "projects-\(UUID().uuidString)")!)
        let sub = ProjectManagement.Added(path: "/srv/app/web", config: ["parentProjectPath": "/srv/app"])
        list.added(sub)
        #expect(!sub.startsChats)
        #expect(list.userProjects.map(\.path) == ["/srv/app/web"])
        #expect(list.creatableProjects.isEmpty)
        #expect(ProjectManagement.Added(path: "/srv/app", config: [:]).startsChats)
    }

    @Test func theCloneLogStaysBoundedAndKeepsTheNewestWholeLines() {
        var log = ProjectManagement.CloneLog()
        log.append(String(repeating: "x", count: 100_000))
        #expect(log.raw.utf8.count == ProjectManagement.CloneLog.maxEvent)
        for i in 0..<20_000 { log.append("line \(i)\n") }
        #expect(log.raw.utf8.count <= ProjectManagement.CloneLog.maxRaw)
        #expect(log.raw.hasSuffix("line 19999\n"))
        #expect(log.raw.hasPrefix("line "))
        // A multi-byte scalar is never split by the cut.
        log.append(String(repeating: "é", count: 10_000))
        #expect(log.raw.utf8.count <= ProjectManagement.CloneLog.maxRaw)
        #expect(log.raw.hasSuffix("é"))
        var progress = ProjectManagement.CloneLog()
        progress.append("Receiving 10%\r")
        progress.append("Receiving 90%\r")
        #expect(progress.text == "Receiving 90%")
    }

    @Test func aSlowConsumerDropsOldProgressButKeepsTheResult() async throws {
        let server = CloneServer()
        server.frames = (0..<2000).map { #"{"type":"progress","line":"Receiving \#($0)\n"}"# }
            + [#"{"type":"success","normalizedPath":"/src/big","projectConfig":{}}"#]
        var seen = 0
        let outcome = await ProjectManagement.clone(client(server.transport), repoUrl: "x/big", parentDir: "") { _ in
            seen += 1
            Thread.sleep(forTimeInterval: 0.0005)
        }
        #expect(outcome == .added(.init(path: "/src/big", config: [:])))
        #expect(seen < 2000)
    }

    /// A listing from the previous server, even one that arrives after the switch, is never
    /// selectable on the new one.
    @Test func theFolderPickerDropsThePreviousServersFolders() async throws {
        let (release, releaseNow) = AsyncStream<Void>.makeStream()
        let (asked, askedNow) = AsyncStream<Void>.makeStream()
        let slowA = HTTPTransport { req in
            askedNow.yield()
            for await _ in release { break }
            return (Data(#"{"success":true,"data":{"path":"/a","children":[]}}"#.utf8),
                    HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let fastB = fakeNet { _ in (200, #"{"success":true,"data":{"path":"/b","children":[]}}"#) }
        let browser = FolderBrowser()
        await browser.load("/x", client: client(fakeNet { _ in (200, #"{"success":true,"data":{"path":"/a0","children":[]}}"#) }), server: "A")
        #expect(browser.selectable == "/a0")

        let late = Task { await browser.load("/a", client: client(slowA), server: "A") }
        for await _ in asked { break }
        browser.use(server: "B")
        #expect(browser.selectable == nil)
        await browser.load("/b", client: client(fastB), server: "B")
        releaseNow.yield()
        await late.value
        #expect(browser.selectable == "/b")
    }

    /// A server switch forgets the previous server's clone: its log, its failure and the path it
    /// offered to add instead, and nothing the ended clone sends afterwards shows again.
    @Test func aServerSwitchForgetsTheCloneAndDropsItsLateEvents() {
        let clone = CloneProgress()
        let a = clone.start()
        clone.progress("Cloning into '/srv/a/app'...\n", run: a)
        #expect(clone.output == "Cloning into '/srv/a/app'...\n")
        clone.reset()
        #expect(clone.output == nil)
        clone.progress("Receiving objects\n", run: a)
        clone.end(.failed("Destination already exists", existingPath: "/srv/a/app"), run: a)
        #expect(clone.output == nil)
        #expect(clone.ending == nil)
        #expect(clone.existingPath == nil)

        let b = clone.start()
        clone.end(.failed("Destination already exists", existingPath: "/srv/b/app"), run: b)
        #expect(clone.existingPath == "/srv/b/app")
        clone.reset()
        #expect(clone.ending == nil)
        #expect(clone.existingPath == nil)
    }

    /// Stopping a clone is not a failure, as the web says "Clone cancelled".
    @Test func aStoppedCloneEndsStoppedNotFailed() {
        let clone = CloneProgress()
        let run = clone.start()
        clone.end(.cancelled, run: run)
        #expect(clone.ending == .stopped)
        #expect(clone.existingPath == nil)
    }

    /// A drive or share root has no parent to go up to, as `/` has none.
    @Test func aWindowsRootHasNoParentRow() {
        for root in ["/", "C:\\", "c:/", "D:", "\\\\host\\share", "\\\\host\\share\\"] {
            #expect(ProjectManagement.Folder(path: root, children: []).isRoot, "\(root)")
        }
        for folder in ["/srv", "C:\\Users", "C:\\Users\\", "\\\\host\\share\\dir"] {
            #expect(!ProjectManagement.Folder(path: folder, children: []).isRoot, "\(folder)")
        }
    }

    // MARK: - SSH prompts

    private static let hostKey: JSONValue = ["type": "request", "kind": "host-key", "requestId": "a", "host": "git.example",
                                             "keyType": "ED25519", "fingerprint": "SHA256:x", "prompt": ""]
    private static let credential: JSONValue = ["type": "request", "kind": "credential", "requestId": "b", "prompt": "Passphrase:", "secret": true]

    @Test func sshPromptEventsQueueOncePerRequestAndLeaveWhenRemoved() {
        var queue = SSHPrompts.Queue()
        for json in [Self.hostKey, Self.hostKey, Self.credential] { queue.apply(SSHPrompts.Event(json)!) }
        #expect(queue.pending.map(\.id) == ["a", "b"])
        #expect(queue.pending.map(\.declined) == ["no", ""])
        queue.apply(SSHPrompts.Event(["type": "removed", "requestId": "a"])!)
        #expect(queue.pending.map(\.id) == ["b"])
        #expect(SSHPrompts.Event(["type": "request", "kind": "other", "requestId": "c"]) == nil)
    }

    @Test(arguments: [
        ("git@github.com:coder/xum.git", "github.com"),
        ("  deploy@git.example.com:team/app ", "git.example.com"),
        ("ssh://git@git.example.com/team/app.git", "git.example.com"),
        ("ssh://git@git.example.com:2222/team/app.git", "git.example.com:2222"),
        ("git+ssh://git.example.com:22/app", "git.example.com"),
        ("https://github.com/coder/xum.git", nil),
        ("coder/xum", nil),
        ("C:\\repos\\app", nil),
        ("file:///srv/app.git", nil),
    ] as [(String, String?)])
    func theSSHDestinationComesFromTheCloneURL(url: String, host: String?) {
        #expect(SSHPrompts.destination(cloneURL: url) == host)
    }

    /// The prompt text is a remote's to write and its origin is unknown: the phone's own lines
    /// lead, and they never say the request comes from the clone.
    @Test func aCredentialPromptLeadsWithThePhonesOwnLines() {
        let spoof = "Enter passphrase for key '/Users/me/.ssh/id_ed25519':"
        let prompt = SSHPrompts.Prompt(id: "x", kind: .credential(prompt: spoof, secret: true))
        let message = prompt.message(destination: "trusted.example")
        #expect(message.hasPrefix("This clone connects to trusted.example. "))
        #expect(message.hasSuffix("\n\nSSH asks:\n" + spoof))
        #expect(!prompt.message(destination: nil).hasPrefix(spoof))
    }

    @Test func aFailedAnswerReturnsWithItsReasonUnlessTheServerFinishedTheRequest() {
        var queue = SSHPrompts.Queue()
        queue.apply(SSHPrompts.Event(Self.hostKey)!)
        let a = queue.front!
        queue.answering(a.id)
        queue.failed(a, "busy")
        #expect(queue.front?.id == "a")
        #expect(queue.error == "busy")

        // The server took the answer but its reply was lost: it removed the request and asked
        // the next question before the failure arrived.
        queue.answering(a.id)
        queue.apply(SSHPrompts.Event(["type": "removed", "requestId": "a"])!)
        queue.apply(SSHPrompts.Event(Self.credential)!)
        queue.failed(a, "timed out")
        #expect(queue.pending.map(\.id) == ["b"])
        #expect(queue.error == nil)
    }

    /// The server fails git's SSH question at once without a responder, so the clone starts only
    /// once the prompt subscription is open, and the subscription ends with the clone.
    @Test func theCloneRunsWithThePromptSubscriptionOpen() async throws {
        let server = CloneServer()
        server.frames = [#"{"type":"request","kind":"credential","requestId":"r","prompt":"Passphrase:","secret":true}"#]
        server.finishes = false
        var events: [SSHPrompts.Event] = []
        let opensBeforeBody = await SSHPrompts.answering(client(server.transport), onEvent: { events.append($0) }) {
            for _ in 0..<100 where events.isEmpty { await Task.yield() }
            return server.bodies.count
        }
        #expect(opensBeforeBody == 1)
        #expect(events == [.request(.init(id: "r", kind: .credential(prompt: "Passphrase:", secret: true)))])
        for _ in 0..<100 where !server.streamEnded { try await Task.sleep(for: .milliseconds(10)) }
        #expect(server.streamEnded)
    }

    @Test func aServerWithoutPromptsStillClones() async {
        let ran = await SSHPrompts.answering(client(fakeNet { _ in nil }), onEvent: { _ in }) { true }
        #expect(ran)
    }

    // MARK: - Demo

    private func demoClient() -> APIClient {
        APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: DemoServer(pace: .instant).transport)
    }

    @Test func theDemoAddsAFolderGitInitsItAndRemovesIt() async throws {
        let c = demoClient()
        let folder = try await ProjectManagement.listDirectory(c, path: "~/src")
        #expect(folder.path == "/home/demo/src")
        #expect(folder.children.contains(.init(name: "sketches", path: "/home/demo/src/sketches")))
        #expect(try await ProjectManagement.listDirectory(c, path: folder.parentRequest).path == "/home/demo")
        let added = try await ProjectManagement.create(c, path: "/home/demo/src/sketches")
        #expect(added.path == "/home/demo/src/sketches")
        let listed = try await c.call("projects/list").array?.compactMap { $0[0]?.string } ?? []
        #expect(listed.contains(added.path))
        #expect(try await c.call("projects/listBranches", ["projectPath": .string(added.path)])["branches"]?.array?.isEmpty == true)
        try await ProjectManagement.gitInit(c, path: added.path)
        #expect(try await c.call("projects/listBranches", ["projectPath": .string(added.path)])["branches"]?.array?.isEmpty == false)
        await #expect(throws: ProjectManagement.Failure(message: "Project already exists")) {
            try await ProjectManagement.create(c, path: "/home/demo/src/sketches")
        }

        #expect(try await ProjectManagement.blockers(c, path: added.path) == .init())
        try await ProjectManagement.remove(c, path: added.path, force: false)
        #expect(try await c.call("projects/list").array?.contains { $0[0]?.string == added.path } == false)
    }

    @Test func theDemoClonesARepositoryAndGuardsAProjectWithWorkspaces() async throws {
        let c = demoClient()
        var raw = ""
        let outcome = await ProjectManagement.clone(c, repoUrl: "https://github.com/demo/reef.git", parentDir: "/home/demo/src") { raw += $0 }
        #expect(outcome == .added(.init(path: "/home/demo/src/reef", config: [:])))
        #expect(!raw.isEmpty)
        let again = await ProjectManagement.clone(c, repoUrl: "demo/reef", parentDir: "/home/demo/src") { _ in }
        #expect(again == .failed("Destination already exists: /home/demo/src/reef", existingPath: "/home/demo/src/reef"))

        let busy = "/home/demo/src/harbor-api"
        let blockers = try await ProjectManagement.blockers(c, path: busy)
        #expect(blockers.total > 0)
        await #expect(throws: ProjectManagement.Failure.self) { try await ProjectManagement.remove(c, path: busy, force: false) }
        try await ProjectManagement.remove(c, path: busy, force: true)
        #expect(try await c.call("projects/list").array?.contains { $0[0]?.string == busy } == false)
        #expect(try await c.call("workspace/list", [:]).array?.contains { $0["projectPath"]?.string == busy } == false)
    }
}

nonisolated private final class SentBodies: @unchecked Sendable {
    private let lock = NSLock()
    private var bodies: [JSONValue] = []
    func add(_ b: JSONValue?) { lock.withLock { bodies.append(b ?? .null) } }
    var all: [JSONValue] { lock.withLock { bodies } }
}
