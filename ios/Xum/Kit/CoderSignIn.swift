import Foundation

/// How this device can sign in to a Coder deployment.
nonisolated enum CoderSignInOption: Equatable, Sendable {
    /// Coder's OAuth2 provider with dynamic client registration.
    case oauth(CoderOAuth.Metadata)
    /// Only a pasted session token: the provider or client registration is off.
    case pasteOnly
}

/// One OAuth sign-in in progress: what the browser opens and what the callback is checked against.
nonisolated struct CoderAuthorization: Equatable, Sendable {
    var deployment: URL
    var metadata: CoderOAuth.Metadata
    var clientID: String
    var state: String
    var pkce: CoderOAuth.PKCE
    var url: URL
}

nonisolated enum CoderSignInError: Error, Equatable, LocalizedError {
    case notCoder
    case registrationFailed(String)
    case exchangeFailed(String)
    case callback(CoderOAuth.CallbackError)
    case api(CoderClient.Failure)
    case keychain
    /// The deployment's app host is another host reached over plain HTTP.
    case plainHTTPApp(String)
    /// The pasted URL is not a workspace app or port on this deployment.
    case notAWorkspaceURL
    /// No Coder deployment could be found for the pasted URL.
    case deploymentNotFound
    case noAgent(String)
    case noApp(String)
    /// A port on a deployment without a wildcard app host.
    case portsNeedWildcard
    case portOutOfRange
    /// A port below 1000 in a workspace with more than one agent.
    case portNeedsSingleAgent
    /// The workspace is stopped, so its apps and agents are unknown.
    case workspaceStopped(String)

    var errorDescription: String? {
        switch self {
        case .notCoder: "No Coder deployment answered at this address."
        case .registrationFailed(let m): "Coder did not register this app: \(m)"
        case .exchangeFailed(let m): "Coder did not complete the sign-in: \(m)"
        case .callback(let e): e.errorDescription
        case .api(let e): e.errorDescription
        case .keychain: ServerStore.SaveError.keychain.errorDescription
        case .plainHTTPApp(let host): "Coder serves this app at \(host) over plain HTTP, which would expose your Coder and Xum sign-ins. Ask the Coder admin for an HTTPS app host."
        case .notAWorkspaceURL: "This is not the address of a workspace app or port on this Coder deployment."
        case .deploymentNotFound: "Xum could not tell which Coder deployment this URL belongs to. Enter the deployment above; the URL is kept."
        case .noAgent(let name): "The workspace has no agent named \(name)."
        case .noApp(let slug): "The workspace has no app named \(slug)."
        case .portsNeedWildcard: CoderSignInError.portsNeedWildcardReason
        case .portOutOfRange: "Enter a port from \(CoderPort.range.lowerBound) to \(CoderPort.range.upperBound)."
        case .portNeedsSingleAgent: "Coder reaches ports under 1000 only in a workspace with one agent."
        case .workspaceStopped(let name): "\(name) is stopped. Start it, then paste the address again."
        }
    }

    static let portsNeedWildcardReason = "Coder serves workspace ports only on a wildcard app host, and this deployment has none."
}

extension CoderAccounts {
    /// The deployment a pasted app URL belongs to: a signed-in account's wildcard app host or
    /// origin, else the dashboard that Coder's app proxy sends a signed-out request to,
    /// confirmed by its `buildinfo`. Nil: ask the user. `transport` must not follow redirects.
    func discoverDeployment(for pasted: CoderPastedURL, via transport: HTTPTransport) async -> URL? {
        if let known = signedInDeployment(for: pasted) { return known }
        var candidate: URL?
        var r = URLRequest(url: pasted.url)
        r.timeoutInterval = 10
        if let (_, response) = try? await transport.send(r), let http = response as? HTTPURLResponse,
           (300..<400).contains(http.statusCode), let location = http.value(forHTTPHeaderField: "Location"),
           let target = URL(string: location, relativeTo: pasted.url)?.absoluteURL,
           ["/api/v2/applications/auth-redirect", "/login"].contains(target.path()) {
            var c = URLComponents()
            c.scheme = target.scheme
            c.host = target.host()
            c.port = target.port
            c.path = "/"
            candidate = c.url
        } else if let origin = pasted.origin, CoderAppAddress(path: pasted.url.path(percentEncoded: true)) != nil {
            candidate = origin
        }
        guard let candidate else { return nil }
        let client = CoderClient(deployment: candidate, transport: self.transport, token: nil)
        guard (try? await client.providerEnabled()) != nil else { return nil }
        return candidate
    }
}

extension CoderAccounts {
    /// OAuth when the deployment's provider is on and it lets apps register; otherwise a
    /// pasted token.
    func signInOption(_ deployment: URL) async throws(CoderSignInError) -> CoderSignInOption {
        let client = CoderClient(deployment: deployment, transport: transport, token: nil)
        let enabled: Bool?
        do { enabled = try await client.providerEnabled() } catch { throw .api(error) }
        guard let enabled else { throw .notCoder }
        guard enabled, let metadata = await client.metadata(), metadata.registration != nil else { return .pasteOnly }
        return .oauth(metadata)
    }

    /// Registers this app on the deployment once (again when the stored client is gone), then
    /// builds the authorization request.
    func authorize(_ deployment: URL, metadata: CoderOAuth.Metadata) async throws(CoderSignInError) -> CoderAuthorization {
        let clientID = try await registeredClient(deployment, metadata: metadata).id
        let pkce = CoderOAuth.PKCE.generate()
        let state = CoderOAuth.randomToken()
        guard let url = CoderOAuth.authorizationURL(endpoint: metadata.authorization, clientID: clientID, state: state, pkce: pkce)
        else { throw .registrationFailed("bad authorization endpoint") }
        return CoderAuthorization(deployment: deployment, metadata: metadata, clientID: clientID, state: state, pkce: pkce, url: url)
    }

    private func registeredClient(_ deployment: URL, metadata: CoderOAuth.Metadata) async throws(CoderSignInError) -> CoderOAuth.Client {
        if let stored = client(for: deployment) {
            guard let check = CoderOAuth.clientConfigurationRequest(stored) else { return stored }
            if let (_, response) = try? await transport.send(check) {
                let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                if (200..<300).contains(code) { return stored }
                // Anything but a refusal (a 5xx, an older Coder without the route): keep it.
                if ![401, 403, 404].contains(code) { return stored }
            } else {
                return stored
            }
            forgetClient(for: deployment)
        }
        guard let endpoint = metadata.registration else { throw .registrationFailed("registration is off") }
        let data: Data
        let response: URLResponse
        do { (data, response) = try await transport.send(CoderOAuth.registerRequest(endpoint: endpoint)) } catch {
            throw .registrationFailed(error.localizedDescription)
        }
        let json = JSONValue.parse(data)
        guard (200..<300).contains((response as? HTTPURLResponse)?.statusCode ?? 0), let client = CoderOAuth.client(fromRegistration: json) else {
            throw .registrationFailed(json?["error_description"]?.string ?? json?["message"]?.string ?? "HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0)")
        }
        saveClient(client, for: deployment)
        return client
    }

    /// Exchanges the callback's code and saves the account.
    @discardableResult
    func finish(_ auth: CoderAuthorization, callback: URL) async throws(CoderSignInError) -> CoderAccount {
        let code: String
        do { code = try CoderOAuth.code(fromCallback: callback, state: auth.state) } catch { throw .callback(error) }
        let request = CoderOAuth.codeExchangeRequest(endpoint: auth.metadata.token, clientID: auth.clientID, code: code, verifier: auth.pkce.verifier)
        let data: Data
        let response: URLResponse
        do { (data, response) = try await transport.send(request) } catch { throw .exchangeFailed(error.localizedDescription) }
        let json = JSONValue.parse(data)
        guard (response as? HTTPURLResponse)?.statusCode == 200, let tokens = CoderOAuth.tokens(fromResponse: json, now: Date()) else {
            throw .exchangeFailed(json?["error_description"]?.string ?? json?["error"]?.string ?? "HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0)")
        }
        let me: (id: String, username: String)
        do { me = try await CoderClient(deployment: auth.deployment, transport: transport, token: tokens.access).me() } catch { throw .api(error) }
        let account = CoderAccount(deployment: auth.deployment, userID: me.id, username: me.username, method: .oauth, clientID: auth.clientID,
                                   tokenEndpoint: auth.metadata.token, revocationEndpoint: auth.metadata.revocation)
        do { try save(account, tokens: tokens) } catch { throw .keychain }
        return account
    }

    /// A session token pasted from the deployment's `/cli-auth` page, checked with `users/me`.
    @discardableResult
    func signIn(_ deployment: URL, pastedToken: String) async throws(CoderSignInError) -> CoderAccount {
        let token = pastedToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let me: (id: String, username: String)
        do { me = try await CoderClient(deployment: deployment, transport: transport, token: token).me() } catch { throw .api(error) }
        let account = CoderAccount(deployment: deployment, userID: me.id, username: me.username, method: .pastedToken)
        do { try save(account, tokens: CoderOAuth.Tokens(access: token)) } catch { throw .keychain }
        return account
    }
}
