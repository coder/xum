import SwiftUI

extension ServerStore {
    /// Dot colour for the status pill and menu rows: online ok, offline bad, unauthorized warn.
    func dotColor(for server: ServerRecord) -> Color {
        switch reachability[server.id] {
        case .online: XumColor.success
        case .offline: XumColor.destructive
        case .unauthorized: XumColor.warning
        case .checking, .unknown, nil: XumColor.contentSecondary
        }
    }

    /// Row status text: the current server shows live agent count, others Idle / Offline.
    func statusLabel(for server: ServerRecord, runningCount: Int) -> String {
        switch reachability[server.id] {
        case .online:
            server.id == currentID ? "\(runningCount) running" : "Idle"
        case .offline: "Offline"
        case .unauthorized: "Sign in"
        case .checking: "Checking"
        case .unknown, nil: "Idle"
        }
    }
}

/// Switch A: the leading toolbar item on server-backed screens. A server pill that opens
/// the switch menu.
struct ServerMenuButton: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Menu {
            Section("Servers") {
                ForEach(model.servers.servers) { server in
                    Button {
                        model.switchServer(server.id)
                    } label: {
                        HStack(spacing: 12) {
                            Group {
                                if server.id == model.servers.currentID {
                                    Image(systemName: "checkmark")
                                } else {
                                    Image(systemName: "checkmark").hidden()
                                }
                            }
                            .font(.system(size: 13, weight: .semibold))
                            .frame(width: 16)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(server.name)
                                Text(server.hostLabel)
                                    .font(.geistMono(12))
                                    .foregroundStyle(XumColor.contentSecondary)
                            }
                            Spacer(minLength: 12)
                            HStack(spacing: 6) {
                                StatusDot(color: model.servers.dotColor(for: server))
                                Text(model.servers.statusLabel(for: server, runningCount: model.list?.runningCount ?? 0))
                            }
                            .font(.system(size: 13))
                            .foregroundStyle(XumColor.contentSecondary)
                        }
                    }
                }
            }
            Divider()
            if let s = model.servers.current, model.servers.reachability[s.id] == .unauthorized {
                Button { model.sheet = .signIn(serverID: s.id) } label: {
                    Label("Sign In to \(s.name)", systemImage: "key")
                }
            }
            Button { model.sheet = .scanner } label: {
                Label("Scan QR Code", systemImage: "qrcode.viewfinder")
            }
            Button { model.sheet = .connectLink(prefill: nil) } label: {
                Label("Enter URL or Connection Link", systemImage: "link")
            }
            Button { model.sheet = .servers } label: {
                Label("Manage Servers", systemImage: "server.rack")
            }
        } label: {
            HStack(spacing: 8) {
                StatusDot(color: currentDotColor)
                Text(currentName)
                    .textStyle(.rowTitle, size: 15)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .semibold))
            }
            .foregroundStyle(XumColor.contentPrimary)
            .padding(.horizontal, 6)

        }
    }

    private var currentServer: ServerRecord? {
        model.servers.current ?? model.servers.servers.first
    }

    private var currentName: String { currentServer?.name ?? "Servers" }

    private var currentDotColor: Color {
        guard let s = currentServer else { return XumColor.contentSecondary }
        return model.servers.dotColor(for: s)
    }
}
