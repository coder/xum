import SwiftUI
import UIKit

/// Sign in to a saved server: its auth token, or GitHub when the server offers it.
struct SignInSheet: View {
    let serverID: String
    /// Edit Server's "Sign in with GitHub" starts the flow on open.
    var startGitHub = false

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var token = ""
    @State private var tokenState: TokenState = .idle
    @State private var githubEnabled: Bool?
    @State private var github: GitHubSignIn?
    @State private var copied = false

    enum TokenState: Equatable { case idle, checking, rejected, failed(String) }

    private var server: ServerRecord? { model.servers.server(serverID) }

    var body: some View {
        NavigationStack {
            Form {
                tokenSection
                if githubEnabled == true, let github { githubSection(github) }
            }
            .scrollContentBackground(.hidden)
            .background(Color.xBg2)
            .navigationTitle(server.map { "Sign In to \($0.name)" } ?? "Sign In")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                        .accessibilityLabel("Close")
                }
            }
            .task { await loadOptions() }
            .onDisappear { github?.cancel() }
        }
    }

    private var tokenSection: some View {
        Section {
            SecureField("Enter auth token", text: $token)
                .font(.xMono(15))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit(connectWithToken)
            Button(action: connectWithToken) {
                HStack {
                    Text("Connect with token")
                    if tokenState == .checking { Spacer(); ProgressView() }
                }
            }
            .disabled(token.trimmingCharacters(in: .whitespaces).isEmpty || tokenState == .checking)
        } header: {
            // A first row with a clear background is clipped to the section's rounded corner, so
            // the explanation sits in the header.
            VStack(alignment: .leading, spacing: 14) {
                Text("This server requires authentication. Enter the token provided at startup, or sign in with GitHub when enabled.")
                    .font(.system(size: 14))
                    .foregroundStyle(Color.xText2)
                Text("Token")
            }
            .textCase(nil)
        } footer: {
            switch tokenState {
            case .rejected: Text("Token rejected").foregroundStyle(Color.xBad)
            case .failed(let m): Text(m).foregroundStyle(Color.xBad)
            case .idle, .checking: EmptyView()
            }
        }
    }

    @ViewBuilder
    private func githubSection(_ github: GitHubSignIn) -> some View {
        Section {
            switch github.phase {
            case .idle:
                Button("Sign in with GitHub") { startGitHubLogin() }
            case .starting:
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Starting GitHub login…").foregroundStyle(Color.xText2)
                }
            case .waiting(let code):
                VStack(alignment: .leading, spacing: 10) {
                    Text("Enter this code on GitHub:").font(.system(size: 14)).foregroundStyle(Color.xText2)
                    HStack {
                        Text(code.userCode)
                            .font(.xMono(30, weight: .bold))
                            .kerning(3)
                            .textSelection(.enabled)
                            .accessibilityLabel("Code \(code.userCode)")
                        Spacer(minLength: 8)
                        Button { copy(code.userCode) } label: {
                            Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        }
                        .buttonStyle(.borderless)
                    }
                }
                .padding(.vertical, 4)
                Button {
                    copy(code.userCode)
                    openURL(code.verificationURL)
                } label: {
                    Label("Copy & Open GitHub", systemImage: "safari")
                }
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Waiting for authorization…").foregroundStyle(Color.xText2)
                }
                Button("Cancel", role: .cancel) { github.cancel() }
            case .failed(let error):
                Text("GitHub login failed: \(error.localizedDescription)")
                    .foregroundStyle(Color.xBad)
                    .font(.system(size: 14))
                Button("Retry GitHub login") { startGitHubLogin() }
            case .done:
                Label("Signed in with GitHub", systemImage: "checkmark.circle").foregroundStyle(Color.xOk)
            }
        } header: {
            Text("GitHub")
        }
    }

    private func loadOptions() async {
        guard let server, githubEnabled == nil else { return }
        let client = ServerLoginClient(baseURL: server.baseURL)
        let enabled = await client.githubEnabled()
        github = GitHubSignIn(client: client)
        githubEnabled = enabled
        if enabled, startGitHub { startGitHubLogin() }
    }

    private func startGitHubLogin() {
        copied = false
        let id = serverID
        github?.start { session in
            model.servers.setCredential(.githubSession(session), for: id)
            model.signedIn(id)
            dismiss()
        }
    }

    private func copy(_ code: String) {
        UIPasteboard.general.string = code
        copied = true
    }

    private func connectWithToken() {
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let server, !t.isEmpty, tokenState != .checking else { return }
        tokenState = .checking
        Task {
            do {
                _ = try await APIClient(baseURL: server.baseURL, credential: .token(t)).call("projects/list")
                model.servers.setCredential(.token(t), for: serverID)
                model.signedIn(serverID)
                dismiss()
            } catch APIError.unauthorized {
                tokenState = .rejected
            } catch {
                tokenState = .failed(error.localizedDescription)
            }
        }
    }
}
