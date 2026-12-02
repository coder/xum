import SwiftUI

/// Switch B: manage saved servers. Current server card, others with Edit / Remove swipe actions,
/// and the two add paths.
struct ServersSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var editing: String?
    @State private var removing: ServerRecord?
    @State private var signingIn: ServerRecord?

    private var others: [ServerRecord] {
        model.servers.servers.filter { $0.id != model.servers.currentID }
    }

    var body: some View {
        NavigationStack {
            List {
                if let current = model.servers.current {
                    Section {
                        Button { editing = current.id } label: {
                            CurrentServerCard(server: current)
                        }
                        .buttonStyle(.plain)
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .contextMenu { serverActions(current) }
                        if model.servers.reachability[current.id] == .unauthorized {
                            addRow("Sign In to \(current.name)", systemImage: "key") { signingIn = current }
                        }
                        addRow("Edit Server", systemImage: "pencil") { editing = current.id }
                        // The only way to remove the last server and its Keychain credential.
                        Button(role: .destructive) { removing = current } label: {
                            Text("Remove This Server").textStyle(.rowTitle).foregroundStyle(XumColor.destructive)
                        }
                        .surfaceListRow(minHeight: 50)
                    }
                }
                if !others.isEmpty {
                    Section {
                        ForEach(others) { server in
                            otherRow(server)
                                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                    Button(role: .destructive) {
                                        removing = server
                                    } label: {
                                        Label("Remove", systemImage: "trash")
                                    }
                                    Button {
                                        editing = server.id
                                    } label: {
                                        Label("Edit", systemImage: "pencil")
                                    }
                                }
                                .contextMenu { serverActions(server) }
                        }
                    } header: {
                        SectionLabel("Other servers").padding(.horizontal, -16)
                    }
                }
                Section {
                    addRow("Scan QR Code", systemImage: "qrcode.viewfinder") {
                        model.sheet = .scanner
                    }
                    addRow("Enter URL or Connection Link", systemImage: "link") {
                        model.sheet = .connectLink(prefill: nil)
                    }
                } header: {
                    SectionLabel("Add a server").padding(.horizontal, -16)
                }
                Section {
                    Text("Each server keeps its own token or GitHub sign-in in Keychain. The app follows only the current server: switch to another to see its workspaces and questions.")
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(XumColor.surfacePrimary)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(XumColor.contentPrimary)
                    }
                }
                ToolbarItem(placement: .principal) {
                    Text("Servers").textStyle(.rowTitle, size: 17)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button { model.sheet = .scanner } label: {
                            Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                        }
                        Button { model.sheet = .connectLink(prefill: nil) } label: {
                            Label("Enter URL or Connection Link", systemImage: "link")
                        }
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 17, weight: .medium))
                            .foregroundStyle(XumColor.contentPrimary)
                    }
                }
            }
            .task { await model.servers.refreshAll() }
            .navigationDestination(item: $editing) { EditServerView(serverID: $0) }
            .sheet(item: $signingIn) { SignInSheet(serverID: $0.id) }
            .confirmationDialog("Remove \(removing?.name ?? "server")?", isPresented: Binding(
                get: { removing != nil },
                set: { if !$0 { removing = nil } }
            ), titleVisibility: .visible, presenting: removing) { server in
                Button("Remove", role: .destructive) {
                    model.removeServer(server.id)
                    removing = nil
                }
            } message: { _ in
                Text("This removes the server and its sign-in from this iPhone. Its workspaces stay on the server.")
            }
        }
    }

    @ViewBuilder
    private func serverActions(_ server: ServerRecord) -> some View {
        Button { editing = server.id } label: { Label("Edit", systemImage: "pencil") }
        if model.servers.reachability[server.id] == .unauthorized {
            Button { signingIn = server } label: { Label("Sign In", systemImage: "key") }
        }
        Button(role: .destructive) { removing = server } label: { Label("Remove", systemImage: "trash") }
    }

    private func otherRow(_ server: ServerRecord) -> some View {
        Button {
            model.switchServer(server.id)
        } label: {
            HStack(spacing: XumMetrics.space12) {
                LetterTile(server.name)
                VStack(alignment: .leading, spacing: 2) {
                    Text(server.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                    Text(server.hostLabel).textStyle(.code, size: 12.5).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                if model.servers.reachability[server.id] == .unauthorized {
                    Button("Sign In") { signingIn = server }
                        .buttonStyle(.borderless)
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentLink)
                } else {
                    HStack(spacing: 6) {
                        StatusDot(color: statusColor(server))
                        Text(statusText(server)).textStyle(.meta)
                    }
                    .foregroundStyle(statusColor(server) == XumColor.success ? XumColor.contentSecondary : statusColor(server))
                }
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(XumColor.contentSecondary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .surfaceListRow(minHeight: 64)
    }

    private func statusColor(_ server: ServerRecord) -> Color {
        model.servers.dotColor(for: server)
    }

    private func statusText(_ server: ServerRecord) -> String {
        if case .offline(let since) = model.servers.reachability[server.id] {
            return "Offline · \(RelativeTime.short(since))"
        }
        return model.servers.statusLabel(for: server, runningCount: model.list?.runningCount ?? 0)
    }

    private func addRow(_ title: String, systemImage: String, action: @escaping () -> Void) -> some View {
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
}

private struct CurrentServerCard: View {
    @Environment(AppModel.self) private var model
    let server: ServerRecord

    private var reachability: ServerReachability? { model.servers.reachability[server.id] }

    private var version: String? {
        if case .online(_, let v) = reachability { return v }
        return server.lastVersion
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                StatusDot(color: model.servers.dotColor(for: server), size: 10)
                Text(server.name)
                    .textStyle(.heading, size: 20)
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                Spacer(minLength: 8)
                CapsuleBadge("Current")
            }
            Text(version.map { "\(server.hostLabel) · \($0)" } ?? server.hostLabel)
                .textStyle(.code)
                .foregroundStyle(XumColor.contentSecondary)
                .lineLimit(1)
                .truncationMode(.middle)
                .padding(.top, 4)
            HStack(spacing: 8) {
                Chip {
                    HStack(spacing: 5) {
                        Image(systemName: "arrow.triangle.2.circlepath").foregroundStyle(XumColor.contentPrimary)
                        Text("\(model.list?.runningCount ?? 0) running")
                    }
                }
                if let waiting = model.list?.waitingCount, waiting > 0 {
                    Chip { Text("\(waiting) waiting on you").foregroundStyle(XumColor.warning) }
                }
                if case .online(let ms, _) = reachability {
                    Chip { Text("\(ms) ms").foregroundStyle(XumColor.contentSecondary) }
                }
            }
            .padding(.top, 14)
        }
        .padding(XumMetrics.space16)
        .card()
    }
}
