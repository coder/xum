import SwiftUI

/// Edit one saved server: name, URL, how this iPhone signs in, and removal.
struct EditServerView: View {
    let serverID: String

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var urlText = ""
    @State private var loaded = false
    /// The address the user accepted plain HTTP for: editing it to another needs its own consent.
    @State private var cleartextAllowedFor: URL?
    @State private var githubEnabled = false
    @State private var signIn: SignInStart?
    @State private var confirmSignOut = false
    @State private var confirmRemove = false
    @State private var signingOut = false
    @State private var saveError: String?

    enum SignInStart: String, Identifiable {
        case token, github
        var id: String { rawValue }
    }

    private var server: ServerRecord? { model.servers.server(serverID) }

    /// An unchanged URL keeps its earlier transport decision; a changed one is checked again.
    private var urlResult: Result<URL, ServerAddressError> {
        if let server, ServerAddress.parse(urlText) == server.baseURL { return .success(server.baseURL) }
        return ServerAddress.validate(urlText, allowCleartext: cleartextAllowedFor != nil && cleartextAllowedFor == ServerAddress.parse(urlText))
    }

    private var needsCleartextConsent: Bool {
        guard let server, let url = ServerAddress.parse(urlText), url != server.baseURL else { return false }
        return !ServerAddress.isProtected(url)
    }

    private var allowCleartext: Binding<Bool> {
        let target = ServerAddress.parse(urlText)
        return Binding(get: { target != nil && cleartextAllowedFor == target },
                       set: { cleartextAllowedFor = $0 ? target : nil })
    }

    private var canSave: Bool {
        guard let server, case .success(let url) = urlResult else { return false }
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        return !trimmed.isEmpty && (trimmed != server.name || url != server.baseURL)
    }

    var body: some View {
        Group {
            if let server {
                form(server)
            } else {
                ContentUnavailableView("Server removed", systemImage: "server.rack")
            }
        }
        .navigationTitle("Edit Server")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Save", action: save).disabled(!canSave)
            }
        }
        .onAppear(perform: load)
        .task { await loadOptions() }
        .sheet(item: $signIn) { start in
            SignInSheet(serverID: serverID, startGitHub: start == .github)
        }
    }

    private func form(_ server: ServerRecord) -> some View {
        Form {
            Section {
                LabeledContent("Name") {
                    TextField("Name", text: $name).multilineTextAlignment(.trailing)
                }
                TextField("https://host:3000", text: $urlText)
                    .font(.xMono(14))
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } header: {
                Text("Server")
            } footer: {
                if case .failure(.invalid) = urlResult {
                    Text("Enter a URL such as https://host:3000").foregroundStyle(Color.xBad)
                } else if let saveError {
                    Text(saveError).foregroundStyle(Color.xBad)
                }
            }
            if needsCleartextConsent {
                Section {
                    Toggle("Connect over plain HTTP", isOn: allowCleartext).tint(Color.xWarn)
                } header: {
                    Label("This URL is not encrypted", systemImage: "lock.open").foregroundStyle(Color.xWarn)
                } footer: {
                    Text("Anyone on this network can read the token or session and use it to run commands on the server. Use HTTPS, or turn on Tailscale on this iPhone for a Tailscale address.")
                }
            }
            signInSection(server)
            Section {
                Button("Remove Server", role: .destructive) { confirmRemove = true }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Color.xBg2)
        .confirmationDialog("Sign out of \(server.name)?", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("Sign Out", role: .destructive) {
                signingOut = true
                Task {
                    await model.signOut(serverID)
                    signingOut = false
                }
            }
        } message: {
            Text(model.servers.credentialKind(for: serverID) == .githubSession
                 ? "The GitHub session ends on the server and is removed from this iPhone."
                 : "The token is removed from this iPhone. It stays valid on the server.")
        }
        .confirmationDialog("Remove \(server.name)?", isPresented: $confirmRemove, titleVisibility: .visible) {
            Button("Remove", role: .destructive) {
                dismiss()
                model.removeServer(serverID)
            }
        } message: {
            Text("This removes the server and its sign-in from this iPhone. Its workspaces stay on the server.")
        }
    }

    private func signInSection(_ server: ServerRecord) -> some View {
        let kind = model.servers.credentialKind(for: serverID)
        return Section {
            LabeledContent("Signed in") {
                switch kind {
                case .githubSession: Text("With GitHub")
                case .token: Text("Token ••••\(server.tokenLast4)").font(.xMono(14))
                case .none: Text("None")
                }
            }
            if model.servers.reachability[serverID] == .unauthorized {
                Label(kind == .none ? "The server needs a sign-in." : "The server rejected this sign-in. Sign in again.",
                      systemImage: "exclamationmark.triangle")
                    .font(.system(size: 14))
                    .foregroundStyle(Color.xWarn)
            }
            Button(kind == .token ? "Change Token" : "Use a Token") { signIn = .token }
            if githubEnabled {
                Button(kind == .githubSession ? "Sign In with GitHub Again" : "Sign In with GitHub") { signIn = .github }
            }
            if kind != .none {
                Button(role: .destructive) { confirmSignOut = true } label: {
                    HStack {
                        Text("Sign Out")
                        if signingOut { Spacer(); ProgressView() }
                    }
                }
                .disabled(signingOut)
            }
        } header: {
            Text("Sign-in")
        }
    }

    private func load() {
        guard !loaded, let server else { return }
        loaded = true
        name = server.name
        urlText = server.baseURL.absoluteString
    }

    private func loadOptions() async {
        guard let server else { return }
        githubEnabled = await ServerLoginClient(baseURL: server.baseURL).githubEnabled()
    }

    private func save() {
        guard canSave, case .success(let url) = urlResult else { return }
        do {
            try model.updateServer(serverID, name: name.trimmingCharacters(in: .whitespaces), baseURL: url)
            dismiss()
        } catch {
            saveError = "Another saved server already uses this URL."
        }
    }
}
