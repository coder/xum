import AuthenticationServices
import Observation
import UIKit

/// Where a "Connect with Coder" flow starts: a new server, or a Coder sign-in again for one.
enum CoderFlowStart: Hashable {
    case new
    case reauth(serverID: String)
}

/// A workspace app the user can connect to.
struct CoderCandidate: Identifiable, Equatable {
    var workspace: CoderWorkspace
    var agent: String
    var app: CoderWorkspace.App
    var id: String { "\(workspace.id)/\(agent)/\(app.slug)" }
}

/// "Connect with Coder": the deployment, a Coder sign-in, then a workspace that runs Xum.
@MainActor @Observable
final class ConnectCoderModel {
    enum Step: Equatable {
        case deployment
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
    private(set) var xumApps: [CoderCandidate] = []
    private(set) var otherApps: [CoderCandidate] = []
    private(set) var connecting: String?

    let start: CoderFlowStart
    private let accounts: CoderAccounts
    private var webAuth: ASWebAuthenticationSession?

    init(start: CoderFlowStart, accounts: CoderAccounts, deployment: URL? = nil) {
        self.start = start
        self.accounts = accounts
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

    func continueWithDeployment() async {
        guard canContinue, let url = parsedDeployment else { return }
        await run {
            let option = try await accounts.signInOption(url)
            deployment = url
            step = .signIn(option)
        }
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
            var xum: [CoderCandidate] = []
            var other: [CoderCandidate] = []
            for w in list {
                for agent in w.agents {
                    for app in agent.apps where app.isHTTP {
                        let c = CoderCandidate(workspace: w, agent: agent.name, app: app)
                        if app.isXum { xum.append(c) } else { other.append(c) }
                    }
                }
            }
            xumApps = xum
            otherApps = other
            step = .workspaces
        }
    }

    /// The link and the Xum token for a picked app: the record AppModel saves.
    func link(for candidate: CoderCandidate) async -> (link: CoderLink, token: String?)? {
        guard let deployment else { return nil }
        connecting = candidate.id
        defer { connecting = nil }
        var out: (CoderLink, String?)?
        await run {
            let host = try await accounts.withClient(deployment) { c throws(CoderClient.Failure) in try await c.appHost() }
            guard let built = CoderAppURL.build(deployment: deployment, host: host, workspace: candidate.workspace,
                                                agent: candidate.agent, app: candidate.app) else {
                throw CoderClient.Failure.decoding
            }
            // Plain HTTP was allowed for the deployment's host only (or not asked: loopback, LAN).
            guard CoderLink.mayUsePlainHTTP(built.url, deployment: deployment) || built.url.scheme == "https" else {
                throw CoderSignInError.plainHTTPApp(ServerAddress.label(built.url))
            }
            let link = CoderLink(deployment: deployment, workspaceID: candidate.workspace.id, workspaceName: candidate.workspace.name,
                                 ownerName: candidate.workspace.ownerName, agentName: candidate.agent, appSlug: candidate.app.slug,
                                 subdomain: built.subdomain, appURL: built.url)
            out = (link, CoderAppURL.xumToken(fromAppURL: candidate.app.url))
        }
        return out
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
        }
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
