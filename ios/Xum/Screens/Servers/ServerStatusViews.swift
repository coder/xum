import SwiftUI

extension ServerStore {
    /// A server not probed yet reads Checking (docs/01 §2).
    func shownStatus(_ id: String) -> ServerStatus { status[id] ?? .checking }
}

extension AppModel {
    /// Agent counts, only for the current server: the app holds no list for the others (decision #2).
    func countsLine(for id: String) -> String? {
        guard id == servers.currentID, let list, list.loaded else { return nil }
        var parts: [String] = []
        if list.runningCount > 0 { parts.append("\(list.runningCount) running") }
        if list.waitingCount > 0 { parts.append("\(list.waitingCount) waiting on you") }
        return parts.isEmpty ? "nothing running" : parts.joined(separator: " · ")
    }

    /// Servers list row: "Connected · 38 ms · 2 running".
    func statusLine(for id: String) -> String {
        let status = servers.shownStatus(id)
        guard case .connected(let ms, _, _) = status else { return status.label }
        // The demo has no connection to time: its line is what runs, beside its name.
        if servers.server(id)?.isDemo == true { return countsLine(for: id) ?? DemoServer.summary }
        return ([status.label, "\(ms) ms"] + [countsLine(for: id)].compactMap { $0 }).joined(separator: " · ")
    }

    /// Server menu subtitle: the counts for the current server, else the status label.
    func menuLine(for id: String) -> String {
        let status = servers.shownStatus(id)
        guard status.isConnected, let counts = countsLine(for: id) else { return status.label }
        return counts == "nothing running" && !inDemo ? "\(status.label) · \(counts)" : counts
    }
}

/// The status mark: shape as well as color differs per state (docs/01 §2).
struct StatusMark: View {
    let status: ServerStatus
    var size: CGFloat = 8

    var body: some View {
        Group {
            switch status {
            case .checking, .workspaceStarting:
                ProgressView().controlSize(.mini).frame(width: size + 4, height: size + 4)
            case .connected(_, _, let degraded):
                Circle().fill(degraded ? XumColor.warning : XumColor.success).frame(width: size, height: size)
            case .signInNeeded, .coderSignInNeeded:
                Image(systemName: "key.fill").font(.system(size: size + 3, weight: .semibold)).foregroundStyle(XumColor.warning)
            case .offline:
                Circle().strokeBorder(XumColor.destructive, lineWidth: 1.5).frame(width: size + 1, height: size + 1)
            case .workspaceStopped:
                Image(systemName: "stop.circle").font(.system(size: size + 3, weight: .semibold)).foregroundStyle(XumColor.warning)
            }
        }
        .accessibilityElement()
        .accessibilityLabel(status.shortLabel)
    }
}

extension ServerStatus {
    /// The label without detail, for marks and accessibility.
    var shortLabel: String {
        switch self {
        case .checking: "Checking"
        case .connected(_, _, let degraded): degraded ? "Connected, degraded" : "Connected"
        case .signInNeeded: "Sign-in needed"
        case .offline: "Offline"
        case .coderSignInNeeded: "Coder sign-in needed"
        case .workspaceStopped: "Workspace stopped"
        case .workspaceStarting: "Workspace starting"
        }
    }
}

/// Rename and Forget for one server, the same everywhere (swipe, context menu, More menu).
struct ServerActions: ViewModifier {
    @Environment(AppModel.self) private var model
    @Binding var renaming: ServerRecord?
    @Binding var forgetting: ServerRecord?
    @State private var newName = ""

    func body(content: Content) -> some View {
        content
            .alert("Rename Server", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), presenting: renaming) { server in
                TextField("Name", text: $newName)
                Button("Cancel", role: .cancel) {}
                Button("Save") { model.servers.rename(server.id, to: newName) }
                    .disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            .onChange(of: renaming) { _, s in if let s { newName = s.name } }
            .confirmationDialog("Forget \(forgetting?.name ?? "server")?", isPresented: Binding(
                get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }
            ), titleVisibility: .visible, presenting: forgetting) { server in
                Button("Forget", role: .destructive) {
                    model.removeServer(server.id)
                    forgetting = nil
                }
            } message: { _ in
                Text("This removes the server and its sign-in from this \(DeviceNoun.current). Its workspaces stay on the server.")
            }
    }

    /// Buttons for swipe actions and context menus, in one order.
    @ViewBuilder
    static func buttons(_ server: ServerRecord, inSwipe: Bool = false, rename: @escaping () -> Void, forget: @escaping () -> Void) -> some View {
        if server.isDemo {
            // The demo keeps its name, and leaving it needs no confirmation: `forget` exits.
            Button(action: forget) { Label("Exit demo", systemImage: "rectangle.portrait.and.arrow.right") }
        } else {
            // A swipe has no destructive role: the row stays until Forget is confirmed (see
            // WorkspaceActionButton.inSwipe).
            Button(role: inSwipe ? nil : .destructive, action: forget) { Label("Forget", systemImage: "trash") }
                .tint(inSwipe ? XumColor.destructive : nil)
            Button(action: rename) { Label("Rename", systemImage: "pencil") }
                .tint(XumColor.contentSecondary)
        }
    }
}

/// Every screen the server flows push, for any of their stacks.
struct ServersDestinations: ViewModifier {
    let stack: ServersStack

    func body(content: Content) -> some View {
        content.navigationDestination(for: ServersRoute.self) { route in
            switch route {
            case .add(let prefill, let bonjourName): AddServerView(stack: stack, prefill: prefill, bonjourName: bonjourName)
            case .detail(let id, let updatesOnly): ServerDetailView(serverID: id, stack: stack, updatesOnly: updatesOnly)
            case .access(let id): ServerAccessView(serverID: id)
            case .share(let id): ShareServerView(serverID: id)
            case .addAddress(let id): AddAddressView(serverID: id)
            case .signIn(let target): SignInChoiceView(target: target, stack: stack)
            case .github(let target): GitHubCodeView(target: target, stack: stack)
            case .token(let target): TokenSignInView(target: target, stack: stack)
            case .coder(let start): ConnectCoderView(stack: stack, start: start)
            }
        }
    }
}

extension View {
    func serversDestinations(_ stack: ServersStack) -> some View { modifier(ServersDestinations(stack: stack)) }
}

/// Found nearby rows: advertised servers that are not saved (docs/01 §9).
struct FoundNearbySection: View {
    @Environment(AppModel.self) private var model
    let add: (NearbyServers.Service) -> Void

    var body: some View {
        let shown = model.nearby.services.filter { s in
            guard let url = s.url else { return false }
            return model.servers.servers.match(url: url, bonjourName: s.name) == nil
        }
        if !model.nearby.denied, !model.nearby.suspended {
            Section {
                ForEach(shown) { service in
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(service.name).textStyle(.rowTitle)
                            if let url = service.url {
                                Text(ServerAddress.label(url)).font(.geistMono(12)).foregroundStyle(XumColor.contentSecondary)
                            }
                        }
                        Spacer()
                        Button("Add") { add(service) }
                            .buttonStyle(.bordered)
                            .accessibilityLabel("Add \(service.name)")
                    }
                }
            } header: {
                HStack(spacing: 6) {
                    Text("Found nearby")
                    if shown.isEmpty { ProgressView().controlSize(.mini).accessibilityLabel("Looking for servers") }
                }
            }
        }
    }
}
