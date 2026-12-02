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
    @FocusState private var tokenFocused: Bool
    @State private var tokenState: TokenState = .idle
    @State private var githubEnabled: Bool?
    @State private var github: GitHubSignIn?
    @State private var copied = false
    /// The in-app browser covers this sheet, which reads as a disappear: the sign-in must go on.
    @State private var browsing = false

    enum TokenState: Equatable { case idle, checking, rejected, failed(String) }

    private var server: ServerRecord? { model.servers.server(serverID) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text("This server requires authentication. Enter the token provided at startup, or sign in with GitHub when enabled.")
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentSecondary)
                    SectionLabel("Token").padding(.top, 22)
                    tokenSection.padding(.top, 8)
                    if githubEnabled == true, let github {
                        SectionLabel("GitHub").padding(.top, 26)
                        githubSection(github).padding(.top, 8)
                    }
                }
                .padding(.horizontal, XumMetrics.listMargin)
                .padding(.top, 8)
                .padding(.bottom, 16)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(XumColor.surfacePrimary)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(XumColor.contentPrimary)
                    }
                    .accessibilityLabel("Close")
                }
                ToolbarItem(placement: .principal) {
                    Text(server.map { "Sign In to \($0.name)" } ?? "Sign In")
                        .textStyle(.rowTitle, size: 17)
                        .lineLimit(1)
                }
            }
            .task { await loadOptions() }
            .onAppear { browsing = false }
            .onDisappear { if !browsing { github?.cancel() } }
        }
    }

    private var tokenSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            SecureField("Enter auth token", text: $token)
                .textStyle(.code, size: 15)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit(connectWithToken)
                .focused($tokenFocused)
                .padding(.horizontal, XumMetrics.space16)
                .frame(minHeight: 48)
                .card()
                // The field itself is one text line tall: a tap anywhere on its card focuses it.
                .contentShape(Rectangle())
                .onTapGesture { tokenFocused = true }
            switch tokenState {
            case .rejected: errorText("Token rejected")
            case .failed(let m): errorText(m)
            case .idle, .checking: EmptyView()
            }
            Button(action: connectWithToken) {
                ActionLabel(title: "Connect with Token", isLoading: tokenState == .checking)
            }
            .primaryActionStyle(controlSize: .large)
            .disabled(token.trimmingCharacters(in: .whitespaces).isEmpty || tokenState == .checking)
        }
    }

    private func errorText(_ text: String) -> some View {
        Text(text).textStyle(.caption).foregroundStyle(XumColor.destructive)
    }

    @ViewBuilder
    private func githubSection(_ github: GitHubSignIn) -> some View {
        switch github.phase {
        case .idle:
            Button { startGitHubLogin() } label: {
                ActionLabel(title: "Sign In with GitHub", systemImage: "person.badge.key")
            }
            .secondaryActionStyle(controlSize: .large)
        case .starting:
            HStack(spacing: 10) {
                ProgressView()
                Text("Starting GitHub sign-in…").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
            }
            .padding(XumMetrics.space16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        case .waiting(let code):
            waitingCard(code, github: github)
        case .failed(let error):
            ErrorAlertBox(message: "GitHub sign-in failed", detail: error.localizedDescription) {
                Button("Try Again") { startGitHubLogin() }
                    .buttonStyle(.plain)
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentLink)
            }
        case .done:
            Label("Signed in with GitHub", systemImage: "checkmark.circle")
                .textStyle(.rowTitle)
                .foregroundStyle(XumColor.success)
        }
    }

    private func waitingCard(_ code: GitHubDeviceCode, github: GitHubSignIn) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Enter this code on GitHub:").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
            HStack {
                Text(code.userCode)
                    .font(.geistMono(30, weight: .medium, relativeTo: .title))
                    .kerning(3)
                    .foregroundStyle(XumColor.contentPrimary)
                    .textSelection(.enabled)
                    .accessibilityLabel("Code \(code.userCode)")
                Spacer(minLength: 8)
                Button { copy(code.userCode) } label: {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .textStyle(.callout)
                }
                .outlineActionStyle(minHeight: 36)
            }
            Button {
                copy(code.userCode)
                browsing = true
                InAppBrowser.open(code.verificationURL) { openURL($0) }
            } label: {
                ActionLabel(title: "Copy Code & Open GitHub", systemImage: "safari")
            }
            .primaryActionStyle(controlSize: .large)
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("Waiting for authorization…").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                Spacer(minLength: 8)
                Button("Cancel") { github.cancel() }
                    .buttonStyle(.plain)
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentLink)
            }
        }
        .padding(XumMetrics.space16)
        .card()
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
