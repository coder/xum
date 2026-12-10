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
            let servers = model.servers
            let f = ConnectCoderModel(start: start, accounts: servers.coderAccounts, deployment: deployment,
                                      probe: { await servers.answersAsXum($0) }, noRedirect: servers.noRedirectTransport)
            flow = f
            if deployment != nil { Task { if await f.continueWithDeployment() { await signedIn(f) } } }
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
                        .onSubmit { Task { if await flow.continueWithDeployment() { await signedIn(flow) } } }
                } header: {
                    Text("Coder deployment")
                } footer: {
                    Text("The address you open Coder at. Xum signs in to it, then lists your workspaces, their apps and their ports.")
                }
                plainHTTPConsent(flow)
                if case .new = start { pasteSection(flow) }
            case .confirm(let found):
                Section {
                    Text("Sign in to \(ServerAddress.label(found))?").textStyle(.rowTitle)
                    Text("The pasted URL belongs to this Coder deployment. Sign in only if it is one you use.")
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                }
                plainHTTPConsent(flow)
                Section {
                    Button("Use Another Deployment") { flow.useAnotherDeployment() }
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
            if flow.step == .deployment || { if case .confirm = flow.step { true } else { false } }() {
                Button { Task { if await flow.continueWithDeployment() { await signedIn(flow) } } } label: {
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
    private func plainHTTPConsent(_ flow: ConnectCoderModel) -> some View {
        @Bindable var flow = flow
        if flow.needsPlainHTTPConsent {
            Section {
                Label("This address uses plain HTTP", systemImage: "lock.open")
                    .foregroundStyle(XumColor.warning)
                Toggle("Connect over plain HTTP", isOn: $flow.allowPlainHTTP)
            } footer: {
                Text("Anyone on the network path can read your Coder and Xum sign-ins and use them.")
            }
        }
    }

    @ViewBuilder
    private func pasteSection(_ flow: ConnectCoderModel) -> some View {
        @Bindable var flow = flow
        Section {
            TextField("https://8080--main--dev--you.apps.example.com", text: $flow.pasteText)
                .keyboardType(.URL)
                .textContentType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .onSubmit { Task { await paste(flow) } }
            Button {
                Task { await paste(flow) }
            } label: {
                HStack {
                    if flow.busy, flow.pasted != nil { ProgressView() }
                    Text("Connect to This URL")
                }
            }
            .disabled(flow.parsedPaste == nil || flow.busy)
        } header: {
            Text("Or paste a workspace URL")
        } footer: {
            Text("An app or port address from the Coder dashboard. Add ?token= with the Xum server token to sign in to Xum too.")
        }
    }

    private func paste(_ flow: ConnectCoderModel) async {
        if await flow.continueWithPaste() { await finishPasted(flow) }
    }

    private func finishPasted(_ flow: ConnectCoderModel) async {
        guard let picked = await flow.resolvePasted() else { return }
        flow.error = model.finishCoderAdd(link: picked.link, token: picked.token, name: picked.name)?.localizedDescription
    }

    @ViewBuilder
    private func workspaceSections(_ flow: ConnectCoderModel) -> some View {
        let pinned = Set(flow.xumFound.map(\.id))
        if !flow.xumFound.isEmpty {
            Section {
                ForEach(flow.xumFound) { c in
                    candidateRow(flow, c, title: c.workspace.name, subtitle: targetLabel(c))
                }
            } header: {
                Text("Xum found")
            } footer: {
                Text("These answered as a Xum server. You can still pick anything below.")
            }
        }
        if flow.groups.isEmpty {
            Section {
                Text("No workspaces").textStyle(.rowTitle)
                Text("Create a workspace in Coder, then reload.").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
        }
        ForEach(flow.groups) { g in
            Section {
                groupRows(flow, g, pinned: pinned)
            } header: {
                Text(groupTitle(g))
            }
        }
    }

    @ViewBuilder
    private func groupRows(_ flow: ConnectCoderModel, _ g: CoderAgentGroup, pinned: Set<String>) -> some View {
        @Bindable var flow = flow
        if g.agent == nil {
            HStack {
                Text("Start it to see its apps and ports.").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                Spacer()
                if flow.startingWorkspace == g.workspace.id {
                    ProgressView()
                } else {
                    Button("Start") { Task { await flow.startWorkspace(g.workspace) } }
                        .disabled(flow.startingWorkspace != nil)
                }
            }
        }
        ForEach(g.apps.filter { !pinned.contains($0.id) }) { c in
            candidateRow(flow, c, title: targetLabel(c), subtitle: appSubtitle(c))
        }
        if g.agent != nil {
            if !flow.portsAvailable {
                Text(CoderSignInError.portsNeedWildcardReason).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            } else {
                ForEach(g.ports.filter { !pinned.contains($0.id) }) { c in
                    let picked = flow.withScheme(c, in: g)
                    candidateRow(flow, picked, title: targetLabel(picked), subtitle: portSubtitle(picked))
                }
                Toggle("Coder Talks HTTPS to Ports", isOn: Binding(
                    get: { flow.httpsPorts.contains(g.id) },
                    set: { if $0 { flow.httpsPorts.insert(g.id) } else { flow.httpsPorts.remove(g.id) } }))
                portEntry(flow, g)
            }
        }
    }

    @ViewBuilder
    private func portEntry(_ flow: ConnectCoderModel, _ g: CoderAgentGroup) -> some View {
        let typed = flow.typedPort(in: g)
        HStack {
            TextField("Other port", text: Binding(get: { flow.portText[g.id] ?? "" }, set: { flow.portText[g.id] = $0 }))
                .keyboardType(.numberPad)
            if case .success(let c) = typed, flow.connecting == c.id {
                ProgressView()
            } else {
                Button("Connect") {
                    guard case .success(let c) = typed else { return }
                    Task { await connect(flow, c) }
                }
                .disabled({ if case .success = typed { false } else { true } }() || flow.connecting != nil)
            }
        }
        if case .failure(let e) = typed {
            Text(e.localizedDescription)
                .textStyle(.caption)
                .foregroundStyle(XumColor.destructive)
        }
    }

    private func candidateRow(_ flow: ConnectCoderModel, _ c: CoderCandidate, title: String, subtitle: String) -> some View {
        Button {
            Task { await connect(flow, c) }
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                    if !subtitle.isEmpty {
                        Text(subtitle).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                }
                Spacer()
                if flow.connecting == c.id { ProgressView() } else {
                    Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(XumColor.contentSecondary)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(flow.connecting != nil)
    }

    private func connect(_ flow: ConnectCoderModel, _ c: CoderCandidate) async {
        guard let picked = await flow.link(for: c) else { return }
        flow.error = model.finishCoderAdd(link: picked.link, token: picked.token, name: c.workspace.name)?.localizedDescription
    }

    private func groupTitle(_ g: CoderAgentGroup) -> String {
        var parts = [g.workspace.name]
        if g.workspace.agents.count > 1, let agent = g.agent { parts.append(agent.name) }
        parts.append(g.workspace.stateLabel)
        return parts.joined(separator: " · ")
    }

    private func targetLabel(_ c: CoderCandidate) -> String {
        switch c.target {
        case .app(let app): app.displayName.isEmpty ? app.slug : app.displayName
        case .port(let port, _): port.https ? "Port \(port.number) (HTTPS)" : "Port \(port.number)"
        }
    }

    private func appSubtitle(_ c: CoderCandidate) -> String {
        guard case .app(let app) = c.target else { return "" }
        return app.displayName.isEmpty || app.displayName == app.slug ? "" : app.slug
    }

    private func portSubtitle(_ c: CoderCandidate) -> String {
        guard case .port(_, let process) = c.target else { return "" }
        return process
    }

    private func signedIn(_ flow: ConnectCoderModel) async {
        if case .reauth(let id) = start {
            model.coderSignedIn(id)
        } else if flow.pasted != nil {
            await finishPasted(flow)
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
