import SwiftUI

/// S7: who can reach this server: this device's sign-in, the other GitHub sessions, the shared
/// token and the network it listens on (docs/01 §7.9).
struct ServerAccessView: View {
    @Environment(AppModel.self) private var model
    let serverID: String

    struct Session: Identifiable, Equatable {
        var id: String
        var label: String
        var createdAt: Date
        var lastUsedAt: Date
        var isCurrent: Bool
    }

    enum Load<T: Equatable>: Equatable {
        case loading
        case loaded(T)
        case failed(String)
    }

    struct Network: Equatable {
        var listening: String?
    }

    /// What the Server Access landing waits for at open, each bit independently: the initial
    /// session+network load (its rows join the list above the anchors) and the LAN section (it
    /// exists only once the config load lands with its experiment on). Pull-to-refresh reruns the
    /// loads without flipping either, so a refresh never re-offers.
    private struct AccessLanding: Equatable {
        var loadsLanded = false
        var lanReady = false
    }

    @State private var sessions: Load<[Session]> = .loading
    @State private var network: Load<Network> = .loading
    /// The first session+network load finished; it never flips back.
    @State private var initialLoadsLanded = false
    @State private var revoking: Session?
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

    private var currentSession: Session? {
        if case .loaded(let all) = sessions { return all.first(where: \.isCurrent) }
        return nil
    }

    @ViewBuilder
    private var otherSessions: some View {
        let others: [Session] = if case .loaded(let all) = sessions { all.filter { !$0.isCurrent } } else { [] }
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
            case .loaded(let n):
                LabeledContent("Listening on", value: n.listening ?? "Unknown")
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
        // Web: src/browser/features/Settings/Sections/ServerAccessSection.tsx:99 (serverAuth.listSessions).
        do {
            let rows = try await client.call("serverAuth/listSessions").array ?? []
            sessions = .loaded(rows.compactMap { r in
                guard let id = r["id"]?.string else { return nil }
                return Session(id: id, label: r["label"]?.string ?? "Session",
                               createdAt: Date(timeIntervalSince1970: (r["createdAtMs"]?.double ?? 0) / 1000),
                               lastUsedAt: Date(timeIntervalSince1970: (r["lastUsedAtMs"]?.double ?? 0) / 1000),
                               isCurrent: r["isCurrent"]?.bool == true)
            })
        } catch {
            sessions = .failed(error.localizedDescription)
        }
        // Web: src/browser/features/Settings/Sections/ExperimentsSection.tsx:370 (server.getApiServerStatus).
        do {
            let s = try await client.call("server/getApiServerStatus")
            let host = s["bindHost"]?.string
            let port = s["port"]?.int.map(String.init)
            network = .loaded(Network(listening: host.map { h in port.map { "\(h):\($0)" } ?? h }))
        } catch {
            network = .failed(error.localizedDescription)
        }
        initialLoadsLanded = true
    }

    /// LAN / VPN access is a setting of the server this device is on, while its experiment is on.
    private var showsLanAccess: Bool {
        serverID == model.servers.currentID && model.serverSettings.loadedServerID == serverID
            && model.serverSettings.experiment(Experiment.configurableBindURL)
    }

    private func revokeOthers(_ server: ServerRecord) async {
        // Web: src/browser/features/Settings/Sections/ServerAccessSection.tsx:155 (serverAuth.revokeOtherSessions).
        revokingOthers = true
        do {
            _ = try await model.servers.client(for: server).call("serverAuth/revokeOtherSessions")
            actionError = nil
        } catch {
            actionError = error.localizedDescription
        }
        revokingOthers = false
        await load(server)
    }

    private func revoke(_ session: Session, _ server: ServerRecord) async {
        // Web: src/browser/features/Settings/Sections/ServerAccessSection.tsx:126 (serverAuth.revokeSession).
        do {
            let r = try await model.servers.client(for: server).call("serverAuth/revokeSession", ["sessionId": .string(session.id)])
            actionError = r["removed"]?.bool == false ? "Session not found" : nil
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
