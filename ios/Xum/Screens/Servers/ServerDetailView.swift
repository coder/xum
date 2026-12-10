import SwiftUI

/// S3: one server's page: status, addresses, sign-in, version (docs/01 §7.6).
struct ServerDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let serverID: String
    let stack: ServersStack
    @State private var renaming: ServerRecord?
    @State private var forgetting: ServerRecord?
    @State private var confirmSignOut = false
    @State private var signOutNote: String?
    @State private var sessionCount: Int?
    /// GitHub sign-in turned on after the server was added with a token (docs/01 §10).
    @State private var offersGitHub = false

    var body: some View {
        if let server = model.servers.server(serverID) {
            if server.isDemo { demoContent(server) } else { content(server) }
        } else {
            // Forgotten while on screen.
            Color.clear.onAppear { dismiss() }
        }
    }

    /// The demo has no address, sign-in or sessions to manage: what it is, and the way out.
    private func demoContent(_ server: ServerRecord) -> some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    DemoChip()
                    Text("Sample projects, chats and settings that come with the app. Nothing is sent over the network, and what you change here lasts until you exit.")
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentSecondary)
                }
                .padding(.vertical, 4)
            }
            Section {
                Button("Exit demo") { model.exitDemo() }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle(server.name)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func content(_ server: ServerRecord) -> some View {
        let status = model.servers.shownStatus(serverID)
        return List {
            Section { statusCard(server, status) }
            if let link = server.coder { CoderSection(server: server, link: link, status: status) }
            addressesSection(server)
            signInSection(server, status)
            Section("Server") {
                LabeledContent("Version", value: model.servers.status[serverID]?.version ?? server.lastVersion ?? "Unknown")
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle(server.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button { renaming = server } label: { Label("Rename", systemImage: "pencil") }
                    Button { UIPasteboard.general.string = ServerAddress.label(model.servers.url(for: server)) } label: {
                        Label("Copy Address", systemImage: "doc.on.doc")
                    }
                    Button(role: .destructive) { forgetting = server } label: { Label("Forget This Server", systemImage: "trash") }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("More: rename, copy address, forget")
            }
        }
        .modifier(ServerActions(renaming: $renaming, forgetting: $forgetting))
        .confirmationDialog("Sign out of \(server.name)?", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("Sign Out", role: .destructive) {
                Task {
                    let revoked = await model.signOut(serverID)
                    signOutNote = revoked ? nil : "Signed out on this \(DeviceNoun.current). The session on \(server.name) may still be listed until it expires."
                }
            }
        } message: {
            Text("The GitHub session ends on the server and is removed from this \(DeviceNoun.current).")
        }
        .refreshable { await model.servers.refresh(serverID) }
        .task(id: status.isConnected) { await loadServerFacts(server) }
        .onAppear { model.serverScreenAppeared() }
        .onDisappear { model.serverScreenDisappeared() }
    }

    private func statusCard(_ server: ServerRecord, _ status: ServerStatus) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                StatusMark(status: status, size: 10)
                Text(status.label).textStyle(.rowTitle)
            }
            TimelineView(.periodic(from: .now, by: 10)) { context in
                if let line = detailLine(status, now: context.date) {
                    Text(line).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
            }
            if status.isConnected, let counts = model.countsLine(for: serverID) {
                Text(counts).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
            if let moved = model.servers.movedNearby[serverID] {
                MovedLine(moved: moved)
            }
            if case .offline(_, let plain?) = status {
                PlainHTTPOnlyRow(url: plain, serverID: serverID)
            }
            if let signOutNote {
                Text(signOutNote).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
        }
        .padding(.vertical, 4)
    }

    private func detailLine(_ status: ServerStatus, now: Date) -> String? {
        let checked = model.servers.lastChecked[serverID].map { "checked " + RelativeTime.ago($0, now: now) }
        guard case .connected(let ms, let version, _) = status else { return checked.map { $0.prefix(1).uppercased() + $0.dropFirst() } }
        return (["\(ms) ms", version] + [checked].compactMap { $0 }).joined(separator: " · ")
    }

    private func addressesSection(_ server: ServerRecord) -> some View {
        let inUse = model.servers.activeURL[serverID]
        return Section {
            ForEach(server.addresses, id: \.url) { address in
                HStack(spacing: 12) {
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(XumColor.contentLink)
                        .opacity(address.url == inUse ? 1 : 0)
                        .accessibilityLabel("In use")
                        .accessibilityHidden(address.url != inUse)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(address.label).font(.geistMono(13)).lineLimit(1).truncationMode(.middle)
                        Text(address.transportLine).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                    Spacer(minLength: 8)
                    if let ms = model.servers.latency[address.url] {
                        Text("\(ms) ms").textStyle(.caption).foregroundStyle(XumColor.contentSecondary).monospacedDigit()
                    }
                }
                .accessibilityElement(children: .combine)
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    if server.addresses.count > 1 {
                        Button(role: .destructive) {
                            model.servers.removeAddress(address.url, from: serverID)
                            model.addressesChanged(serverID)
                        } label: { Label("Remove", systemImage: "trash") }
                    }
                    if !address.mayCarryCredentials {
                        Button {
                            model.servers.allowPlainHTTP(address.url, for: serverID)
                            model.addressesChanged(serverID)
                        } label: { Label("Allow HTTP", systemImage: "lock.open") }
                    }
                }
            }
            Button { model.push(.addAddress(serverID: serverID), in: stack) } label: {
                Label("Add Address", systemImage: "plus")
            }
        } header: {
            Text("Addresses")
        } footer: {
            Text("Xum uses the first address that answers, so one server works at home and away.")
        }
    }

    @ViewBuilder
    private func signInSection(_ server: ServerRecord, _ status: ServerStatus) -> some View {
        let target = model.signInTarget(serverID)
        Section("Sign-in") {
            if status.signInReason != nil, let target {
                Button { model.push(.signIn(target), in: stack) } label: {
                    Label("Sign In", systemImage: "key")
                }
            }
            switch server.credentialKind {
            case .githubSession where model.servers.credential(for: serverID) != nil:
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("GitHub session").textStyle(.rowTitle)
                        if let ends = server.sessionEndsAt, let created = server.sessionCreatedAt {
                            Text("Ends \(ends.formatted(.dateTime.month(.abbreviated).day())) · signed in \(created.formatted(.dateTime.month(.abbreviated).day()))")
                                .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                        }
                    }
                    Spacer()
                    Button("Sign Out", role: .destructive) { confirmSignOut = true }.buttonStyle(.borderless)
                }
            case .token where model.servers.credential(for: serverID) != nil:
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Access token").textStyle(.rowTitle)
                        Text("•••• \(server.credentialHint ?? "")").font(.geistMono(12)).foregroundStyle(XumColor.contentSecondary)
                    }
                    Spacer()
                    if let target {
                        Button("Replace") { model.push(.token(target), in: stack) }.buttonStyle(.borderless)
                    }
                }
                if offersGitHub || model.servers.offersGitHub[serverID] == true, let target, target.address.mayCarryCredentials {
                    Button { model.push(.github(target), in: stack) } label: { Label("Switch to GitHub", systemImage: "person.badge.key") }
                }
            case .none:
                Text("No sign-in required").foregroundStyle(XumColor.contentSecondary)
            default:
                EmptyView()
            }
            Button { model.push(.access(serverID: serverID), in: stack) } label: {
                LabeledContent("Server Access", value: sessionCount.map { $0 == 1 ? "1 session" : "\($0) sessions" } ?? "")
            }
            .foregroundStyle(XumColor.contentPrimary)
            Button { model.push(.share(serverID: serverID), in: stack) } label: {
                Text("Add on Another Device")
            }
            .foregroundStyle(XumColor.contentPrimary)
        }
    }

    /// Reported addresses and the session count, once the server answers.
    private func loadServerFacts(_ server: ServerRecord) async {
        guard model.servers.status[serverID]?.isConnected == true else { return }
        let client = model.servers.client(for: server)
        // Web: src/browser/features/Settings/Sections/ExperimentsSection.tsx:370 (server.getApiServerStatus).
        if let urls = try? await client.call("server/getApiServerStatus")["networkBaseUrls"]?.array {
            let reported = urls.compactMap { $0.string.flatMap(URL.init(string:)).flatMap { ServerAddress.parse($0.absoluteString) } }
            model.servers.addReported(reported, to: serverID)
        }
        if server.credentialKind == .token {
            offersGitHub = await ServerProbe.offersGitHub(at: model.servers.url(for: server), transport: model.servers.transport(for: server)) == true
        }
        // Web: src/browser/features/Settings/Sections/ServerAccessSection.tsx:99 (serverAuth.listSessions).
        if server.credentialKind == .githubSession, let sessions = try? await client.call("serverAuth/listSessions").array {
            sessionCount = sessions.count
        }
    }
}

/// "Found again nearby on port 51877 (was 51234). The address is updated."
struct MovedLine: View {
    let moved: ServerStore.MovedAddress

    var body: some View {
        if let new = moved.newPort {
            Text("Found again nearby on port \(String(new))\(moved.oldPort.map { " (was \(String($0)))" } ?? ""). The address is updated.")
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentLink)
        }
    }
}

/// Only a plain HTTP address the user has not allowed answers (a server reached over HTTPS before,
/// or one found again nearby on a new port): it stays Offline until the user allows that exact
/// address (docs/01 §10).
struct PlainHTTPOnlyRow: View {
    @Environment(AppModel.self) private var model
    let url: URL
    let serverID: String

    var body: some View {
        HStack {
            Text("Only plain HTTP answers, at \(ServerAddress.label(url)). Allow it to sign in there?")
                .textStyle(.caption).foregroundStyle(XumColor.warning)
            Spacer()
            Button("Allow") {
                model.servers.allowPlainHTTP(url, for: serverID)
                model.addressesChanged(serverID)
            }
            .buttonStyle(.bordered)
        }
    }
}

/// One more address for a saved server, with the same checks as Add Server.
struct AddAddressView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let serverID: String
    @State private var checker = AddressChecker()
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                AddressField(checker: checker)
            } footer: {
                AddressHelp(checker: checker)
            }
            if let found = checker.found {
                Section { LabeledContent("Server", value: found.serverLine) }
                if checker.needsPlainHTTPConsent { PlainHTTPConsent(checker: checker) }
            }
            if let error {
                Text(error).foregroundStyle(XumColor.destructive)
            }
        }
        .navigationTitle("Add Address")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Add") { add() }.disabled(!checker.canContinue)
            }
        }
    }

    private func add() {
        guard let found = checker.found else { return }
        let address = ServerAddress(url: found.url, source: .user, allowsPlainHTTP: checker.needsPlainHTTPConsent && checker.allowPlainHTTP)
        guard model.servers.addAddress(address, to: serverID) else {
            error = "Another saved server uses this address."
            return
        }
        model.addressesChanged(serverID)
        dismiss()
    }
}
