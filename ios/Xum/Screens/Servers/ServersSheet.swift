import SwiftUI

/// Switch B: manage saved servers. Current server card, others with Edit / Forget swipe actions,
/// and the two add paths.
struct ServersSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var renaming: ServerRecord?
    @State private var renameText = ""
    @State private var forgettingCurrent = false

    private var others: [ServerRecord] {
        model.servers.servers.filter { $0.id != model.servers.currentID }
    }

    var body: some View {
        NavigationStack {
            List {
                if let current = model.servers.current {
                    Section {
                        CurrentServerCard(server: current)
                            .listRowInsets(EdgeInsets())
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                        // The only way to remove the last server and its Keychain token.
                        Button("Forget This Server", role: .destructive) { forgettingCurrent = true }
                    }
                    .confirmationDialog("Forget \(current.name)?", isPresented: $forgettingCurrent, titleVisibility: .visible) {
                        Button("Forget", role: .destructive) {
                            if others.isEmpty { dismiss() }
                            model.forgetServer(current.id)
                        }
                    } message: {
                        Text("This removes the server and its token from this iPhone. Its workspaces stay on the server.")
                    }
                }
                if !others.isEmpty {
                    Section {
                        ForEach(others) { server in
                            otherRow(server)
                                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                    Button(role: .destructive) {
                                        model.forgetServer(server.id)
                                    } label: {
                                        Label("Forget", systemImage: "trash")
                                    }
                                    Button {
                                        renaming = server
                                        renameText = server.name
                                    } label: {
                                        Label("Edit", systemImage: "pencil")
                                    }
                                }
                        }
                    } header: {
                        SectionLabel("Other servers")
                    }
                }
                Section {
                    addRow("Scan QR Code", systemImage: "qrcode.viewfinder", tinted: true) {
                        model.sheet = .scanner
                    }
                    addRow("Enter Connection Link", systemImage: "link", tinted: false) {
                        model.sheet = .connectLink(prefill: nil)
                    }
                } header: {
                    SectionLabel("Add a server")
                }
                Section {
                    Text("Each server keeps its own token in Keychain. The app follows only the current server: switch to another to see its workspaces and questions.")
                        .font(.system(size: 13))
                        .foregroundStyle(XumColor.contentSecondary)
                        .lineSpacing(2)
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
                    Text("Servers").font(.geist(17, weight: .semibold))
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button { model.sheet = .scanner } label: {
                            Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                        }
                        Button { model.sheet = .connectLink(prefill: nil) } label: {
                            Label("Enter Connection Link", systemImage: "link")
                        }
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 17, weight: .medium))
                            .foregroundStyle(XumColor.contentPrimary)
                    }
                }
            }
            .task { await model.servers.refreshAll() }
            .alert("Rename Server", isPresented: Binding(
                get: { renaming != nil },
                set: { if !$0 { renaming = nil } }
            )) {
                TextField("Name", text: $renameText)
                Button("Cancel", role: .cancel) { renaming = nil }
                Button("Save") {
                    if let r = renaming { model.servers.rename(r.id, to: renameText) }
                    renaming = nil
                }
            }
        }
    }

    private func otherRow(_ server: ServerRecord) -> some View {
        Button {
            model.switchServer(server.id)
        } label: {
            HStack(spacing: 12) {
                RoundedRectangle(cornerRadius: 8)
                    .fill(XumColor.surfaceTertiary)
                    .frame(width: 30, height: 30)
                    .overlay(Image(systemName: "desktopcomputer").font(.system(size: 13)).foregroundStyle(XumColor.contentPrimary))
                VStack(alignment: .leading, spacing: 2) {
                    Text(server.name).font(.geist(16)).foregroundStyle(XumColor.contentPrimary)
                    Text(server.hostLabel).font(.geistMono(12.5)).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    StatusDot(color: statusColor(server))
                    Text(statusText(server)).font(.geist(13))
                }
                .foregroundStyle(statusColor(server) == XumColor.success ? XumColor.contentSecondary : statusColor(server))
                Image(systemName: "chevron.right").font(.system(size: 12)).foregroundStyle(XumColor.contentSecondary)
            }
            .padding(.vertical, 8)
        }
        .buttonStyle(.plain)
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

    private func addRow(_ title: String, systemImage: String, tinted: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                RoundedRectangle(cornerRadius: 8)
                    .fill(tinted ? XumColor.surfaceInvertPrimary : XumColor.contentSecondary)
                    .frame(width: 30, height: 30)
                    .overlay(Image(systemName: systemImage).font(.system(size: 13)).foregroundStyle(Color.white))
                Text(title).font(.geist(16)).foregroundStyle(XumColor.contentPrimary)
                Spacer()
                Image(systemName: "chevron.right").font(.system(size: 12)).foregroundStyle(XumColor.contentSecondary)
            }
        }
        .buttonStyle(.plain)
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
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Text("CURRENT")
                    .font(XumTextStyle.meta.font)
                    .kerning(0.4)
                    .foregroundStyle(XumColor.contentPrimary)
            }
            Text(version.map { "\(server.hostLabel) · \($0)" } ?? server.hostLabel)
                .font(.geistMono(13))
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
        .padding(18)
        .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: 20))
        .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(XumColor.contentPrimary, lineWidth: 1.5))
    }
}
