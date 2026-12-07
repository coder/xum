import SwiftUI

extension AppModel {
    /// A sign-in target with what is known now: a saved server's live address, reason and options.
    func live(_ target: SignInTarget) -> SignInTarget {
        guard let id = target.serverID, var t = signInTarget(id) else { return target }
        t.rejectedToken = target.rejectedToken
        return t
    }

    /// Opens Add Server for a link meant for another server, in the stack the user is in.
    func addOtherServer(_ raw: String, from stack: ServersStack) {
        if stack == .welcome {
            push(.add(prefill: raw, bonjourName: nil), in: .welcome)
        } else {
            openAddServer(prefill: raw)
        }
    }
}

/// The title block of every sign-in screen: "Sign in to devbox" and the address.
private struct SignInHeader: View {
    let title: String
    let address: ServerAddress

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).textStyle(.heading).foregroundStyle(XumColor.contentPrimary)
            HStack(spacing: 6) {
                if address.url.scheme != "https", !address.isProtectedTransport {
                    Image(systemName: "lock.open").font(.system(size: 12)).accessibilityLabel("Not encrypted")
                }
                Text(address.url.absoluteString.hasSuffix("/") ? String(address.url.absoluteString.dropLast()) : address.url.absoluteString)
                    .font(.geistMono(12))
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .foregroundStyle(XumColor.contentSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 8, leading: 4, bottom: 8, trailing: 4))
    }
}

/// S4's card: why a saved server needs a sign-in again (docs/01 §6.5).
struct SignInReasonCard: View {
    let reason: SignInReason
    let kind: CredentialKind?
    let name: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(title, systemImage: "key.fill")
                .textStyle(.rowTitle)
                .foregroundStyle(XumColor.warning)
            Text(text).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }

    private var title: String {
        switch (reason, kind) {
        case (.expired, _): "Your session ended"
        case (.rejected, .githubSession?): "This \(DeviceNoun.current) was signed out"
        case (.rejected, _): "The saved token stopped working"
        case (.noCredential, _): "This \(DeviceNoun.current) has no sign-in for \(name)"
        }
    }

    private var text: String {
        switch (reason, kind) {
        case (.expired, _): "GitHub sessions last 30 days. Sign in again to continue."
        case (.rejected, .githubSession?): "The session was revoked from another device or from the server."
        case (.rejected, _): "\(name) answers, but no longer accepts it. Xum on desktop makes a new token each time it starts. Your workspaces there are untouched."
        case (.noCredential, _): "A restored backup does not carry sign-ins. Sign in again."
        }
    }
}

/// C3 and S4: what the server offers. GitHub and token as two cards, or the token form inline
/// when the server has no GitHub sign-in (docs/01 §6.2).
struct SignInChoiceView: View {
    @Environment(AppModel.self) private var model
    let target: SignInTarget
    let stack: ServersStack
    /// The options were read again after a failed read ("Check again").
    @State private var checkedGitHub: Bool?
    @State private var checking = false

    var body: some View {
        let t = model.live(target)
        let github = checkedGitHub ?? t.offersGitHub
        List {
            SignInHeader(title: "Sign in to \(t.name)", address: t.address)
            if let reason = t.reason {
                Section {
                    SignInReasonCard(reason: reason, kind: t.credentialKind, name: t.name)
                    if let id = t.serverID, let moved = model.servers.movedNearby[id] { MovedLine(moved: moved) }
                }
            }
            if github == true, t.address.mayCarryCredentials {
                Section {
                    choiceCard(title: "GitHub", systemImage: "person.badge.key",
                               text: "This \(DeviceNoun.current) gets its own session on \(t.name). It lasts 30 days and can be revoked without touching your other devices.",
                               button: "Continue with GitHub", primary: true) { model.push(.github(t), in: stack) }
                }
                Section {
                    choiceCard(title: "Access token", systemImage: "key",
                               text: "The token `xum server` prints when it starts. Every device that has it shares the same one.",
                               button: "Enter Token", primary: false) { model.push(.token(t), in: stack) }
                } footer: {
                    Text("\(t.name) offers both. A server without GitHub sign-in shows only the token. A server that asks for no sign-in opens straight away.")
                }
            } else {
                TokenForm(target: t, stack: stack, compact: true)
                Section {
                    if github == nil {
                        Button {
                            Task { await checkAgain(t) }
                        } label: {
                            HStack {
                                Text("Check again for GitHub sign-in")
                                if checking { Spacer(); ProgressView().controlSize(.small) }
                            }
                        }
                        .disabled(checking)
                    } else {
                        Text("\(t.name) does not offer GitHub sign-in.").foregroundStyle(XumColor.contentSecondary)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle(t.name)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func choiceCard(title: String, systemImage: String, text: String, button: String, primary: Bool,
                            action: @escaping () -> Void) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(title, systemImage: systemImage).textStyle(.rowTitle)
            Text(.init(text)).textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Group {
                if primary {
                    Button(action: action) { Text(button).frame(maxWidth: .infinity) }.primaryActionStyle(controlSize: .large)
                } else {
                    Button(action: action) { Text(button).frame(maxWidth: .infinity) }.secondaryActionStyle(controlSize: .large)
                }
            }
            .padding(.top, 4)
        }
        .padding(.vertical, 6)
    }

    private func checkAgain(_ t: SignInTarget) async {
        checking = true
        defer { checking = false }
        if let id = t.serverID {
            await model.servers.refresh(id)
        } else {
            checkedGitHub = await ServerProbe.offersGitHub(at: t.url, transport: APIClient.probeTransport)
        }
    }
}

/// The access token field and its checks, on C5 and inline on S4 (docs/01 §6.4).
struct TokenForm: View {
    @Environment(AppModel.self) private var model
    let target: SignInTarget
    let stack: ServersStack
    /// Inline on the sign-in screen: the short helper line and no explanation card until a rejection.
    var compact = false
    @State private var token = ""
    @State private var rejected = false
    @State private var error: String?
    @State private var verifying = false
    @State private var check = TokenCheck()
    @State private var otherServer: String?
    @State private var scanning = false

    var body: some View {
        Section {
            HStack(spacing: 8) {
                SecureField("Paste the current token", text: $token)
                    .font(.geistMono(14))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textContentType(.password)
                    .submitLabel(.go)
                    .onSubmit(signIn)
                PasteButton(payloadType: String.self) { strings in
                    if let s = strings.first { token = s.trimmingCharacters(in: .whitespacesAndNewlines) }
                }
                .labelStyle(.titleOnly)
                .buttonBorderShape(.capsule)
                .controlSize(.small)
            }
            .onChange(of: token) { _, _ in rejected = false; error = nil }
        } header: {
            Text(compact ? "Access token" : "Token")
        } footer: {
            if rejected {
                Text("Token rejected").foregroundStyle(XumColor.destructive)
            } else if let error {
                Text(error).foregroundStyle(XumColor.destructive)
            } else if compact {
                Text("On the Mac: Xum, Settings, Server access, Connection info.")
            }
        }
        if rejected {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Label("This token is not the current one", systemImage: "exclamationmark.triangle")
                        .textStyle(.rowTitle)
                        .foregroundStyle(XumColor.warning)
                    Text("\(target.name) answered, but it does not accept this token. Xum on desktop makes a new token each time it starts, so an older one stops working.")
                    Text("Copy the current token from the terminal that runs `xum server`, or from Xum on desktop under Settings, Server access, Connection info.")
                }
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary)
                .padding(.vertical, 4)
            }
        }
        Section {
            Button(action: signIn) {
                HStack {
                    Spacer()
                    if verifying { ProgressView().tint(XumColor.contentInvert) } else { Text("Sign In") }
                    Spacer()
                }
            }
            .primaryActionStyle(controlSize: .large)
            .disabled(token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || verifying)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())
            if compact {
                Button("Scan a link instead") { scanning = true }
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
            }
        } footer: {
            if !compact {
                Text("The token is kept in this \(DeviceNoun.current)'s Keychain and never leaves it except to reach \(target.name).")
            }
        }
        .onDisappear {
            check.cancel()
            verifying = false
        }
        .onAppear {
            if let t = target.rejectedToken, token.isEmpty {
                token = t
                // Set after the token so its onChange does not clear it.
                Task { rejected = true }
            }
        }
        .alert("This link is for \(otherServer.flatMap { ServerAddressInput.parse($0)?.candidates.first?.host() } ?? "another server"). Add it as a new server?",
               isPresented: Binding(get: { otherServer != nil }, set: { if !$0 { otherServer = nil } })) {
            Button("Cancel", role: .cancel) {}
            Button("Add Server") { if let raw = otherServer { model.addOtherServer(raw, from: stack) } }
        }
        .fullScreenCover(isPresented: $scanning) {
            ScannerView { token = $0 }
        }
    }

    private func signIn() {
        var secret = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !secret.isEmpty, !verifying else { return }
        // A whole link: its address must be one of this server's.
        if secret.contains("://"), let link = ServerAddressInput.parse(secret) {
            let known = target.serverID.flatMap { model.servers.server($0)?.addresses.map(\.url) } ?? [target.url]
            guard link.candidates.contains(where: known.contains), let t = link.token else {
                otherServer = secret
                return
            }
            secret = t
        }
        guard target.address.mayCarryCredentials else {
            error = GitHubCodeView.plainHTTPOnly
            return
        }
        verifying = true
        let credential = ServerCredential.token(secret)
        check.start(credential, at: target.url, transport: model.signInTransport(target)) { answer in
            verifying = false
            switch answer {
            case .ok:
                error = model.completeSignIn(target, credential: credential)
            case .unauthorized:
                rejected = true
            case .failed:
                error = AddressCheck.noAnswer.message
            case .coder(let e):
                error = e.localizedDescription
            }
        }
    }
}

/// The token form's check of a typed token. Leaving the form cancels it, and a cancelled check
/// saves nothing: a late answer used to save the server and close every server flow, possibly in
/// the middle of another add. Leaving the GitHub code screen ends that flow the same way, and the
/// web aborts its sign-in requests when its modal goes away.
@MainActor
final class TokenCheck {
    private var task: Task<Void, Never>?

    @discardableResult
    func start(_ credential: ServerCredential, at url: URL, transport: HTTPTransport,
               done: @escaping (ServerProbe.AuthAnswer) -> Void) -> Task<Void, Never> {
        task?.cancel()
        let t = Task {
            let answer = await ServerProbe.auth(at: url, credential: credential, transport: transport)
            guard !Task.isCancelled else { return }
            done(answer)
        }
        task = t
        return t
    }

    func cancel() {
        task?.cancel()
        task = nil
    }
}

/// C5: the token form on its own screen.
struct TokenSignInView: View {
    @Environment(AppModel.self) private var model
    let target: SignInTarget
    let stack: ServersStack

    var body: some View {
        let t = model.live(target)
        List {
            SignInHeader(title: "Access token for \(t.name)", address: t.address)
            TokenForm(target: t, stack: stack)
        }
        .listStyle(.insetGrouped)
        .navigationTitle(t.name)
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// C4: GitHub's device code, the countdown and the waiting request (docs/01 §6.3). The flow lives
/// on the model so a Duo fold keeps it; leaving this screen cancels it.
struct GitHubCodeView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    let target: SignInTarget
    let stack: ServersStack
    @State private var copied = false

    var body: some View {
        if let flow = model.gitHubFlow(for: target) {
            codeScreen(flow)
        } else {
            // The session would come back in cleartext; the token form says the same.
            Text(Self.plainHTTPOnly)
                .textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                .padding(20)
                .navigationTitle(target.name)
                .navigationBarTitleDisplayMode(.inline)
        }
    }

    static let plainHTTPOnly = "Only a plain HTTP address answers."

    private func codeScreen(_ flow: GitHubSignIn) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Enter this code on GitHub").textStyle(.heading).foregroundStyle(XumColor.contentPrimary)
                    Text("GitHub asks for it, then asks you to approve Xum on \(target.name).")
                        .textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                }
                phaseContent(flow)
            }
            .padding(20)
            .frame(maxWidth: 560, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(XumColor.surfacePrimary)
        .navigationTitle(target.name)
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { if flow.phase == .idle { start(flow) } }
        .onChange(of: flow.phase) { _, phase in
            if case .failed(let e) = phase {
                InAppBrowser.close()
                // GitHub sign-in was turned off: the token form instead.
                if e == .notConfigured { replace(with: .token(target)) }
            }
        }
    }

    @ViewBuilder
    private func phaseContent(_ flow: GitHubSignIn) -> some View {
        switch flow.phase {
        case .idle, .starting, .done:
            HStack { Spacer(); ProgressView(); Spacer() }.padding(.vertical, 40)
        case .waiting(let code, let expiresAt):
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let left = Int(expiresAt.timeIntervalSince(context.date).rounded(.up))
                if left > 0 {
                    waiting(code, left: left)
                } else {
                    failure("The code expired.", button: "Get a New Code", flow: flow)
                }
            }
        case .failed(let e):
            failure(e.message(serverName: target.name), button: "Try Again", flow: flow)
        }
    }

    private func waiting(_ code: GitHubDeviceCode, left: Int) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(spacing: 12) {
                Text(code.userCode)
                    .font(.geistMono(34, weight: .medium))
                    .foregroundStyle(XumColor.contentPrimary)
                    .minimumScaleFactor(0.6)
                    .lineLimit(1)
                    .textSelection(.enabled)
                    .accessibilityLabel("Code " + code.userCode.map { $0 == "-" ? "dash" : String($0) }.joined(separator: " "))
                Button(copied ? "Copied" : "Copy Code") { copy(code) }
                    .buttonStyle(.bordered)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 20)
            .card()
            Button {
                copy(code)
                InAppBrowser.open(code.verificationURL) { openURL($0) }
            } label: {
                Text("Copy Code and Open GitHub").frame(maxWidth: .infinity)
            }
            .primaryActionStyle(controlSize: .large)
            Text("GitHub opens inside Xum so this sign-in keeps running. Only the GitHub account that owns \(target.name) can sign in.")
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary)
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Waiting for GitHub authorization…").textStyle(.callout)
                Spacer()
                Text(String(format: "%d:%02d", left / 60, left % 60))
                    .font(.geistMono(14))
                    .monospacedDigit()
                    .accessibilityLabel("\(left / 60) minutes \(left % 60) seconds left")
            }
            .foregroundStyle(XumColor.contentSecondary)
            tokenInstead
        }
    }

    private func failure(_ message: String, button: String, flow: GitHubSignIn) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            Label(message, systemImage: "exclamationmark.triangle")
                .textStyle(.callout)
                .foregroundStyle(XumColor.destructive)
            Button { start(flow) } label: { Text(button).frame(maxWidth: .infinity) }
                .primaryActionStyle(controlSize: .large)
            tokenInstead
        }
    }

    private var tokenInstead: some View {
        Button("Use an access token instead") { replace(with: .token(target)) }
            .frame(maxWidth: .infinity)
    }

    private func copy(_ code: GitHubDeviceCode) {
        UIPasteboard.general.string = code.userCode
        copied = true
    }

    private func start(_ flow: GitHubSignIn) {
        copied = false
        let target = target
        flow.start { [weak model] session in
            guard let model else { return .interrupted }
            return model.completeSignIn(target, credential: .githubSession(session)) == nil ? nil : .keychain
        }
    }

    /// Swaps this screen for another in its stack, so Back still returns to the choice.
    private func replace(with route: ServersRoute) {
        switch stack {
        case .welcome: model.welcomePath = Array(model.welcomePath.dropLast()) + [route]
        case .servers: model.serversPath = Array(model.serversPath.dropLast()) + [route]
        case .signIn: model.signInPath = Array(model.signInPath.dropLast()) + [route]
        case .signInSheet: model.signInSheetPath = Array(model.signInSheetPath.dropLast()) + [route]
        }
    }
}

/// S4 in place of the Workspaces content: the server pill stays so the user can switch away.
struct ServerSignInScreen: View {
    @Environment(AppModel.self) private var model
    let serverID: String

    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.signInPath) {
            Group {
                if let target = model.signInTarget(serverID) {
                    SignInChoiceView(target: target, stack: .signIn)
                }
            }
            .toolbar { ToolbarItem(placement: .topBarLeading) { ServerMenuButton() } }
            .serversDestinations(.signIn)
        }
    }
}

/// Sign-in for one saved server as a sheet (`xum://sheet/signin`).
struct SignInSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let serverID: String

    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.signInSheetPath) {
            Group {
                if let target = model.signInTarget(serverID) {
                    SignInChoiceView(target: target, stack: .signInSheet)
                }
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .serversDestinations(.signInSheet)
        }
    }
}
