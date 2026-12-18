import SwiftUI

/// S1: the leading toolbar item on Workspaces, Inbox and Settings. A system menu of the saved
/// servers, then Add Server and Manage Servers (docs/01 §7.4).
struct ServerMenuButton: View {
    @Environment(AppModel.self) private var model
    @Environment(\.topBarRoom) private var barRoom
    @Environment(\.compactSidebar) private var compactSidebar

    enum Trailing { case none, newChat, sidebar }
    var trailing: Trailing = .none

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
            // Short of room the chevron and the side padding go first, so the name keeps more of
            // itself before it truncates.
            ViewThatFits(in: .horizontal) {
                labelRow(chevron: true).padding(.horizontal, 6)
                labelRow(chevron: false).padding(.horizontal, 4)
            }
            .foregroundStyle(XumColor.contentPrimary)
            .frame(maxWidth: labelLimit)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Server: \(currentName), \(currentStatus.shortLabel.lowercased()). Switch server")
        }
        // A bar that has folded its items into "..." keeps them there when an item shrinks;
        // only a new item makes it measure again. The room changes when the Live Activity
        // comes, usually after the bar has been laid out with the old room.
        .id(barRoom)
    }

    private func labelRow(chevron: Bool) -> some View {
        HStack(spacing: chevron ? 8 : 6) {
            StatusMark(status: currentStatus)
            if model.inDemo {
                DemoChip()
            } else {
                Text(currentName)
                    .textStyle(.rowTitle, size: 15)
                    .lineLimit(1)
            }
            if chevron {
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .semibold))
            }
        }
    }

    /// Reserve the toolbar group even before the first measurement. Once iOS moves New Chat
    /// into overflow, shrinking the server label alone doesn't bring it back. The short-window
    /// toolbar needs more room for its outer margins and larger accessibility symbols.
    private var labelLimit: CGFloat? {
        if trailing == .sidebar {
            let reserved: CGFloat = compactSidebar ? 268 : 236
            return max(XumMetrics.space40, (barRoom ?? XumMetrics.sidebarMinWidth) - reserved)
        }
        guard let barRoom else { return nil }
        let taken: CGFloat = 20 + 20 + (trailing == .newChat ? 24 + 48 : 20) + 4
        return max(72, barRoom - taken)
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
