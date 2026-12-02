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
                EmptyStateView("Server removed", systemImage: "server.rack")
            }
        }
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text("Edit Server").textStyle(.rowTitle, size: 17)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: save) {
                    Image(systemName: "checkmark")
                        .font(.system(size: 15, weight: .semibold))
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.circle)
                .tint(XumColor.surfaceInvertPrimary)
                .foregroundStyle(XumColor.contentInvert)
                .disabled(!canSave)
                .accessibilityLabel("Save")
            }
        }
        .onAppear(perform: load)
        .task { await loadOptions() }
        .sheet(item: $signIn) { start in
            SignInSheet(serverID: serverID, startGitHub: start == .github)
        }
    }

    private func form(_ server: ServerRecord) -> some View {
        List {
            Section {
                LabeledContent {
                    TextField("Name", text: $name)
                        .textStyle(.rowTitle, size: 15)
                        .multilineTextAlignment(.trailing)
                } label: {
                    Text("Name").textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentSecondary)
                }
                .surfaceListRow(minHeight: 50)
                TextField("https://host:3000", text: $urlText)
                    .textStyle(.code, size: 14)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .surfaceListRow(minHeight: 50)
            } header: {
                SectionLabel("Server").textCase(nil).padding(.horizontal, -16)
            } footer: {
                if case .failure(.invalid) = urlResult {
                    errorText("Enter a URL such as https://host:3000")
                } else if let saveError {
                    errorText(saveError)
                }
            }
            if needsCleartextConsent {
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        Label("This URL is not encrypted", systemImage: "lock.open")
                            .textStyle(.rowTitle, size: 15)
                            .foregroundStyle(XumColor.warning)
                        Text("Anyone on this network can read the token or session and use it to run commands on the server. Use HTTPS if the server has it.")
                            .textStyle(.caption)
                            .foregroundStyle(XumColor.contentSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                        Toggle(isOn: allowCleartext) {
                            Text("Connect over plain HTTP").textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentPrimary)
                        }
                        .toggleStyle(.xumSwitch)
                    }
                    .padding(.vertical, 4)
                    .surfaceListRow(background: XumColor.warning.opacity(0.08))
                }
            }
            signInSection(server)
            Section {
                Button(role: .destructive) { confirmRemove = true } label: {
                    Text("Remove Server").textStyle(.rowTitle).foregroundStyle(XumColor.destructive)
                }
                .surfaceListRow(minHeight: 50)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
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

    private func errorText(_ text: String) -> some View {
        Text(text).textStyle(.caption).foregroundStyle(XumColor.destructive)
    }

    private func signInSection(_ server: ServerRecord) -> some View {
        let kind = model.servers.credentialKind(for: serverID)
        return Section {
            LabeledContent {
                Group {
                    switch kind {
                    case .githubSession: Text("With GitHub").textStyle(.rowTitle, size: 15)
                    case .token: Text("Token ••••\(server.tokenLast4)").textStyle(.code, size: 14)
                    case .none: Text("None").textStyle(.rowTitle, size: 15)
                    }
                }
                .foregroundStyle(XumColor.contentSecondary)
            } label: {
                Text("Signed in").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
            }
            .surfaceListRow(minHeight: 50)
            if model.servers.reachability[serverID] == .unauthorized {
                Label(kind == .none ? "The server needs a sign-in." : "The server rejected this sign-in. Sign in again.",
                      systemImage: "exclamationmark.triangle")
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.warning)
                    .surfaceListRow(minHeight: 44)
            }
            actionRow(kind == .token ? "Change Token" : "Use a Token", systemImage: "key") { signIn = .token }
            if githubEnabled {
                actionRow(kind == .githubSession ? "Sign In with GitHub Again" : "Sign In with GitHub", systemImage: "person.badge.key") {
                    signIn = .github
                }
            }
            if kind != .none {
                Button(role: .destructive) { confirmSignOut = true } label: {
                    HStack {
                        Text("Sign Out").textStyle(.rowTitle).foregroundStyle(XumColor.destructive)
                        if signingOut { Spacer(); ProgressView() }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(signingOut)
                .surfaceListRow(minHeight: 50)
            }
        } header: {
            SectionLabel("Sign-in").textCase(nil).padding(.horizontal, -16)
        }
    }

    private func actionRow(_ title: String, systemImage: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                SettingsView.rowLabel(icon: systemImage, title: title)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(XumColor.contentSecondary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .surfaceListRow(minHeight: 50)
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
