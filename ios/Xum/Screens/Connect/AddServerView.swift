import SwiftUI

/// C2: an address checked live; the record is created only once sign-in succeeds (docs/01 §7.2).
struct AddServerView: View {
    @Environment(AppModel.self) private var model
    let stack: ServersStack
    let bonjourName: String?
    @State private var checker: AddressChecker
    @State private var name = ""
    @State private var nameEdited = false
    @State private var error: String?
    @State private var scanning = false

    init(stack: ServersStack, prefill: String?, bonjourName: String?) {
        self.stack = stack
        self.bonjourName = bonjourName
        _checker = State(initialValue: AddressChecker(text: prefill ?? ""))
    }

    private var existing: ServerRecord? {
        guard let found = checker.found else { return nil }
        return model.servers.servers.match(url: found.url, bonjourName: bonjourName)
    }

    var body: some View {
        Form {
            Section {
                AddressField(text: $checker.text, onSubmit: next)
            } header: {
                Text("Address")
            } footer: {
                AddressHelp(checker: checker)
            }
            if let found = checker.found {
                Section {
                    LabeledContent("Server", value: found.serverLine)
                    LabeledContent("Sign-in", value: found.offer.rowLabel)
                    if let existing {
                        LabeledContent("Saved as", value: existing.name)
                    } else {
                        HStack {
                            Text("Name")
                            TextField(checker.input?.suggestedName ?? "Name", text: nameBinding)
                                .multilineTextAlignment(.trailing)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                    }
                }
                if checker.needsPlainHTTPConsent { PlainHTTPConsent(checker: checker) }
                if found.offer == .notRequired {
                    Section {
                        Label("Anyone who can reach this address can run commands on it.", systemImage: "exclamationmark.triangle")
                            .foregroundStyle(XumColor.warning)
                    }
                }
            } else if checker.text.isEmpty {
                FoundNearbySection { service in
                    if let url = service.url { checker.text = ServerAddress.label(url) }
                }
            }
            if let error {
                Section { Text(error).foregroundStyle(XumColor.destructive) }
            }
            if stack != .welcome, checker.text.isEmpty {
                Section {
                    Button { model.push(.coder(.new), in: stack) } label: {
                        Label("Connect with Coder", systemImage: "cloud")
                    }
                } footer: {
                    Text("For a Xum server that runs in a Coder workspace. Sign in to Coder and pick the workspace.")
                }
            }
            // Welcome has its own button; here the demo is offered beside the first empty field.
            if stack != .welcome, checker.text.isEmpty, !model.servers.servers.contains(where: \.isDemo) {
                Section {
                    Button("Try the demo") { model.enterDemo() }
                } footer: {
                    Text("Sample projects and chats that come with the app. No server needed.")
                }
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("Add Server")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { scanning = true } label: { Image(systemName: "qrcode.viewfinder") }
                    .accessibilityLabel("Scan QR Code")
            }
        }
        // Continue stays above the keyboard and the bottom safe area; the form scrolls under it
        // (docs/04 §2).
        .safeAreaInset(edge: .bottom) {
            Button(action: next) {
                Text(existing.map { "Add this address to \($0.name)" } ?? "Continue").frame(maxWidth: .infinity)
            }
            .primaryActionStyle(controlSize: .large)
            .disabled(!checker.canContinue)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(.bar)
        }
        .fullScreenCover(isPresented: $scanning) {
            ScannerView { checker.text = $0 }
        }
        .onChange(of: checker.found?.url) { _, _ in
            if !nameEdited { name = checker.input?.suggestedName ?? "" }
        }
        .onAppear { model.nearby.start() }
        .onDisappear { model.nearby.stop() }
    }

    private var nameBinding: Binding<String> {
        Binding(get: { name }, set: { name = $0; nameEdited = true })
    }

    private func next() {
        guard checker.canContinue, let found = checker.found, let input = checker.input else { return }
        error = nil
        let address = ServerAddress(url: found.url, source: bonjourName == nil ? .user : .bonjour,
                                    allowsPlainHTTP: checker.needsPlainHTTPConsent && checker.allowPlainHTTP)
        let token = input.token
        if let existing {
            model.addToSaved(existing.id, address: address, token: found.tokenAccepted == true ? token : nil, bonjourName: bonjourName)
            return
        }
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        let finalName = trimmed.isEmpty ? input.suggestedName : trimmed
        if found.offer == .notRequired {
            error = model.finishAdd(address: address, name: finalName, version: found.version, credential: nil, bonjourName: bonjourName)?.localizedDescription
        } else if let token, found.tokenAccepted == true {
            error = model.finishAdd(address: address, name: finalName, version: found.version, credential: .token(token),
                                    bonjourName: bonjourName)?.localizedDescription
        } else {
            let rejected = found.tokenAccepted == false ? token : nil
            let target = SignInTarget(name: finalName, address: address, version: found.version, serverID: nil, bonjourName: bonjourName,
                                      offersGitHub: found.offer == .gitHubOrToken, reason: nil, rejectedToken: rejected, credentialKind: nil)
            model.push(rejected != nil ? .token(target) : .signIn(target), in: stack)
        }
    }
}
