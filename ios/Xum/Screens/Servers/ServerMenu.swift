import SwiftUI

/// S1: the leading toolbar item on Workspaces, Inbox and Settings. A system menu of the saved
/// servers, then Add Server and Manage Servers (docs/01 §7.4).
struct ServerMenuButton: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Menu {
            // Toggles, not an inline Picker: a menu Picker drops each row's subtitle.
            Section {
                ForEach(model.servers.servers) { server in
                    Toggle(isOn: isCurrent(server.id)) {
                        Text(server.name)
                        Text(subtitle(server))
                        StatusMarkImage(status: model.servers.shownStatus(server.id))
                    }
                }
            }
            Section {
                if !model.inDemo {
                    // The web's title bar chart button; the demo fixture has no analytics routes.
                    Button { model.openAnalytics() } label: { Label("Analytics", systemImage: "chart.bar") }
                }
                Button { model.openAddServer() } label: { Label("Add Server", systemImage: "plus") }
                Button { model.openServers() } label: { Label("Manage Servers", systemImage: "server.rack") }
                if model.inDemo {
                    Button { model.exitDemo() } label: { Label("Exit demo", systemImage: "rectangle.portrait.and.arrow.right") }
                }
            }
        } label: {
            Image("AppMark")
                .resizable()
                .scaledToFit()
                .frame(width: XumMetrics.space40, height: XumMetrics.space40)
                .foregroundStyle(XumColor.contentPrimary)
        }
        .accessibilityLabel("Server: \(currentName), \(currentStatus.shortLabel.lowercased()). Switch server")
    }

    private func isCurrent(_ id: String) -> Binding<Bool> {
        Binding(get: { model.servers.currentID == id }, set: { if $0 { model.switchServer(id) } })
    }

    /// Names are not unique: the host goes under a colliding name (docs/01 §10).
    private func subtitle(_ server: ServerRecord) -> String {
        let line = model.menuLine(for: server.id)
        let collides = model.servers.servers.contains { $0.id != server.id && $0.name == server.name }
        return collides ? "\(server.hostLabel) · \(line)" : line
    }

    private var currentServer: ServerRecord? { model.servers.current ?? model.servers.servers.first }
    private var currentName: String { currentServer?.name ?? "Servers" }
    private var currentStatus: ServerStatus { currentServer.map { model.servers.shownStatus($0.id) } ?? .checking }
}

/// Menus render only text and images, so the trailing mark is an SF Symbol per state.
struct StatusMarkImage: View {
    let status: ServerStatus

    var body: some View {
        switch status {
        case .checking: Image(systemName: "ellipsis.circle")
        case .connected(_, _, let degraded): Image(systemName: "circle.fill").foregroundStyle(degraded ? XumColor.warning : XumColor.success)
        case .signInNeeded, .coderSignInNeeded: Image(systemName: "key.fill").foregroundStyle(XumColor.warning)
        case .offline: Image(systemName: "circle").foregroundStyle(XumColor.destructive)
        case .workspaceStopped: Image(systemName: "stop.circle").foregroundStyle(XumColor.warning)
        case .workspaceStarting: Image(systemName: "hourglass.circle").foregroundStyle(XumColor.warning)
        }
    }
}
