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

    var errorDescription: String? {
        switch self {
        case .notCoder: "No Coder deployment answered at this address."
        case .registrationFailed(let m): "Coder did not register this app: \(m)"
        case .exchangeFailed(let m): "Coder did not complete the sign-in: \(m)"
        case .callback(let e): e.errorDescription
        case .api(let e): e.errorDescription
        case .keychain: ServerStore.SaveError.keychain.errorDescription
        case .plainHTTPApp(let host): "Coder serves this app at \(host) over plain HTTP, which would expose your Coder and Xum sign-ins. Ask the Coder admin for an HTTPS app host."
        }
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
