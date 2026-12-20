import SwiftUI

/// S7: who can reach this server: this device's sign-in, the other GitHub sessions, the shared
/// token and the network it listens on (docs/01 §7.9).
struct ServerAccessView: View {
    @Environment(AppModel.self) private var model
    let serverID: String

    private enum Load<T> {
        case loading
        case loaded(T)
        case failed(String)
    }

    /// What the Server Access landing waits for at open, each bit independently: the initial
    /// session+network load (its rows join the list above the anchors) and the LAN section (it
    /// exists only once the config load lands with its experiment on). Pull-to-refresh reruns the
    /// loads without flipping either, so a refresh never re-offers.
    private struct AccessLanding: Equatable {
        var loadsLanded = false
        var lanReady = false
    }

    @State private var sessions: Load<[ServerSession]> = .loading
    @State private var network: Load<String?> = .loading
    /// The first session+network load finished; it never flips back.
    @State private var initialLoadsLanded = false
    @State private var revoking: ServerSession?
    @State private var confirmSignOut = false
    @State private var confirmRevokeOthers = false
    @State private var revokingOthers = false
    @State private var actionError: String?

    var body: some View {
        if let server = model.servers.server(serverID) {
            List {
                thisDevice(server)
                otherSessions
                Section {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("One shared token").textStyle(.rowTitle)
                        Text("Devices that use it are not listed and cannot be cut off one by one. Restart the server with a new token to sign them all out.")
                            .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                    .padding(.vertical, 2)
                } header: {
                    Text("Access token")
                }
                networkSection(server)
                if showsLanAccess { LanAccessSection() }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Server Access")
            .navigationBarTitleDisplayMode(.inline)
            .refreshable { await load(server) }
            .task { await load(server) }
            // Either readiness bit can flip after an offer: the session rows load in above the anchors,
            // and the LAN section (and its bind row) joins the List only once the config load
            // lands with its experiment on.
            .settingsLanding(readiness: AccessLanding(loadsLanded: initialLoadsLanded, lanReady: showsLanAccess))
            .confirmationDialog("Sign out \(revoking?.label ?? "")?", isPresented: Binding(
                get: { revoking != nil }, set: { if !$0 { revoking = nil } }
            ), titleVisibility: .visible, presenting: revoking) { session in
                Button("Revoke", role: .destructive) { Task { await revoke(session, server) } }
            }
            .confirmationDialog("Revoke other sessions?", isPresented: $confirmRevokeOthers, titleVisibility: .visible) {
                Button("Revoke", role: .destructive) { Task { await revokeOthers(server) } }
            }
            .confirmationDialog("Sign out of \(server.name)?", isPresented: $confirmSignOut, titleVisibility: .visible) {
                Button("Sign Out", role: .destructive) {
                    Task {
                        let revoked = await model.signOut(serverID)
                        actionError = revoked ? nil : "Signed out on this \(DeviceNoun.current). The session on \(server.name) may still be listed until it expires."
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func thisDevice(_ server: ServerRecord) -> some View {
        Section {
            switch server.credentialKind {
            case .githubSession where model.servers.credential(for: serverID) != nil:
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(currentSession?.label ?? DeviceNoun.current).textStyle(.rowTitle)
                        if let ends = server.sessionEndsAt {
                            Text("GitHub session · ends \(ends.formatted(.dateTime.month(.abbreviated).day()))")
                                .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                        }
                    }
                    Spacer()
                    Button("Sign Out", role: .destructive) { confirmSignOut = true }.buttonStyle(.borderless)
                }
            case .token where model.servers.credential(for: serverID) != nil:
                Text("Access token •••• \(server.credentialHint ?? "")")
            case .none:
                Text("No sign-in required").foregroundStyle(XumColor.contentSecondary)
            default:
                Text("Sign-in needed").foregroundStyle(XumColor.contentSecondary)
            }
            if let actionError {
                Text(actionError).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
        } header: {
            Text("This \(DeviceNoun.current)")
        }
    }

    private var currentSession: ServerSession? {
        if case .loaded(let all) = sessions { return all.first(where: \.isCurrent) }
        return nil
    }

    @ViewBuilder
    private var otherSessions: some View {
        let others: [ServerSession] = if case .loaded(let all) = sessions { all.filter { !$0.isCurrent } } else { [] }
        Section {
            switch sessions {
            case .loading:
                HStack { ProgressView().controlSize(.small); Text("Loading sessions…").foregroundStyle(XumColor.contentSecondary) }
            case .failed(let message):
                Text(message).foregroundStyle(XumColor.destructive)
            case .loaded:
                if others.isEmpty {
                    Text("No other sessions").foregroundStyle(XumColor.contentSecondary)
                }
                ForEach(others) { session in
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(session.label).textStyle(.rowTitle)
                            Text("Last used \(RelativeTime.ago(session.lastUsedAt)) · since \(session.createdAt.formatted(.dateTime.month(.abbreviated).day()))")
                                .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                        }
                        Spacer()
                        Button("Revoke", role: .destructive) { revoking = session }.buttonStyle(.borderless)
                    }
                }
                // Needs a current cookie session: bearer-token auth has none, so it would be a no-op.
                if currentSession != nil, !others.isEmpty {
                    Button(revokingOthers ? "Revoking..." : "Revoke other sessions", role: .destructive) { confirmRevokeOthers = true }
                        .disabled(revokingOthers)
                }
            }
        } header: {
            Text(others.isEmpty ? "Other sessions" : "Other sessions · \(others.count)").settingsAnchor(.serverSessions)
        } footer: {
            Text("Sessions come from GitHub sign-in and end after 30 days. Revoke asks first.")
        }
    }

    private func networkSection(_ server: ServerRecord) -> some View {
        Section {
            switch network {
            case .loading:
                HStack { ProgressView().controlSize(.small); Text("Loading…").foregroundStyle(XumColor.contentSecondary) }
            case .failed(let message):
                Text(message).foregroundStyle(XumColor.destructive)
            case .loaded(let listening):
                LabeledContent("Listening on", value: listening ?? "Unknown")
                    .font(.geistMono(13))
            }
            if let name = server.bonjourName {
                LabeledContent("Name nearby", value: name)
            }
        } header: {
            Text("Network")
        } footer: {
            if !showsLanAccess { Text("Change these in Xum on the computer.") }
        }
    }

    private func load(_ server: ServerRecord) async {
        let client = model.servers.client(for: server)
        do {
            sessions = .loaded(try await client.serverSessions())
        } catch {
            sessions = .failed(error.localizedDescription)
        }
        do {
            network = .loaded(try await client.apiServerStatus().listening)
        } catch {
            network = .failed(error.localizedDescription)
        }
        initialLoadsLanded = true
    }

    /// LAN / VPN access is a setting of the server this device is on, while its experiment is on.
    private var showsLanAccess: Bool {
        serverID == model.servers.currentID && model.serverSettings.experiment(Experiment.configurableBindURL)
    }

    private func revokeOthers(_ server: ServerRecord) async {
        revokingOthers = true
        do {
            try await model.servers.client(for: server).revokeOtherSessions()
            actionError = nil
        } catch {
            actionError = error.localizedDescription
        }
        revokingOthers = false
        await load(server)
    }

    private func revoke(_ session: ServerSession, _ server: ServerRecord) async {
        do {
            let removed = try await model.servers.client(for: server).revokeSession(id: session.id)
            actionError = removed ? nil : "Session not found"
        } catch {
            actionError = error.localizedDescription
        }
        await load(server)
    }
}

/// Server Access for the current server, for the Settings row.
struct CurrentServerAccessView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let id = model.servers.currentID {
            ServerAccessView(serverID: id)
                .task(id: id) { await model.serverSettings.load(serverID: id) }
        }
    }
}
