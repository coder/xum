import SwiftUI

/// "Connect with Coder": reach a Xum server that runs in a Coder workspace through Coder's app
/// proxy. Also signs in to Coder again for a server added this way.
struct ConnectCoderView: View {
    @Environment(AppModel.self) private var model
    let stack: ServersStack
    let start: CoderFlowStart
    @State private var flow: ConnectCoderModel?
    @State private var pasting = false

    var body: some View {
        Group {
            if let flow { content(flow) } else { ProgressView() }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            guard flow == nil else { return }
            var deployment: URL?
            if case .reauth(let id) = start { deployment = model.servers.server(id)?.coder?.deployment }
            let f = ConnectCoderModel(start: start, accounts: model.servers.coderAccounts, deployment: deployment)
            flow = f
            if deployment != nil { Task { await f.continueWithDeployment() } }
        }
    }

    private var title: String {
        if case .reauth = start { "Sign In to Coder" } else { "Connect with Coder" }
    }

    @ViewBuilder
    private func content(_ flow: ConnectCoderModel) -> some View {
        @Bindable var flow = flow
        Form {
            switch flow.step {
            case .deployment:
                Section {
                    TextField("coder.example.com", text: $flow.deploymentText)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onSubmit { Task { await flow.continueWithDeployment() } }
                } header: {
                    Text("Coder deployment")
                } footer: {
                    Text("The address you open Coder at. Xum signs in to it, then lists your workspaces that run a Xum server.")
                }
                if flow.needsPlainHTTPConsent {
                    Section {
                        Label("This address uses plain HTTP", systemImage: "lock.open")
                            .foregroundStyle(XumColor.warning)
                        Toggle("Connect over plain HTTP", isOn: $flow.allowPlainHTTP)
                    } footer: {
                        Text("Anyone on the network path can read your Coder and Xum sign-ins and use them.")
                    }
                }
            case .signIn(let option):
                signInSections(flow, option: option)
            case .workspaces:
                workspaceSections(flow)
            }
            if let error = flow.error {
                Section { Text(error).foregroundStyle(XumColor.destructive) }
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .disabled(flow.busy && flow.step != .deployment)
        .toolbar {
            if flow.step == .workspaces {
                ToolbarItem(placement: .primaryAction) {
                    Button { Task { await flow.loadWorkspaces() } } label: { Image(systemName: "arrow.clockwise") }
                        .accessibilityLabel("Reload workspaces")
                        .keyboardShortcut("r", modifiers: .command)
                }
            }
        }
        .safeAreaInset(edge: .bottom) {
            if flow.step == .deployment {
                Button { Task { await flow.continueWithDeployment() } } label: {
                    HStack {
                        if flow.busy { ProgressView() }
                        Text("Continue")
                    }
                    .frame(maxWidth: .infinity)
                }
                .primaryActionStyle(controlSize: .large)
                .keyboardShortcut(.defaultAction)
                .disabled(!flow.canContinue)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(.bar)
            }
        }
    }

    @ViewBuilder
    private func signInSections(_ flow: ConnectCoderModel, option: CoderSignInOption) -> some View {
        @Bindable var flow = flow
        let label = flow.deployment.map(ServerAddress.label) ?? ""
        if case .oauth(let metadata) = option, !pasting {
            Section {
                Button {
                    Task { if await flow.signInWithBrowser(metadata) { await signedIn(flow) } }
                } label: {
                    HStack {
                        if flow.busy { ProgressView() }
                        Text("Sign In with Coder")
                    }
                    .frame(maxWidth: .infinity)
                }
                .primaryActionStyle(controlSize: .large)
                .keyboardShortcut(.defaultAction)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            } header: {
                Text(label)
            } footer: {
                Text("Coder opens in a browser and asks you to allow Xum to see your workspaces, start them and open their apps.")
            }
            Section {
                Button("Paste a Session Token Instead") { pasting = true }
            }
        } else {
            Section {
                Button("Open Token Page") { flow.openTokenPage() }
                SecureField("Session token", text: $flow.pastedToken)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onSubmit { Task { if await flow.signInWithToken() { await signedIn(flow) } } }
                Button {
                    Task { if await flow.signInWithToken() { await signedIn(flow) } }
                } label: {
                    HStack {
                        if flow.busy { ProgressView() }
                        Text("Sign In")
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(flow.pastedToken.trimmingCharacters(in: .whitespaces).isEmpty || flow.busy)
            } header: {
                Text(label)
            } footer: {
                if case .pasteOnly = option {
                    Text("This deployment does not let apps sign in on their own. Open the token page, sign in, copy the token and paste it here. It works until it expires.")
                } else {
                    Text("Open the token page, sign in, copy the token and paste it here. It works until it expires.")
                }
            }
        }
    }

    @ViewBuilder
    private func workspaceSections(_ flow: ConnectCoderModel) -> some View {
        if flow.xumApps.isEmpty {
            Section {
                Text("No workspace runs Xum").textStyle(.rowTitle)
                Text(flow.otherApps.isEmpty ? "Add the coder/xum module to a template and create a workspace from it."
                    : "Add the coder/xum module to a template and create a workspace from it, or pick another app below.")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
            }
        } else {
            Section("Xum") {
                ForEach(flow.xumApps) { candidateRow(flow, $0) }
            }
        }
        if !flow.otherApps.isEmpty {
            Section {
                ForEach(flow.otherApps) { candidateRow(flow, $0) }
            } header: {
                Text("Other apps")
            } footer: {
                Text("For a template that runs Xum under another app name.")
            }
        }
    }

    private func candidateRow(_ flow: ConnectCoderModel, _ c: CoderCandidate) -> some View {
        Button {
            Task {
                guard let picked = await flow.link(for: c) else { return }
                flow.error = model.finishCoderAdd(link: picked.link, token: picked.token, name: c.workspace.name)?.localizedDescription
            }
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(c.workspace.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                    Text(subtitle(c, flow)).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                Spacer()
                if flow.connecting == c.id { ProgressView() } else {
                    Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(XumColor.contentSecondary)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func subtitle(_ c: CoderCandidate, _ flow: ConnectCoderModel) -> String {
        let agents = Set((flow.xumApps + flow.otherApps).filter { $0.workspace.id == c.workspace.id }.map(\.agent))
        var parts: [String] = [c.workspace.stateLabel]
        if agents.count > 1 { parts.append(c.agent) }
        if !c.app.isXum { parts.append(c.app.displayName.isEmpty ? c.app.slug : c.app.displayName) }
        return parts.joined(separator: " · ")
    }

    private func signedIn(_ flow: ConnectCoderModel) async {
        if case .reauth(let id) = start {
            model.coderSignedIn(id)
        } else {
            await flow.loadWorkspaces()
        }
    }
}

extension CoderWorkspace {
    var stateLabel: String {
        switch state {
        case .running: "Running"
        case .starting: "Starting"
        case .stopping: "Stopping"
        case .stopped: "Stopped"
        case .failed: "Failed"
        case .other: status.capitalized
        }
    }
}
