import SwiftUI

/// S2: every saved server in one list, with its own stack so Add, a server's page and sign-in push
/// inside it and Back returns here (docs/01 §7.5).
struct ServersSheet: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.serversPath) {
            ServersList()
                .serversDestinations(.servers)
        }
    }
}

struct ServersList: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var renaming: ServerRecord?
    @State private var forgetting: ServerRecord?

    var body: some View {
        List {
            Section {
                ForEach(model.servers.servers) { server in
                    row(server)
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            ServerActions.buttons(server, inSwipe: true, rename: { renaming = server }, forget: { forget(server) })
                        }
                        .contextMenu {
                            ServerActions.buttons(server, rename: { renaming = server }, forget: { forget(server) })
                        }
                }
            } footer: {
                TimelineView(.periodic(from: .now, by: 10)) { context in
                    Text("Tap a server to switch to it. Checked \(checkedText(now: context.date)); pull down to check again.")
                }
            }
            FoundNearbySection { service in
                model.push(.add(prefill: service.url.map(ServerAddress.label), bonjourName: service.name), in: .servers)
            }
            Section {} footer: {
                Text("Each server keeps its own sign-in in this \(DeviceNoun.current)'s Keychain.")
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("Servers")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .accessibilityLabel("Close")
            }
            ToolbarItem(placement: .primaryAction) {
                Button { model.push(.add(prefill: nil, bonjourName: nil), in: .servers) } label: { Image(systemName: "plus") }
                    .accessibilityLabel("Add server")
            }
        }
        .refreshable { await model.probeAll() }
        .modifier(ServerActions(renaming: $renaming, forgetting: $forgetting))
        .modifier(CoderSignOutOffer(inServersSheet: true))
        .onAppear {
            model.serverScreenAppeared()
            model.nearby.start()
        }
        .onDisappear {
            model.serverScreenDisappeared()
            model.nearby.stop()
        }
    }

    private func row(_ server: ServerRecord) -> some View {
        let current = server.id == model.servers.currentID
        let status = model.servers.shownStatus(server.id)
        return HStack(spacing: 12) {
            Button {
                model.switchServer(server.id)
                dismiss()
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(XumColor.contentLink)
                        .opacity(current ? 1 : 0)
                        .accessibilityHidden(!current)
                        .accessibilityLabel("Current server")
                    VStack(alignment: .leading, spacing: 3) {
                        Text(server.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                        Text(server.isDemo ? DemoServer.summary : ServerAddress.label(model.servers.url(for: server)))
                            .font(.geistMono(12)).foregroundStyle(XumColor.contentSecondary)
                            .lineLimit(1).truncationMode(.middle)
                        HStack(spacing: 6) {
                            StatusMark(status: status, size: 7)
                            if server.isDemo { DemoChip() }
                            Text(model.statusLine(for: server.id))
                        }
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                    }
                    Spacer(minLength: 8)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(current ? .isSelected : [])
            Button { model.push(.detail(serverID: server.id), in: .servers) } label: {
                Image(systemName: "info.circle").font(.system(size: 20)).foregroundStyle(XumColor.contentLink)
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Details for \(server.name)")
        }
    }

    private func forget(_ server: ServerRecord) {
        if server.isDemo { model.exitDemo() } else { forgetting = server }
    }

    private func checkedText(now: Date) -> String {
        let dates = model.servers.servers.compactMap { model.servers.lastChecked[$0.id] }
        guard let last = dates.max() else { return "just now" }
        return RelativeTime.ago(last, now: now)
    }
}
