import Foundation
import Testing
@testable import Xum

// MARK: Fixtures

nonisolated private let deployment = URL(string: "https://coder.example.com/")!
nonisolated private let appURL = URL(string: "https://coder.example.com/@alice/dev.main/apps/xum/")!
nonisolated private let link = CoderLink(deployment: deployment, workspaceID: "w1", workspaceName: "dev", ownerName: "alice",
                                         agentName: "main", appSlug: "xum", subdomain: false, appURL: appURL)
nonisolated private let authRedirect = "https://coder.example.com/api/v2/applications/auth-redirect?redirect_uri=x"

nonisolated private func answer(_ req: URLRequest, _ code: Int, _ body: String = "{}",
                                _ headers: [String: String] = ["Content-Type": "application/json"]) -> (Data, URLResponse) {
    (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: headers)!)
}

/// Requests a stub saw, and counts by key, shared with `@Sendable` stubs.
nonisolated private final class Log: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [URLRequest] = []
    private var counts: [String: Int] = [:]

    func add(_ r: URLRequest) { lock.withLock { seen.append(r) } }
    var requests: [URLRequest] { lock.withLock { seen } }
    @discardableResult func bump(_ key: String) -> Int { lock.withLock { counts[key, default: 0] += 1; return counts[key]! } }
    func count(_ key: String) -> Int { lock.withLock { counts[key] ?? 0 } }
}

nonisolated private func workspaceJSON(status: String, transition: String = "start", agent: String = "connected",
                                       appURL: String = "http://localhost:4000?token=xum-tok", health: String = "healthy") -> String {
    #"{"id":"w1","name":"dev","owner_name":"alice","latest_build":{"status":"\#(status)","transition":"\#(transition)","resources":[{"agents":[{"name":"main","status":"\#(agent)","apps":[{"slug":"xum","display_name":"Xum","icon":"/icon/xum.svg","subdomain":false,"subdomain_name":"","external":false,"url":"\#(appURL)","health":"\#(health)"}]}]}]}}"#
}

/// Coder at `deployment`: its app proxy in front of a Xum server at `appURL` (`app`), and its
/// REST API (`api`, by path). The proxy redirects to the app sign-in without `coderToken`.
nonisolated private func coderNet(log: Log = Log(), coderToken: @escaping @Sendable () -> String = { "coder-tok" },
                                  app: @escaping @Sendable (URLRequest) -> (Int, String, [String: String])? = { req in
                                      xumServer(appURL.absoluteString, token: "xum-tok")(req).map { ($0.0, $0.1, ["Content-Type": "application/json"]) }
                                  },
                                  api: @escaping @Sendable (String, URLRequest) -> (Int, String)? = { _, _ in nil }) -> HTTPTransport {
    HTTPTransport { req in
        log.add(req)
        let url = req.url!
        if link.covers(url) {
            guard req.value(forHTTPHeaderField: CoderGate.header) == coderToken() else {
                return answer(req, 303, "", ["Location": authRedirect])
            }
            guard let (code, body, headers) = app(req) else { throw URLError(.cannotConnectToHost) }
            return answer(req, code, body, headers)
        }
        if url.host() == deployment.host(), let (code, body) = api(String(url.absoluteString.dropFirst(deployment.absoluteString.count)), req) {
            return answer(req, code, body)
        }
        throw URLError(.cannotConnectToHost)
    }
}

@MainActor
private func coderStore(_ net: HTTPTransport, secrets: MemorySecrets = MemorySecrets(), signedIn: Bool = true,
                        xumToken: String? = "xum-tok") throws -> (ServerStore, ServerRecord) {
    let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
    let defaults = UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!
    let servers = ServerStore(fileURL: file, secrets: secrets, defaults: defaults, transport: net, routeClients: true)
    if signedIn {
        let account = CoderAccount(deployment: deployment, userID: "u1", username: "alice", method: .oauth, clientID: "c1",
                                   tokenEndpoint: deployment.appending(path: "oauth2/tokens"), revocationEndpoint: nil)
        try servers.coderAccounts.save(account, tokens: CoderOAuth.Tokens(access: "coder-tok", refresh: "r1", expiresAt: nil))
    }
    let rec = try servers.save(address: ServerAddress(url: appURL), name: "dev", version: nil,
                               credential: xumToken.map(ServerCredential.token), coder: link)
    return (servers, rec)
}

// MARK: App URL

struct CoderAppURLTests {
    private func app(slug: String = "xum", subdomain: Bool, name: String = "") -> CoderWorkspace.App {
        CoderWorkspace.App(slug: slug, displayName: "", subdomain: subdomain, subdomainName: name, external: false,
                           command: nil, url: "", health: "healthy")
    }

    private let workspace = CoderWorkspace(id: "w1", name: "dev", ownerName: "alice", status: "running", agents: [])

    @Test(arguments: [
        ("*.apps.example.com", "https://xum--main--dev--alice.apps.example.com/"),
        ("*.apps.example.com:8443", "https://xum--main--dev--alice.apps.example.com:8443/"),
        ("*--apps.example.com", "https://xum--main--dev--alice--apps.example.com/"),
    ])
    func subdomainAppReplacesTheWildcard(host: String, expected: String) throws {
        let built = try #require(CoderAppURL.build(deployment: deployment, host: host, workspace: workspace, agent: "main",
                                                   app: app(subdomain: true, name: "xum--main--dev--alice")))
        #expect(built.url.absoluteString == expected)
        #expect(built.subdomain)
    }

    @Test func pathAppEncodesTheSlugAndKeepsTheTrailingSlash() throws {
        let built = try #require(CoderAppURL.build(deployment: URL(string: "https://coder.example.com/base/")!, host: "",
                                                   workspace: workspace, agent: "main", app: app(slug: "my app", subdomain: false)))
        #expect(built.url.absoluteString == "https://coder.example.com/base/@alice/dev.main/apps/my%20app/")
        #expect(!built.subdomain)
    }

    /// The dashboard's getAppHref falls back to the path form when there is no wildcard host.
    @Test func subdomainAppWithoutAHostUsesThePathForm() throws {
        let built = try #require(CoderAppURL.build(deployment: deployment, host: "", workspace: workspace, agent: "main",
                                                   app: app(subdomain: true, name: "xum--main--dev--alice")))
        #expect(built.url == appURL)
        #expect(!built.subdomain)
    }

    @Test(arguments: [
        ("http://localhost:4000?token=abc", "abc"),
        ("http://localhost:4000/?a=1&token=t%2Bk", "t+k"),
        ("http://localhost:4000", nil),
        ("http://localhost:4000?token=", nil),
    ] as [(String, String?)])
    func xumTokenComesFromTheAppURL(url: String, token: String?) {
        #expect(CoderAppURL.xumToken(fromAppURL: url) == token)
    }
}

// MARK: Gate

struct CoderGateTests {
    private func gate(refresh: CoderRefresh = .failed) -> CoderGate {
        CoderGate(link: link, token: { "coder-tok" }, refresh: { _ in refresh })
    }

    /// The security invariant: the Coder token goes to the app's address and nowhere else, not
    /// even to the deployment's own API or another app on it.
    @Test(arguments: [
        ("https://coder.example.com/@alice/dev.main/apps/xum/version", true),
        ("https://coder.example.com/@alice/dev.main/apps/xum/", true),
        ("https://coder.example.com/@alice/dev.main/apps/xum", true),
        ("https://coder.example.com:443/@alice/dev.main/apps/xum/api/projects/list", true),
        ("https://coder.example.com/@alice/dev.main/apps/xum2/version", false),
        ("https://coder.example.com/@alice/dev.main/apps/", false),
        ("https://coder.example.com/api/v2/users/me", false),
        ("http://coder.example.com/@alice/dev.main/apps/xum/version", false),
        ("https://coder.example.com:8443/@alice/dev.main/apps/xum/version", false),
        ("https://coder.example.com.evil.net/@alice/dev.main/apps/xum/version", false),
        ("https://dev.tailnet.example/version", false),
    ])
    func coderTokenGoesOnlyUnderTheAppAddress(url: String, carries: Bool) async throws {
        let log = Log()
        let transport = gate().wrap(HTTPTransport { req in log.add(req); return answer(req, 200) })
        var r = URLRequest(url: URL(string: url)!)
        r.setValue("Bearer xum-tok", forHTTPHeaderField: "Authorization")
        _ = try await transport.send(r)
        let sent = try #require(log.requests.first)
        #expect((sent.value(forHTTPHeaderField: CoderGate.header) == "coder-tok") == carries)
        #expect(sent.value(forHTTPHeaderField: "Authorization") == "Bearer xum-tok")
        #expect(sent.url?.absoluteString.contains("coder-tok") == false)
    }

    /// Calls that read a `{success: false}` body (project and workspace removal) go through the
    /// gate too, or a Coder-hosted server sends them to its sign-in page.
    @Test func resultCallsCarryTheCoderToken() async throws {
        let log = Log()
        var client = APIClient(baseURL: appURL, credential: nil,
                               transport: HTTPTransport { req in log.add(req); return answer(req, 200, #"{"success":true}"#) })
        client.coder = gate()
        _ = try await client.callRaw("projects/remove", ["projectPath": "/srv/app"])
        #expect(log.requests.first?.value(forHTTPHeaderField: CoderGate.header) == "coder-tok")
    }

    @Test(arguments: [
        (303, ["Location": authRedirect], "", CoderGate.Answer.signInNeeded),
        (307, ["Location": "/login?redirect=%2F%40alice%2Fdev.main%2Fapps%2Fxum%2F"], "", .signInNeeded),
        (401, ["Content-Type": "application/json"], #"{"message":"API key expired","detail":"..."}"#, .signInNeeded),
        (403, ["WWW-Authenticate": #"Bearer realm="coder""#], "", .signInNeeded),
        (401, ["Content-Type": "application/json"], #"{"error":"Unauthorized"}"#, .passed),
        (401, ["Content-Type": "application/json"], #"{"code":"UNAUTHORIZED","message":"no"}"#, .passed),
        (400, ["Content-Type": "text/html; charset=utf-8"], "<html>offline</html>", .unavailable(400)),
        (502, ["Content-Type": "text/html"], "<html>bad gateway</html>", .unavailable(502)),
        (302, ["Location": "https://coder.example.com/@alice/dev.main/apps/xum/elsewhere"], "", .passed),
        (500, ["Content-Type": "application/json"], #"{"error":"boom"}"#, .passed),
        (200, ["Content-Type": "text/html"], "<html>", .passed),
    ] as [(Int, [String: String], String, CoderGate.Answer)])
    func classifiesCodersAnswersApartFromXums(code: Int, headers: [String: String], body: String, expected: CoderGate.Answer) {
        let response = HTTPURLResponse(url: appURL, statusCode: code, httpVersion: nil, headerFields: headers)!
        #expect(CoderGate.classify(response, body: Data(body.utf8)) == expected)
    }

    @Test(arguments: [(CoderRefresh.signInNeeded, CoderGateError.signInNeeded), (.failed, .refreshFailed)])
    func aRejectionThatARenewalCannotFixThrows(refresh: CoderRefresh, expected: CoderGateError) async {
        let transport = gate(refresh: refresh).wrap(HTTPTransport { req in answer(req, 303, "", ["Location": authRedirect]) })
        await #expect(throws: expected) { _ = try await transport.send(URLRequest(url: appURL.appending(path: "version"))) }
    }

    @Test func aRenewedTokenRetriesTheRequestOnce() async throws {
        let log = Log()
        let transport = gate(refresh: .token("coder-tok-2")).wrap(HTTPTransport { req in
            log.add(req)
            return req.value(forHTTPHeaderField: CoderGate.header) == "coder-tok-2" ? answer(req, 200) : answer(req, 303, "", ["Location": authRedirect])
        })
        let (_, response) = try await transport.send(URLRequest(url: appURL.appending(path: "version")))
        #expect((response as? HTTPURLResponse)?.statusCode == 200)
        #expect(log.requests.map { $0.value(forHTTPHeaderField: CoderGate.header) } == ["coder-tok", "coder-tok-2"])
    }

    nonisolated private static func streamAnswer(_ req: URLRequest, _ code: Int, _ body: String,
                                     _ headers: [String: String] = ["Content-Type": "application/json"]) -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        let (data, response) = answer(req, code, body, headers)
        return (AsyncThrowingStream { $0.yield(data); $0.finish() }, response)
    }

    nonisolated private static func read(_ chunks: AsyncThrowingStream<Data, Error>) async throws -> String {
        var body = Data()
        for try await chunk in chunks { body.append(chunk) }
        return String(decoding: body, as: UTF8.self)
    }

    /// Coder's JSON rejection has no realm header, so only its body tells it from Xum's.
    @Test func aStreamCoderRejectsIsRenewedAndOpenedAgain() async throws {
        let log = Log()
        let base = HTTPTransport(stream: { req in
            log.add(req)
            return req.value(forHTTPHeaderField: CoderGate.header) == "coder-tok-2"
                ? Self.streamAnswer(req, 200, "data: hi\n\n", ["Content-Type": "text/event-stream"])
                : Self.streamAnswer(req, 401, #"{"message":"API key expired"}"#)
        }, send: { req in answer(req, 500) })
        let open = try #require(gate(refresh: .token("coder-tok-2")).wrap(base).stream)
        let (chunks, response) = try await open(URLRequest(url: appURL.appending(path: "api/events")))
        #expect((response as? HTTPURLResponse)?.statusCode == 200)
        let text = try await Self.read(chunks)
        #expect(text == "data: hi\n\n")
        #expect(log.requests.map { $0.value(forHTTPHeaderField: CoderGate.header) } == ["coder-tok", "coder-tok-2"])
    }

    @Test func aStreamXumRejectsKeepsItsBody() async throws {
        let base = HTTPTransport(stream: { req in Self.streamAnswer(req, 401, #"{"error":"Unauthorized"}"#) },
                                 send: { req in answer(req, 500) })
        let open = try #require(gate(refresh: .token("coder-tok-2")).wrap(base).stream)
        let (chunks, response) = try await open(URLRequest(url: appURL.appending(path: "api/events")))
        #expect((response as? HTTPURLResponse)?.statusCode == 401)
        let text = try await Self.read(chunks)
        #expect(text == #"{"error":"Unauthorized"}"#)
    }
}

// MARK: Coder API

struct CoderClientTests {
    @Test func everyPageOfWorkspacesIsRead() async throws {
        let log = Log()
        let client = CoderClient(deployment: deployment, transport: HTTPTransport { req in
            log.add(req)
            let items = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let offset = Int(items.first { $0.name == "offset" }?.value ?? "") ?? 0
            let rows = (offset..<min(offset + 2, 3)).map {
                workspaceJSON(status: "running").replacingOccurrences(of: #""id":"w1""#, with: #""id":"w\#($0)""#)
            }
            return answer(req, 200, #"{"workspaces":[\#(rows.joined(separator: ","))],"count":3}"#)
        }, token: "t")
        let list = try await client.workspaces(pageSize: 2)
        #expect(list.map(\.id) == ["w0", "w1", "w2"])
        #expect(log.requests.count == 2)
    }
}

// MARK: Probes through the gate

@MainActor
struct CoderProbeTests {
    @Test func bothCredentialsReachTheServerAndItConnects() async throws {
        let log = Log()
        let (servers, rec) = try coderStore(coderNet(log: log))
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id]?.isConnected == true)
        let list = try #require(log.requests.first { $0.url?.path().hasSuffix("api/projects/list") == true })
        #expect(list.value(forHTTPHeaderField: CoderGate.header) == "coder-tok")
        #expect(list.value(forHTTPHeaderField: "Authorization") == "Bearer xum-tok")
    }

    @Test func theServersOtherAddressesNeverGetTheCoderToken() async throws {
        let log = Log()
        let (servers, rec) = try coderStore(coderNet(log: log))
        let other = URL(string: "https://dev.tailnet.example/")!
        _ = servers.addAddress(ServerAddress(url: other), to: rec.id)
        let saved = try #require(servers.server(rec.id))
        _ = try? await servers.transport(for: saved).send(URLRequest(url: other.appending(path: "version")))
        _ = try? await servers.client(for: saved).call("projects/list", nil)
        let elsewhere = log.requests.filter { !link.covers($0.url!) }
        #expect(!elsewhere.isEmpty)
        #expect(elsewhere.allSatisfy { $0.value(forHTTPHeaderField: CoderGate.header) == nil })
    }

    @Test func noCoderSignInShowsCoderSignInNeeded() async throws {
        let (servers, rec) = try coderStore(coderNet(), signedIn: false)
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id] == .coderSignInNeeded)
    }

    @Test func aXumRejectionBehindAWorkingGateIsTheServersSignIn() async throws {
        let (servers, rec) = try coderStore(coderNet(), xumToken: "stale")
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id]?.signInReason != nil)
    }

    @Test func aRotatedAppURLTokenIsReadBeforeAskingForSignIn() async throws {
        let net = coderNet(api: { path, _ in path == "api/v2/workspaces/w1" ? (200, workspaceJSON(status: "running")) : nil })
        let (servers, rec) = try coderStore(net, xumToken: "stale")
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id]?.isConnected == true)
        #expect(servers.credential(for: rec.id)?.secret == "xum-tok")
    }

    @Test(arguments: [("stopped", "stop", ServerStatus.workspaceStopped), ("failed", "start", .workspaceStopped),
                      ("starting", "start", .workspaceStarting)])
    func aWorkspaceThatIsNotRunningSaysSo(status: String, transition: String, expected: ServerStatus) async throws {
        let net = coderNet(app: { _ in (400, "<html>Workspace offline</html>", ["Content-Type": "text/html"]) },
                           api: { path, _ in path == "api/v2/workspaces/w1" ? (200, workspaceJSON(status: status, transition: transition)) : nil })
        let (servers, rec) = try coderStore(net)
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id] == expected)
    }

    @Test(arguments: ["starting", "running"])
    func startingAWorkspaceWaitsForItsAppThenConnects(firstStatus: String) async throws {
        let log = Log()
        let net = coderNet(log: log, app: { req in
            log.count("start") == 0 || log.count("poll") < 2 ? (400, "<html>offline</html>", ["Content-Type": "text/html"])
                : xumServer(appURL.absoluteString, token: "xum-tok")(req).map { ($0.0, $0.1, ["Content-Type": "application/json"]) }
        }, api: { path, req in
            switch path {
            case "api/v2/workspaces/w1/builds":
                guard req.httpMethod == "POST", JSONValue.parse(req.httpBody ?? Data())?["transition"]?.string == "start" else { return (400, "{}") }
                log.bump("start")
                return (201, "{}")
            case "api/v2/workspaces/w1":
                guard log.count("start") > 0 else { return (200, workspaceJSON(status: "stopped", transition: "stop")) }
                return log.bump("poll") < 2 ? (200, workspaceJSON(status: firstStatus, health: "initializing"))
                    : (200, workspaceJSON(status: "running"))
            default: return nil
            }
        })
        let (servers, rec) = try coderStore(net)
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id] == .workspaceStopped)
        try await servers.startWorkspace(rec.id, poll: .milliseconds(1), timeout: .seconds(5))
        #expect(log.count("start") == 1)
        #expect(servers.status[rec.id]?.isConnected == true)
    }
}

// MARK: Routing

@MainActor
struct CoderRoutingTests {
    @Test func signingInAgainFromTheListClosesTheSheet() throws {
        let (servers, rec) = try coderStore(coderNet())
        let model = AppModel(servers: servers)
        model.openCoderSignIn(rec.id)
        #expect(model.sheet == .servers)
        model.coderSignedIn(rec.id)
        #expect(model.sheet == nil)
    }

    @Test func signingInAgainFromTheServerPageGoesBackToIt() throws {
        let (servers, rec) = try coderStore(coderNet())
        let model = AppModel(servers: servers)
        model.sheet = .servers
        model.push(.detail(serverID: rec.id), in: .servers)
        model.push(.coder(.reauth(serverID: rec.id)), in: .servers)
        model.coderSignedIn(rec.id)
        #expect(model.sheet == .servers)
        #expect(model.serversPath == [.detail(serverID: rec.id)])
    }

    /// Every start of a `coder/xum` workspace makes a new server token: the open connection
    /// moves to the one read from the workspace instead of staying signed out.
    @Test func aRotatedTokenReachesTheOpenConnection() async throws {
        let net = coderNet(api: { path, _ in path == "api/v2/workspaces/w1" ? (200, workspaceJSON(status: "running")) : nil })
        let (servers, rec) = try coderStore(net, xumToken: "stale")
        let model = AppModel(servers: servers)
        #expect(model.list?.client.credential == .token("stale"))
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id]?.isConnected == true)
        #expect(model.list?.client.credential == .token("xum-tok"))
    }

    @Test func forgettingTheLastServerOfADeploymentOffersToSignOut() throws {
        let (servers, rec) = try coderStore(coderNet())
        let model = AppModel(servers: servers)
        model.removeServer(rec.id)
        #expect(model.coderSignOutOffer == deployment)
    }
}

// MARK: Token renewal

@MainActor
struct CoderRenewalTests {
    private func accounts(_ net: HTTPTransport, secrets: MemorySecrets = MemorySecrets()) throws -> CoderAccounts {
        let file = FileManager.default.temporaryDirectory.appending(path: "coder-\(UUID().uuidString).json")
        let a = CoderAccounts(fileURL: file, secrets: secrets, transport: net)
        let account = CoderAccount(deployment: deployment, userID: "u1", username: "alice", method: .oauth, clientID: "c1",
                                   tokenEndpoint: deployment.appending(path: "oauth2/tokens"), revocationEndpoint: nil)
        try a.save(account, tokens: CoderOAuth.Tokens(access: "coder-tok", refresh: "r1", expiresAt: nil))
        return a
    }

    private static func tokenEndpoint(_ log: Log, _ reply: @escaping @Sendable (URLRequest) -> (Int, String)) -> HTTPTransport {
        HTTPTransport { req in
            guard req.url?.path() == "/oauth2/tokens" else { throw URLError(.cannotConnectToHost) }
            log.bump("refresh")
            log.add(req)
            try await Task.sleep(for: .milliseconds(20))
            let (code, body) = reply(req)
            return answer(req, code, body)
        }
    }

    nonisolated private static let renewed = #"{"access_token":"coder-tok-2","refresh_token":"r2","expires_in":3600}"#

    /// Coder rotates the refresh token on every use, so a second concurrent renewal would spend
    /// a token that is already gone.
    @Test func concurrentRejectionsRenewOnce() async throws {
        let log = Log()
        let a = try accounts(Self.tokenEndpoint(log) { _ in (200, Self.renewed) })
        let results = await withTaskGroup(of: CoderRefresh.self) { group in
            for _ in 0..<5 { group.addTask { await a.renew(deployment, rejected: "coder-tok") } }
            var all: [CoderRefresh] = []
            for await r in group { all.append(r) }
            return all
        }
        #expect(log.count("refresh") == 1)
        #expect(results == Array(repeating: .token("coder-tok-2"), count: 5))
        #expect(a.tokens(for: deployment)?.refresh == "r2")
    }

    @Test func renewedTokensAreStoredBeforeTheRetriedRequestIsSent() async throws {
        let secrets = MemorySecrets()
        let log = Log()
        let a = try accounts(Self.tokenEndpoint(log) { _ in (200, Self.renewed) }, secrets: secrets)
        nonisolated(unsafe) let stored = secrets
        let storedAtRetry = Log()
        let gate = CoderGate(link: link, token: { await a.accessToken(for: deployment) }, refresh: { await a.renew(deployment, rejected: $0) })
        let transport = gate.wrap(HTTPTransport { req in
            if req.value(forHTTPHeaderField: CoderGate.header) == "coder-tok-2" {
                if await MainActor.run(body: { stored.items.values.contains { $0.contains("\"r2\"") } }) { storedAtRetry.bump("yes") }
                return answer(req, 200)
            }
            return answer(req, 401, #"{"message":"API key expired"}"#)
        })
        let (_, response) = try await transport.send(URLRequest(url: appURL.appending(path: "version")))
        #expect((response as? HTTPURLResponse)?.statusCode == 200)
        #expect(storedAtRetry.count("yes") == 1)
        let body = String(decoding: log.requests.first?.httpBody ?? Data(), as: UTF8.self)
        #expect(body.contains("grant_type=refresh_token") && body.contains("refresh_token=r1"))
    }

    @Test func aRefusedRefreshTokenNeedsASignIn() async throws {
        let a = try accounts(Self.tokenEndpoint(Log()) { _ in (400, #"{"error":"invalid_grant"}"#) })
        #expect(await a.renew(deployment, rejected: "coder-tok") == .signInNeeded)
    }

    @Test func aFailedRenewalKeepsTheTokensForTheNextTry() async throws {
        let a = try accounts(Self.tokenEndpoint(Log()) { _ in (503, "{}") })
        #expect(await a.renew(deployment, rejected: "coder-tok") == .failed)
        #expect(a.tokens(for: deployment) == CoderOAuth.Tokens(access: "coder-tok", refresh: "r1", expiresAt: nil))
    }

    @Test func aRenewalThatAnswersAfterSignOutStoresNothing() async throws {
        let log = Log()
        let a = try accounts(Self.tokenEndpoint(log) { _ in (200, Self.renewed) })
        let renewal = Task { await a.renew(deployment, rejected: "coder-tok") }
        while log.count("refresh") == 0 { try await Task.sleep(for: .milliseconds(1)) }
        await a.signOut(deployment)
        #expect(await renewal.value == .signInNeeded)
        #expect(a.tokens(for: deployment) == nil)
        #expect(await a.accessToken(for: deployment) == nil)
    }

    @Test func anExpiredRefreshTokenShowsCoderSignInNeeded() async throws {
        let net = coderNet(api: { path, _ in path == "oauth2/tokens" ? (400, #"{"error":"invalid_grant"}"#) : nil })
        let (servers, rec) = try coderStore(net)
        try servers.coderAccounts.save(try #require(servers.coderAccounts.account(for: deployment)),
                                       tokens: CoderOAuth.Tokens(access: "expired", refresh: "r1", expiresAt: nil))
        await servers.refresh(rec.id)
        #expect(servers.status[rec.id] == .coderSignInNeeded)
    }
}

// MARK: Sign-in

@MainActor
struct CoderSignInTests {
    private func accounts(_ net: HTTPTransport) -> CoderAccounts {
        CoderAccounts(fileURL: FileManager.default.temporaryDirectory.appending(path: "coder-\(UUID().uuidString).json"),
                      secrets: MemorySecrets(), transport: net)
    }

    private static let metadata = CoderOAuth.Metadata(authorization: deployment.appending(path: "oauth2/authorize"),
                                                      token: deployment.appending(path: "oauth2/tokens"),
                                                      registration: deployment.appending(path: "oauth2/register"), revocation: nil)

    @Test func authorizationURLUsesPKCEStateAndTheScopesWithoutResource() throws {
        let pkce = CoderOAuth.PKCE(verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
        let url = try #require(CoderOAuth.authorizationURL(endpoint: Self.metadata.authorization, clientID: "c1", state: "s1", pkce: pkce))
        let items = Dictionary(uniqueKeysWithValues: (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        // RFC 7636 appendix B.
        #expect(items["code_challenge"] == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        #expect(items["code_challenge_method"] == "S256")
        #expect(items["state"] == "s1")
        #expect(items["client_id"] == "c1")
        #expect(items["response_type"] == "code")
        #expect(items["redirect_uri"] == "xum://coder-oauth/callback")
        #expect(Set((items["scope"] ?? "").split(separator: " ")) ==
                ["user:read", "workspace:read", "template:read", "workspace:start", "workspace:application_connect"])
        #expect(items["resource"] == nil)
    }

    @Test func registersAPublicClientOnceThenReusesIt() async throws {
        let log = Log()
        let a = accounts(HTTPTransport { req in
            log.add(req)
            switch req.url?.path() {
            case "/oauth2/register":
                log.bump("register")
                return answer(req, 201, #"{"client_id":"c1","registration_client_uri":"https://coder.example.com/oauth2/clients/c1","registration_access_token":"rat"}"#)
            case "/oauth2/clients/c1": return answer(req, 200, #"{"client_id":"c1"}"#)
            default: throw URLError(.cannotConnectToHost)
            }
        })
        let first = try await a.authorize(deployment, metadata: Self.metadata)
        let second = try await a.authorize(deployment, metadata: Self.metadata)
        #expect(log.count("register") == 1)
        #expect([first.clientID, second.clientID] == ["c1", "c1"])
        #expect(first.state != second.state)
        let body = try #require(JSONValue.parse(log.requests.first?.httpBody ?? Data()))
        #expect(body["token_endpoint_auth_method"]?.string == "none")
        #expect(body["redirect_uris"]?.array?.compactMap(\.string) == ["xum://coder-oauth/callback"])
        #expect(Set(body["grant_types"]?.array?.compactMap(\.string) ?? []) == ["authorization_code", "refresh_token"])
    }

    @Test func aClientCoderNoLongerKnowsIsRegisteredAgain() async throws {
        let log = Log()
        let a = accounts(HTTPTransport { req in
            switch req.url?.path() {
            case "/oauth2/register":
                let n = log.bump("register")
                return answer(req, 201, #"{"client_id":"c\#(n)","registration_client_uri":"https://coder.example.com/oauth2/clients/c\#(n)","registration_access_token":"rat"}"#)
            case "/oauth2/clients/c1": return answer(req, 401, #"{"error":"invalid_token"}"#)
            default: throw URLError(.cannotConnectToHost)
            }
        })
        _ = try await a.authorize(deployment, metadata: Self.metadata)
        let again = try await a.authorize(deployment, metadata: Self.metadata)
        #expect(again.clientID == "c2")
    }

    @Test func aCallbackForAnotherRequestIsRejectedWithoutExchangingTheCode() async throws {
        let log = Log()
        let a = accounts(HTTPTransport { req in
            log.add(req)
            return answer(req, 201, #"{"client_id":"c1"}"#)
        })
        let auth = try await a.authorize(deployment, metadata: Self.metadata)
        let before = log.requests.count
        await #expect(throws: CoderSignInError.callback(.stateMismatch)) {
            try await a.finish(auth, callback: URL(string: "xum://coder-oauth/callback?code=abc&state=other")!)
        }
        #expect(log.requests.count == before)
        #expect(a.account(for: deployment) == nil)
    }

    @Test(arguments: [
        (#"{"version":"v2.29.0","oauth2_provider":false}"#, #"{"authorization_endpoint":"https://coder.example.com/oauth2/authorize","token_endpoint":"https://coder.example.com/oauth2/tokens","registration_endpoint":"https://coder.example.com/oauth2/register"}"#, false),
        (#"{"version":"v2.29.0","oauth2_provider":true}"#, #"{"authorization_endpoint":"https://coder.example.com/oauth2/authorize","token_endpoint":"https://coder.example.com/oauth2/tokens"}"#, false),
        (#"{"version":"v2.29.0"}"#, #"{}"#, false),
        (#"{"version":"v2.29.0","oauth2_provider":true}"#, #"{"authorization_endpoint":"https://coder.example.com/oauth2/authorize","token_endpoint":"https://coder.example.com/oauth2/tokens","registration_endpoint":"https://coder.example.com/oauth2/register"}"#, true),
    ])
    func oauthOnlyWithTheProviderAndClientRegistration(buildinfo: String, metadata: String, oauth: Bool) async throws {
        let a = accounts(HTTPTransport { req in
            switch req.url?.path() {
            case "/api/v2/buildinfo": return answer(req, 200, buildinfo)
            case "/.well-known/oauth-authorization-server": return answer(req, 200, metadata)
            default: throw URLError(.cannotConnectToHost)
            }
        })
        let option = try await a.signInOption(deployment)
        if case .oauth = option { #expect(oauth) } else { #expect(!oauth) }
    }

    @Test(arguments: ["http://127.0.0.1:3000/", "https://coder.example.com/", "https://coder.example.com:8443/"])
    func signingInAgainUsesTheSavedDeployment(saved: String) {
        let url = URL(string: saved)!
        let flow = ConnectCoderModel(start: .reauth(serverID: "s1"), accounts: accounts(HTTPTransport { _ in throw URLError(.cannotConnectToHost) }),
                                     deployment: url)
        #expect(flow.parsedDeployment == url)
    }

    /// The user allowed plain HTTP for the deployment's own host, not for a wildcard app host.
    @Test(arguments: [("*.apps.evil.example", false), ("", true), ("*.localhost:3000", true)])
    func aPlainHTTPDeploymentKeepsTheSignInsOnItsOwnHost(host: String, links: Bool) async throws {
        let local = URL(string: "http://127.0.0.1:3000/")!
        let a = accounts(HTTPTransport { req in
            req.url?.path() == "/api/v2/applications/host" ? answer(req, 200, #"{"host":"\#(host)"}"#) : answer(req, 404)
        })
        try a.save(CoderAccount(deployment: local, userID: "u1", username: "alice", method: .pastedToken, clientID: nil,
                                tokenEndpoint: nil, revocationEndpoint: nil),
                   tokens: CoderOAuth.Tokens(access: "t", refresh: nil, expiresAt: nil))
        let flow = ConnectCoderModel(start: .new, accounts: a, deployment: local)
        let app = CoderWorkspace.App(slug: "xum", displayName: "", subdomain: true, subdomainName: "xum--main--dev--alice",
                                     external: false, command: nil, url: "", health: "healthy")
        let candidate = CoderCandidate(workspace: CoderWorkspace(id: "w1", name: "dev", ownerName: "alice", status: "running", agents: []),
                                       agent: "main", target: .app(app))
        let result = await flow.link(for: candidate)
        #expect((result != nil) == links)
        #expect((flow.error != nil) == !links)
    }

    @Test func anAddressThatIsNotCoderSaysSo() async {
        let a = accounts(HTTPTransport { req in answer(req, 200, #"{"git_describe":"v0.1"}"#) })
        await #expect(throws: CoderSignInError.notCoder) { _ = try await a.signInOption(deployment) }
    }

    @Test func aPastedTokenIsCheckedAndSaved() async throws {
        let a = accounts(HTTPTransport { req in
            guard req.url?.path() == "/api/v2/users/me", req.value(forHTTPHeaderField: CoderGate.header) == "pasted" else { return answer(req, 401) }
            return answer(req, 200, #"{"id":"u1","username":"alice"}"#)
        })
        let account = try await a.signIn(deployment, pastedToken: "  pasted\n")
        #expect(account.method == .pastedToken)
        #expect(a.tokens(for: deployment)?.access == "pasted")
        #expect(await a.renew(deployment, rejected: "pasted") == .signInNeeded)
    }
}

// MARK: Persistence

struct CoderRecordTests {
    @Test func aCoderServerRoundTrips() throws {
        let rec = ServerRecord(name: "dev", addresses: [ServerAddress(url: appURL)], credentialKind: .token, coder: link)
        let decoded = try JSONDecoder().decode(ServerRecord.self, from: JSONEncoder().encode(rec))
        #expect(decoded == rec)
        #expect(decoded.coder == link)
    }

    @Test func aRecordWithoutCoderStillDecodes() throws {
        let rec = ServerRecord(name: "box", addresses: [ServerAddress(url: URL(string: "https://box.example.com/")!)], credentialKind: .token)
        let decoded = try JSONDecoder().decode(ServerRecord.self, from: JSONEncoder().encode(rec))
        #expect(decoded == rec)
        #expect(decoded.coder == nil)
    }

    /// Self-healing: a damaged `coder` entry drops the link, never the saved server.
    @Test func aDamagedCoderLinkDropsOnlyTheLink() throws {
        let rec = ServerRecord(name: "dev", addresses: [ServerAddress(url: appURL)], credentialKind: .token, coder: link)
        var object = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(rec)) as? [String: Any])
        object["coder"] = ["deployment": 42]
        let decoded = try JSONDecoder().decode(ServerRecord.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(decoded.id == rec.id)
        #expect(decoded.coder == nil)
    }
}

// MARK: Any app, any port, a pasted URL

nonisolated private let wildcard = "*.apps.example.com"
nonisolated private let portURL = URL(string: "https://4555--main--dev--alice.apps.example.com/")!
nonisolated private let portLink = CoderLink(deployment: deployment, workspaceID: "w1", workspaceName: "dev", ownerName: "alice",
                                             agentName: "main", appSlug: "4555", subdomain: true, appURL: portURL)

/// A running workspace `dev` of alice with agent `main` (id `a1`) and one app, `code` on 13337.
nonisolated private let runningWorkspace = #"{"id":"w1","name":"dev","owner_name":"alice","latest_build":{"status":"running","transition":"start","resources":[{"agents":[{"id":"a1","name":"main","status":"connected","apps":[{"slug":"code","display_name":"VS Code","subdomain":true,"subdomain_name":"code--main--dev--alice","external":false,"url":"http://localhost:13337","health":"healthy"}]}]}]}}"#

/// A signed-in deployment whose API answers by path: its app host, alice's workspace, and the
/// agent's listening ports.
nonisolated private func deploymentAPI(host: String = wildcard, log: Log = Log(),
                                       ports: String = #"{"ports":[{"process_name":"node","network":"tcp","port":4555},{"process_name":"sshd","network":"tcp","port":22}]}"#) -> HTTPTransport {
    HTTPTransport { req in
        log.add(req)
        switch req.url?.path() {
        case "/api/v2/applications/host": return answer(req, 200, #"{"host":"\#(host)"}"#)
        case "/api/v2/workspaces": return answer(req, 200, #"{"workspaces":[\#(runningWorkspace)],"count":1}"#)
        case "/api/v2/users/alice/workspace/dev": return answer(req, 200, runningWorkspace)
        case "/api/v2/workspaceagents/a1/listening-ports": log.bump("ports"); return answer(req, 200, ports)
        case "/api/v2/buildinfo": return answer(req, 200, #"{"version":"v2.30.0","oauth2_provider":true}"#)
        default: return answer(req, 404)
        }
    }
}

@MainActor
private func signedInAccounts(_ net: HTTPTransport, appHost: String? = nil) throws -> CoderAccounts {
    let a = CoderAccounts(fileURL: FileManager.default.temporaryDirectory.appending(path: "coder-\(UUID().uuidString).json"),
                          secrets: MemorySecrets(), transport: net)
    try a.save(CoderAccount(deployment: deployment, userID: "u1", username: "alice", method: .pastedToken, clientID: nil,
                            tokenEndpoint: nil, revocationEndpoint: nil, appHost: appHost),
               tokens: CoderOAuth.Tokens(access: "coder-tok", refresh: nil, expiresAt: nil))
    return a
}

struct CoderAddressTests {
    @Test(arguments: [
        ("8080--agent--workspace--user", "8080", "agent", "workspace", "user"),
        ("12412--agent--workspace--user", "12412", "agent", "workspace", "user"),
        ("8080s--agent--workspace--user", "8080s", "agent", "workspace", "user"),
        ("app--workspace--user", "app", nil, "workspace", "user"),
        ("app--agent--workspace--user", "app", nil, "workspace", "user"),
        ("app-slug--agent-name--workspace-name--user-name", "app-slug", nil, "workspace-name", "user-name"),
        ("dean---was---here---app--agent--workspace--user", "app", nil, "workspace", "user"),
        ("123--workspace--user", "123", nil, "workspace", "user"),
    ] as [(String, String, String?, String, String)])
    func aSubdomainLabelNamesItsAppOrPort(label: String, slug: String, agent: String?, workspace: String, owner: String) throws {
        let a = try #require(CoderAppAddress(subdomainLabel: label))
        #expect(a == CoderAppAddress(slugOrPort: slug, agent: agent, workspace: workspace, owner: owner))
    }

    /// From Coder's appurl_test.go: a 4 or 5 digit port needs its agent.
    @Test(arguments: ["8080--workspace--user", "1234--workspace--user", "1--2--3--4--5", "workspace--app", "test", "workspace.agent--app"])
    func aLabelCoderRejectsIsRejected(label: String) {
        #expect(CoderAppAddress(subdomainLabel: label) == nil)
    }

    @Test func anHTTPSPortKeepsItsSuffix() throws {
        let port = try #require(CoderAppAddress(subdomainLabel: "8080s--main--dev--alice")?.port)
        #expect(port.number == 8080 && port.https)
    }

    @Test(arguments: [
        ("*.apps.x.com", "abc.apps.x.com", "abc"),
        ("*.apps.x.com", "ABC.Apps.X.com.", "abc"),
        ("*.apps.x.com:8443", "abc.apps.x.com", "abc"),
        ("*--apps.x.com", "abc--apps.x.com", "abc"),
        ("*.apps.x.com", "apps.x.com", nil),
        ("*.apps.x.com", "a.b.apps.x.com", nil),
        ("*.apps.x.com", "abc.apps.x.com.evil.net", nil),
        ("*--apps.x.com", "abc.apps.x.com", nil),
    ] as [(String, String, String?)])
    func aWildcardHostMatchesOneLabel(pattern: String, host: String, label: String?) throws {
        #expect(try #require(CoderHostPattern(pattern)).match(host) == label)
    }

    @Test(arguments: ["", "hi.com", "**.hi.com", "hi.*.com", "*"])
    func anInvalidWildcardHostIsNone(pattern: String) {
        #expect(CoderHostPattern(pattern) == nil)
    }

    @Test(arguments: [
        ("/@alice/dev.main/apps/xum/", "xum", "main"),
        ("/@alice/dev/apps/xum/version", "xum", nil),
    ] as [(String, String, String?)])
    func aPathURLNamesItsApp(path: String, slug: String, agent: String?) throws {
        #expect(try #require(CoderAppAddress(path: path)) == CoderAppAddress(slugOrPort: slug, agent: agent, workspace: "dev", owner: "alice"))
    }

    /// Coder has no path form for ports.
    @Test(arguments: ["/@alice/dev.main/apps/8080/", "/api/v2/users/me", "/@alice/dev.main/apps/"])
    func aPathThatIsNoAppIsRejected(path: String) {
        #expect(CoderAppAddress(path: path) == nil)
    }

    @Test(arguments: [
        ("*.apps.example.com", false, "https://4555--main--dev--alice.apps.example.com/"),
        ("*--apps.example.com:8443", true, "https://4555s--main--dev--alice--apps.example.com:8443/"),
    ])
    func aPortURLReplacesTheWildcard(host: String, https: Bool, expected: String) throws {
        let w = CoderWorkspace(id: "w1", name: "Dev", ownerName: "Alice", status: "running", agents: [])
        let port = try #require(CoderPort(number: 4555, https: https))
        #expect(CoderAppURL.build(deployment: deployment, host: host, workspace: w, agent: "main", port: port)?.absoluteString == expected)
    }

    @Test func aPortHasNoURLWithoutAWildcardHost() throws {
        let w = CoderWorkspace(id: "w1", name: "dev", ownerName: "alice", status: "running", agents: [])
        #expect(CoderAppURL.build(deployment: deployment, host: "", workspace: w, agent: "main", port: try #require(CoderPort(number: 4555))) == nil)
    }

    @Test(arguments: [(8, false), (9, true), (65535, true), (65536, false), (0, false)])
    func aPortIsInCodersRange(number: Int, valid: Bool) {
        #expect((CoderPort(number: number) != nil) == valid)
    }

    /// The port's other addresses never get the Coder token, nor do other ports or hosts.
    @Test(arguments: [
        ("https://4555--main--dev--alice.apps.example.com/version", true),
        ("https://4555--main--dev--alice.apps.example.com/api/projects/list", true),
        ("https://4556--main--dev--alice.apps.example.com/version", false),
        ("https://x4555--main--dev--alice.apps.example.com/version", false),
        ("https://coder.example.com/api/v2/users/me", false),
        ("http://4555--main--dev--alice.apps.example.com/version", false),
        ("https://4555--main--dev--alice.apps.example.com.evil.net/version", false),
    ])
    func aPortServerSendsTheCoderTokenOnlyToItsPort(url: String, carries: Bool) async throws {
        let log = Log()
        let gate = CoderGate(link: portLink, token: { "coder-tok" }, refresh: { _ in .failed })
        _ = try await gate.wrap(HTTPTransport { req in log.add(req); return answer(req, 200) }).send(URLRequest(url: URL(string: url)!))
        #expect((try #require(log.requests.first).value(forHTTPHeaderField: CoderGate.header) == "coder-tok") == carries)
    }

    /// `xum server` in a workspace prints a localhost link: its token is this Coder server's.
    @Test(arguments: [
        ("http://localhost:4555/?token=t", true, true),
        ("http://127.0.0.1:4555/?token=t", true, true),
        ("https://4555--main--dev--alice.apps.example.com/?token=t", true, true),
        ("https://other.example.com/?token=t", true, false),
        ("http://localhost:4555/?token=t", false, false),
    ])
    func aWorkspaceLocalLinkIsTheCoderServers(raw: String, coder: Bool, owned: Bool) throws {
        let rec = ServerRecord(name: "dev", addresses: [ServerAddress(url: portURL)], credentialKind: .token, coder: coder ? portLink : nil)
        #expect(rec.owns(try #require(ServerAddressInput.parse(raw))) == owned)
    }
}

@MainActor
struct CoderPasteTests {
    @Test func aSignedOutAppURLRedirectsToItsDeployment() async throws {
        let a = CoderAccounts(fileURL: FileManager.default.temporaryDirectory.appending(path: "coder-\(UUID().uuidString).json"),
                              secrets: MemorySecrets(), transport: deploymentAPI())
        let proxy = HTTPTransport { req in answer(req, 303, "", ["Location": authRedirect]) }
        let found = await a.discoverDeployment(for: try #require(CoderPastedURL(portURL.absoluteString)), via: proxy)
        #expect(found == deployment)
    }

    @Test func aSignedInDeploymentsWildcardWinsWithoutAsking() async throws {
        let log = Log()
        let a = try signedInAccounts(deploymentAPI(log: log), appHost: wildcard)
        let proxy = HTTPTransport { req in log.add(req); return answer(req, 404) }
        #expect(await a.discoverDeployment(for: try #require(CoderPastedURL(portURL.absoluteString)), via: proxy) == deployment)
        #expect(log.requests.isEmpty)
    }

    @Test(arguments: [
        (200, [String: String]()),
        (303, ["Location": "https://elsewhere.example.com/somewhere"]),
        (303, ["Location": "https://elsewhere.example.com/login"]),
    ])
    func aURLThatIsNotCodersAsksForTheDeployment(code: Int, headers: [String: String]) async throws {
        let notCoder = HTTPTransport { req in answer(req, req.url?.host() == "elsewhere.example.com" ? 404 : 200, "<html>") }
        let a = CoderAccounts(fileURL: FileManager.default.temporaryDirectory.appending(path: "coder-\(UUID().uuidString).json"),
                              secrets: MemorySecrets(), transport: notCoder)
        let proxy = HTTPTransport { req in answer(req, code, "", headers) }
        #expect(await a.discoverDeployment(for: try #require(CoderPastedURL("https://app.example.net/x")), via: proxy) == nil)
    }

    /// The saved address is rebuilt from what Coder says, never the pasted text.
    @Test func aPastedPortURLIsSavedInItsCanonicalForm() async throws {
        let a = try signedInAccounts(deploymentAPI(), appHost: wildcard)
        let flow = ConnectCoderModel(start: .new, accounts: a)
        flow.pasteText = "  HTTPS://4555--Main--Dev--Alice.Apps.Example.com/some/junk?x=1&token=xt \n"
        #expect(await flow.continueWithPaste())
        let saved = try #require(await flow.resolvePasted())
        #expect(saved.link == portLink)
        #expect(saved.token == "xt")
        #expect(saved.link.covers(try #require(URL(string: "https://4555--main--dev--alice.apps.example.com/version"))))
    }

    @Test func aPastedURLFromAnUnknownDeploymentAsksFirst() async throws {
        let a = CoderAccounts(fileURL: FileManager.default.temporaryDirectory.appending(path: "coder-\(UUID().uuidString).json"),
                              secrets: MemorySecrets(), transport: deploymentAPI())
        let flow = ConnectCoderModel(start: .new, accounts: a,
                                     noRedirect: HTTPTransport { req in answer(req, 303, "", ["Location": authRedirect]) })
        flow.pasteText = portURL.absoluteString
        #expect(await !flow.continueWithPaste())
        #expect(flow.step == .confirm(deployment))
    }
}

@MainActor
struct CoderPickerTests {
    @Test func startingInPickerWaitsForAgentsButNotForAppHealth() async throws {
        let log = Log()
        let api = deploymentAPI()
        let accounts = try signedInAccounts(HTTPTransport { req in
            switch req.url?.path() {
            case "/api/v2/workspaces/w1/builds": return answer(req, 201)
            case "/api/v2/workspaces/w1":
                let agent = log.bump("poll") == 1 ? "connecting" : "connected"
                return answer(req, 200, workspaceJSON(status: "running", agent: agent, health: "initializing"))
            default: return try await api.send(req)
            }
        })
        let flow = ConnectCoderModel(start: .new, accounts: accounts, deployment: deployment)
        let stopped = CoderWorkspace(id: "w1", name: "dev", ownerName: "alice", status: "stopped", agents: [])
        await flow.startWorkspace(stopped, poll: .milliseconds(1), timeout: .seconds(1))
        #expect(log.count("poll") == 2)
        #expect(flow.groups.first?.isLive == true)
    }

    @Test func listeningPortsAreListedAndAXumPortIsPinned() async throws {
        let a = try signedInAccounts(deploymentAPI())
        let flow = ConnectCoderModel(start: .new, accounts: a, deployment: deployment, probe: { $0.appSlug == "4555" })
        await flow.loadWorkspaces()
        let group = try #require(flow.groups.first)
        #expect(group.apps.map(\.slug) == ["code"])
        #expect(group.ports.map(\.slug) == ["22", "4555"])
        #expect(flow.xumFound.map(\.slug) == ["4555"])
    }

    @Test func withoutAWildcardHostNoPortIsOffered() async throws {
        let log = Log()
        let a = try signedInAccounts(deploymentAPI(host: "", log: log))
        let flow = ConnectCoderModel(start: .new, accounts: a, deployment: deployment)
        await flow.loadWorkspaces()
        let group = try #require(flow.groups.first)
        #expect(!flow.portsAvailable)
        #expect(group.ports.isEmpty)
        #expect(log.count("ports") == 0)
        flow.portText[group.id] = "4555"
        #expect(flow.typedPort(in: group) == .failure(.portsNeedWildcard))
    }

    @Test(arguments: [
        ("4555", false, "4555"),
        ("4555", true, "4555s"),
        (" 9 ", false, "9"),
    ])
    func aTypedPortBecomesACandidate(text: String, https: Bool, slug: String) async throws {
        let flow = ConnectCoderModel(start: .new, accounts: try signedInAccounts(deploymentAPI()), deployment: deployment)
        await flow.loadWorkspaces()
        let group = try #require(flow.groups.first)
        flow.portText[group.id] = text
        if https { flow.httpsPorts.insert(group.id) }
        guard case .success(let c) = flow.typedPort(in: group) else { Issue.record("no candidate"); return }
        #expect(c.slug == slug)
        let saved = try #require(await flow.link(for: c))
        #expect(saved.link.appURL.host() == "\(slug)--main--dev--alice.apps.example.com")
        #expect(saved.token == nil)
    }

    @Test(arguments: ["8", "65536", "80a", "-1"])
    func aTypedPortOutsideCodersRangeIsRejected(text: String) async throws {
        let flow = ConnectCoderModel(start: .new, accounts: try signedInAccounts(deploymentAPI()), deployment: deployment)
        await flow.loadWorkspaces()
        let group = try #require(flow.groups.first)
        flow.portText[group.id] = text
        #expect(flow.typedPort(in: group) == .failure(.portOutOfRange))
    }
}

@MainActor
struct CoderSignedInTests {
    @Test func aDeploymentThisDeviceIsSignedInToSkipsTheSignIn() async throws {
        let log = Log()
        let flow = ConnectCoderModel(start: .new, accounts: try signedInAccounts(HTTPTransport { req in log.add(req); return answer(req, 404) }))
        flow.deploymentText = deployment.absoluteString
        #expect(await flow.continueWithDeployment())
        #expect(log.requests.isEmpty)
    }

    @Test func signingInAgainAlwaysAsks() async throws {
        let flow = ConnectCoderModel(start: .reauth(serverID: "s1"), accounts: try signedInAccounts(deploymentAPI()), deployment: deployment)
        #expect(await !flow.continueWithDeployment())
        guard case .signIn = flow.step else { Issue.record("no sign-in step: \(flow.step)"); return }
    }
}

/// Two agents, `main` (id `a1`, listening on 80 and 4555) and `two`.
nonisolated private let twoAgentWorkspace = #"{"id":"w1","name":"dev","owner_name":"alice","latest_build":{"status":"running","transition":"start","resources":[{"agents":[{"id":"a1","name":"main","status":"connected","apps":[]},{"id":"a2","name":"two","status":"connected","apps":[]}]}]}}"#

@MainActor
struct CoderReviewFixTests {
    private func twoAgents() -> HTTPTransport {
        HTTPTransport { req in
            switch req.url?.path() {
            case "/api/v2/applications/host": return answer(req, 200, #"{"host":"\#(wildcard)"}"#)
            case "/api/v2/workspaces": return answer(req, 200, #"{"workspaces":[\#(twoAgentWorkspace)],"count":1}"#)
            case "/api/v2/users/alice/workspace/dev": return answer(req, 200, twoAgentWorkspace)
            case "/api/v2/workspaceagents/a1/listening-ports":
                return answer(req, 200, #"{"ports":[{"process_name":"nginx","network":"tcp","port":80},{"process_name":"node","network":"tcp","port":4555}]}"#)
            default: return answer(req, 200, #"{"ports":[]}"#)
            }
        }
    }

    /// Coder drops the agent from a port under 1000, so with two agents it cannot be reached.
    @Test func aShortPortIsNotOfferedInAWorkspaceWithTwoAgents() async throws {
        let flow = ConnectCoderModel(start: .new, accounts: try signedInAccounts(twoAgents()), deployment: deployment)
        await flow.loadWorkspaces()
        let main = try #require(flow.groups.first { $0.agent?.name == "main" })
        #expect(main.ports.map(\.slug) == ["4555"])
        let short = CoderCandidate(workspace: main.workspace, agent: "main", target: .port(try #require(CoderPort(number: 80)), process: ""))
        #expect(await flow.link(for: short) == nil)
        #expect(flow.error == CoderSignInError.portNeedsSingleAgent.errorDescription)
    }

    @Test func aPastedShortPortInAWorkspaceWithTwoAgentsSaysWhy() async throws {
        let flow = ConnectCoderModel(start: .new, accounts: try signedInAccounts(twoAgents(), appHost: wildcard))
        flow.pasteText = "https://80--two--dev--alice.apps.example.com/"
        #expect(await flow.continueWithPaste())
        #expect(await flow.resolvePasted() == nil)
        #expect(flow.error == CoderSignInError.portNeedsSingleAgent.errorDescription)
    }

    /// A saved sign-in that Coder rejects and cannot renew leads back to signing in.
    @Test func aRejectedSavedSignInAsksToSignInAgain() async throws {
        let rejecting = HTTPTransport { req in
            req.url?.path() == "/api/v2/buildinfo" ? answer(req, 200, #"{"version":"v2.40.0","oauth2_provider":false}"#) : answer(req, 401)
        }
        let flow = ConnectCoderModel(start: .new, accounts: try signedInAccounts(rejecting))
        flow.deploymentText = deployment.absoluteString
        #expect(await flow.continueWithDeployment())
        await flow.loadWorkspaces()
        guard case .signIn = flow.step else { Issue.record("no sign-in step: \(flow.step)"); return }
    }
}
