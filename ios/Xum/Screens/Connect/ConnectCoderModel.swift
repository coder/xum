import AuthenticationServices
import Observation
import UIKit

/// Where a "Connect with Coder" flow starts: a new server, or a Coder sign-in again for one.
enum CoderFlowStart: Hashable {
    case new
    case reauth(serverID: String)
}

/// A workspace app or port the user can connect to.
struct CoderCandidate: Identifiable, Equatable {
    enum Target: Equatable {
        case app(CoderWorkspace.App)
        /// A port: listening (with the process the agent saw) or typed in.
        case port(CoderPort, process: String)
    }

    var workspace: CoderWorkspace
    var agent: String
    var target: Target
    var id: String { "\(workspace.id)/\(agent)/\(slug)" }

    var slug: String {
        switch target {
        case .app(let app): app.slug
        case .port(let port, _): port.slug
        }
    }
}

/// One workspace agent in the picker: its apps and the ports it listens on. A workspace whose
/// latest build has no agent (stopped) has `agent == nil`.
struct CoderAgentGroup: Identifiable, Equatable {
    var workspace: CoderWorkspace
    var agent: CoderWorkspace.Agent?
    var apps: [CoderCandidate]
    var ports: [CoderCandidate]
    var id: String { "\(workspace.id)/\(agent?.name ?? "")" }
    /// The agent can be asked for its listening ports and its apps probed.
    var isLive: Bool { workspace.state == .running && agent?.status == "connected" }
}

/// "Connect with Coder": the deployment, a Coder sign-in, then a workspace that runs Xum.
@MainActor @Observable
final class ConnectCoderModel {
    enum Step: Equatable {
        case deployment
        /// A pasted URL pointed here: ask before signing in, so a link cannot quietly send the
        /// user to another deployment.
        case confirm(URL)
        case signIn(CoderSignInOption)
        case workspaces
    }

    var deploymentText = ""
    var allowPlainHTTP = false
    var pastedToken = ""
    private(set) var step: Step = .deployment
    private(set) var deployment: URL?
    private(set) var busy = false
    var error: String?
    private(set) var groups: [CoderAgentGroup] = []
    /// The deployment's wildcard app host; empty without one, and then no port can be reached.
    private(set) var appHost = ""
    /// Candidates that answered `/version` as a Xum server, pinned at the top.
    private(set) var xumFound: [CoderCandidate] = []
    private(set) var connecting: String?
    private(set) var startingWorkspace: String?
    /// Per agent group: Coder talks HTTPS to its ports.
    var httpsPorts: Set<String> = []
    /// Per agent group: the port typed into "Other port".
    var portText: [String: String] = [:]
    var pasteText = ""
    /// The URL pasted on the first screen, connected to once Coder is signed in.
    private(set) var pasted: CoderPastedURL?

    let start: CoderFlowStart
    private let accounts: CoderAccounts
    private let probe: @MainActor (CoderLink) async -> Bool
    private let noRedirect: HTTPTransport
    private var webAuth: ASWebAuthenticationSession?

    /// `probe` tells whether a link answers as Xum; `noRedirect` must not follow redirects.
    init(start: CoderFlowStart, accounts: CoderAccounts, deployment: URL? = nil,
         probe: @escaping @MainActor (CoderLink) async -> Bool = { _ in false },
         noRedirect: HTTPTransport = HTTPTransport(send: APIClient.live(APIClient.probeSession, followRedirects: false))) {
        self.start = start
        self.accounts = accounts
        self.probe = probe
        self.noRedirect = noRedirect
        if let deployment {
            // The field reads https unless it says otherwise, so plain HTTP keeps its scheme.
            let label = ServerAddress.label(deployment)
            deploymentText = deployment.scheme == "https" ? label : "\(deployment.scheme ?? "http")://\(label)"
            self.deployment = deployment
            allowPlainHTTP = !ServerAddress.isProtected(deployment)
        }
    }

    /// The typed deployment: https unless the user wrote http.
    var parsedDeployment: URL? { ServerAddress.parse(deploymentText) }
    var needsPlainHTTPConsent: Bool { parsedDeployment.map { !ServerAddress.isProtected($0) } ?? false }
    var canContinue: Bool { parsedDeployment != nil && (!needsPlainHTTPConsent || allowPlainHTTP) && !busy }
    var portsAvailable: Bool { CoderHostPattern(appHost) != nil }

    /// `true`: this device is signed in there already, so no sign-in step is needed.
    func continueWithDeployment() async -> Bool {
        guard canContinue, let url = parsedDeployment else { return false }
        if start == .new, accounts.account(for: url) != nil {
            deployment = url
            return true
        }
        await run {
            let option = try await accounts.signInOption(url)
            deployment = url
            step = .signIn(option)
        }
        return false
    }

    func signInWithBrowser(_ metadata: CoderOAuth.Metadata) async -> Bool {
        guard let deployment else { return false }
        var ok = false
        await run {
            let auth = try await accounts.authorize(deployment, metadata: metadata)
            let callback = try await openBrowser(auth.url)
            try await accounts.finish(auth, callback: callback)
            ok = true
        }
        return ok
    }

    func signInWithToken() async -> Bool {
        guard let deployment, !pastedToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        var ok = false
        await run {
            try await accounts.signIn(deployment, pastedToken: pastedToken)
            pastedToken = ""
            ok = true
        }
        return ok
    }

    /// Opens the deployment's `/cli-auth`, which shows a session token to copy.
    func openTokenPage() {
        guard let deployment else { return }
        let url = deployment.appending(path: "cli-auth")
        InAppBrowser.open(url) { UIApplication.shared.open($0) }
    }

    func loadWorkspaces() async {
        guard let deployment else { return }
        await run {
            let list = try await accounts.withClient(deployment) { c throws(CoderClient.Failure) in try await c.workspaces() }
            appHost = (try? await accounts.appHost(deployment)) ?? ""
            groups = list.flatMap { w -> [CoderAgentGroup] in
                guard !w.agents.isEmpty else { return [CoderAgentGroup(workspace: w, agent: nil, apps: [], ports: [])] }
                return w.agents.map { a in
                    CoderAgentGroup(workspace: w, agent: a,
                                    apps: a.apps.filter(\.isHTTP).map { CoderCandidate(workspace: w, agent: a.name, target: .app($0)) },
                                    ports: [])
                }
            }
            xumFound = []
            step = .workspaces
        }
        await scan()
    }

    /// Reads the live agents' listening ports, then probes every app and port for a Xum server.
    private func scan() async {
        guard let deployment else { return }
        let accounts = accounts
        if portsAvailable {
            let reads = groups.filter(\.isLive).compactMap { g in
                g.agent.map { agent in
                    (g.id, Task<[(port: Int, process: String)], Never> { (try? await accounts.withClient(deployment) { c throws(CoderClient.Failure) in try await c.listeningPorts(agentID: agent.id) }) ?? [] })
                }
            }
            var found: [String: [(port: Int, process: String)]] = [:]
            for (id, read) in reads { found[id] = await read.value }
            for i in groups.indices {
                let g = groups[i]
                groups[i].ports = (found[g.id] ?? []).sorted { $0.port < $1.port }.compactMap { p in
                    guard let port = CoderPort(number: p.port), !port.needsSingleAgent || g.workspace.agents.count == 1 else { return nil }
                    return CoderCandidate(workspace: g.workspace, agent: g.agent?.name ?? "", target: .port(port, process: p.process))
                }
            }
        }
        let host = appHost
        let candidates = groups.filter(\.isLive).flatMap { $0.apps + $0.ports }
        let probe = probe
        let probes = candidates.compactMap { c in
            (try? Self.link(deployment: deployment, host: host, candidate: c)).map { link in (c, Task<Bool, Never> { await probe(link) }) }
        }
        var answered: [CoderCandidate] = []
        for (c, p) in probes where await p.value { answered.append(c) }
        xumFound = answered
    }

    /// Starts a stopped workspace from the picker, then lists it again once its agent connects.
    func startWorkspace(_ w: CoderWorkspace, poll: Duration = .seconds(3), timeout: Duration = .seconds(600)) async {
        guard let deployment else { return }
        startingWorkspace = w.id
        defer { startingWorkspace = nil }
        do {
            try await accounts.withClient(deployment) { c throws(CoderClient.Failure) in try await c.start(w.id) }
        } catch {
            self.error = error.localizedDescription
            return
        }
        let clock = ContinuousClock()
        let deadline = clock.now + timeout
        while clock.now < deadline, !Task.isCancelled {
            try? await Task.sleep(for: poll)
            guard let now = try? await accounts.withClient(deployment, { c throws(CoderClient.Failure) in try await c.workspace(w.id) })
            else { continue }
            if now.state == .failed || now.state == .stopped { break }
            if now.state == .running, !now.agents.isEmpty, now.agents.allSatisfy({ $0.status == "connected" }) { break }
        }
        await loadWorkspaces()
    }

    /// The candidate for a port typed into a group's "Other port" row, or why it cannot be used.
    func typedPort(in group: CoderAgentGroup) -> Result<CoderCandidate, CoderSignInError>? {
        let text = (portText[group.id] ?? "").trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty, let agent = group.agent else { return nil }
        guard portsAvailable else { return .failure(.portsNeedWildcard) }
        guard let n = Int(text), let port = CoderPort(number: n, https: httpsPorts.contains(group.id)) else { return .failure(.portOutOfRange) }
        if port.needsSingleAgent, group.workspace.agents.count > 1 { return .failure(.portNeedsSingleAgent) }
        return .success(CoderCandidate(workspace: group.workspace, agent: agent.name, target: .port(port, process: "")))
    }

    /// A listed port with the group's HTTPS choice applied.
    func withScheme(_ c: CoderCandidate, in group: CoderAgentGroup) -> CoderCandidate {
        guard case .port(var port, let process) = c.target else { return c }
        port.https = httpsPorts.contains(group.id)
        var out = c
        out.target = .port(port, process: process)
        return out
    }

    /// The link and the Xum token for a picked app or port: the record AppModel saves.
    func link(for candidate: CoderCandidate) async -> (link: CoderLink, token: String?)? {
        guard let deployment else { return nil }
        connecting = candidate.id
        defer { connecting = nil }
        var out: (CoderLink, String?)?
        await run {
            let host = try await accounts.appHost(deployment)
            let link = try Self.link(deployment: deployment, host: host, candidate: candidate)
            var token: String?
            if case .app(let app) = candidate.target { token = CoderAppURL.xumToken(fromAppURL: app.url) }
            out = (link, token)
        }
        return out
    }

    private static func link(deployment: URL, host: String, candidate c: CoderCandidate) throws(CoderSignInError) -> CoderLink {
        let url: URL
        let subdomain: Bool
        switch c.target {
        case .app(let app):
            guard let built = CoderAppURL.build(deployment: deployment, host: host, workspace: c.workspace, agent: c.agent, app: app) else {
                throw .api(.decoding)
            }
            (url, subdomain) = (built.url, built.subdomain)
        case .port(let port, _):
            if port.needsSingleAgent, c.workspace.agents.count > 1 { throw .portNeedsSingleAgent }
            guard let built = CoderAppURL.build(deployment: deployment, host: host, workspace: c.workspace, agent: c.agent, port: port) else {
                throw .portsNeedWildcard
            }
            (url, subdomain) = (built, true)
        }
        // Plain HTTP was allowed for the deployment's host only (or not asked: loopback, LAN).
        guard ServerAddress.isProtected(url) || CoderLink.mayUsePlainHTTP(url, deployment: deployment) else {
            throw .plainHTTPApp(ServerAddress.label(url))
        }
        return CoderLink(deployment: deployment, workspaceID: c.workspace.id, workspaceName: c.workspace.name,
                         ownerName: c.workspace.ownerName, agentName: c.agent, appSlug: c.slug, subdomain: subdomain, appURL: url)
    }

    // MARK: Paste a workspace URL

    var parsedPaste: CoderPastedURL? { CoderPastedURL(pasteText) }

    /// Finds the pasted URL's deployment. Signed in there already: connects at once (`true`).
    /// Otherwise asks before signing in, or for the deployment when it cannot be found.
    func continueWithPaste() async -> Bool {
        guard let paste = parsedPaste else { return false }
        var signedIn = false
        await run {
            pasted = paste
            guard let found = await accounts.discoverDeployment(for: paste, via: noRedirect) else {
                deploymentText = ""
                step = .deployment
                throw CoderSignInError.deploymentNotFound
            }
            let label = ServerAddress.label(found)
            deploymentText = found.scheme == "https" ? label : "\(found.scheme ?? "http")://\(label)"
            allowPlainHTTP = false
            if accounts.account(for: found) != nil {
                deployment = found
                signedIn = true
            } else {
                step = .confirm(found)
            }
        }
        return signedIn
    }

    func useAnotherDeployment() {
        deploymentText = ""
        allowPlainHTTP = false
        step = .deployment
    }

    /// The pasted URL's server, rebuilt from what Coder says about the workspace: never the
    /// pasted string itself.
    func resolvePasted() async -> (link: CoderLink, token: String?, name: String)? {
        guard let pasted, let deployment else { return nil }
        var out: (CoderLink, String?, String)?
        await run {
            let host = try await accounts.appHost(deployment)
            guard let address = pasted.address(appHost: host, deployment: deployment) else { throw CoderSignInError.notAWorkspaceURL }
            let w = try await accounts.withClient(deployment) { c throws(CoderClient.Failure) in
                try await c.workspace(owner: address.owner, name: address.workspace)
            }
            let candidate = try Self.candidate(address, in: w)
            let link = try Self.link(deployment: deployment, host: host, candidate: candidate)
            var token = pasted.token
            if token == nil, case .app(let app) = candidate.target { token = CoderAppURL.xumToken(fromAppURL: app.url) }
            out = (link, token, w.name)
        }
        if out != nil { self.pasted = nil }
        return out
    }

    private static func candidate(_ address: CoderAppAddress, in w: CoderWorkspace) throws(CoderSignInError) -> CoderCandidate {
        let agent: String
        if let name = address.agent {
            guard w.agents.isEmpty || w.agents.contains(where: { $0.name.lowercased() == name.lowercased() }) else { throw .noAgent(name) }
            agent = w.agents.first { $0.name.lowercased() == name.lowercased() }?.name ?? name
        } else if let only = w.agents.first, w.agents.count == 1 {
            agent = only.name
        } else if w.agents.isEmpty {
            throw .workspaceStopped(w.name)
        } else {
            // Coder drops the agent from a port under 1000, and this workspace has several.
            if address.port != nil { throw .portNeedsSingleAgent }
            guard let owner = w.agents.first(where: { $0.apps.contains { $0.slug.lowercased() == address.slugOrPort.lowercased() } }) else {
                throw .noApp(address.slugOrPort)
            }
            agent = owner.name
        }
        if let port = address.port {
            return CoderCandidate(workspace: w, agent: agent, target: .port(port, process: ""))
        }
        guard !w.agents.isEmpty else { throw .workspaceStopped(w.name) }
        guard let app = w.agents.first(where: { $0.name == agent })?.apps.first(where: { $0.slug.lowercased() == address.slugOrPort.lowercased() }),
              app.isHTTP else { throw .noApp(address.slugOrPort) }
        return CoderCandidate(workspace: w, agent: agent, target: .app(app))
    }

    private func run(_ work: () async throws -> Void) async {
        busy = true
        error = nil
        defer { busy = false }
        do {
            try await work()
        } catch ASWebAuthenticationSessionError.canceledLogin {
            // The user closed the sign-in page.
        } catch {
            self.error = error.localizedDescription
            await signInAgainIfRejected(error)
        }
    }

    /// A saved sign-in Coder no longer accepts: back to the sign-in step, so it can be replaced.
    private func signInAgainIfRejected(_ error: Error) async {
        guard let deployment, (error as? CoderClient.Failure) == .unauthorized else { return }
        if case .signIn = step { return }
        if let option = try? await accounts.signInOption(deployment) { step = .signIn(option) }
    }

    private func openBrowser(_ url: URL) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: url, callback: .customScheme(CoderOAuth.callbackScheme)) { callback, error in
                if let callback { continuation.resume(returning: callback) } else {
                    continuation.resume(throwing: error ?? ASWebAuthenticationSessionError(.canceledLogin))
                }
            }
            session.presentationContextProvider = WebAuthAnchor.shared
            webAuth = session
            if !session.start() { continuation.resume(throwing: ASWebAuthenticationSessionError(.presentationContextInvalid)) }
        }
    }
}

/// The key window, for the Coder sign-in page.
final class WebAuthAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let shared = WebAuthAnchor()

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
        return scene?.keyWindow ?? ASPresentationAnchor()
    }
}
