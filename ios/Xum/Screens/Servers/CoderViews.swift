import SwiftUI

/// What a server reached through Coder needs when Coder, not the server, answered: a Coder
/// sign-in, or its workspace started. A card above the list, or the whole screen before it loads.
struct CoderStatusPanel: View {
    @Environment(AppModel.self) private var model
    let server: ServerRecord
    let status: ServerStatus
    var card = true
    @State private var error: String?

    static func shows(_ status: ServerStatus?) -> Bool {
        switch status {
        case .coderSignInNeeded?, .workspaceStopped?, .workspaceStarting?: true
        default: false
        }
    }

    var body: some View {
        if card {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 8) {
                    StatusMark(status: status, size: 10)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(title).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                        Text(detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                }
                HStack(spacing: 10) { actions }.controlSize(.small)
                if let error { Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive) }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card(stroke: XumColor.borderWarning)
        } else {
            EmptyStateView(title, systemImage: symbol, description: error ?? detail) {
                actions
            }
        }
    }

    private var workspace: String { server.coder?.workspaceName ?? server.name }

    private var title: String {
        switch status {
        case .coderSignInNeeded: "Sign in to Coder"
        case .workspaceStarting: "Starting \(workspace)"
        default: "\(workspace) is stopped"
        }
    }

    private var detail: String {
        let deployment = server.coder.map { ServerAddress.label($0.deployment) } ?? "Coder"
        switch status {
        case .coderSignInNeeded: return "\(server.name) runs in a workspace on \(deployment), which needs you to sign in again."
        case .workspaceStarting: return "\(server.name) answers once the workspace is up and Xum has started in it."
        default: return "\(server.name) runs in this workspace on \(deployment). Start it to reach the server."
        }
    }

    private var symbol: String {
        switch status {
        case .coderSignInNeeded: "key"
        case .workspaceStarting: "hourglass"
        default: "stop.circle"
        }
    }

    @ViewBuilder private var actions: some View {
        switch status {
        case .coderSignInNeeded:
            Button("Sign In to Coder") { model.openCoderSignIn(server.id) }
                .primaryActionStyle(controlSize: card ? .small : .large)
        case .workspaceStopped:
            StartWorkspaceButton(serverID: server.id, error: $error)
                .primaryActionStyle(controlSize: card ? .small : .large)
        default:
            EmptyView()
        }
        if let link = server.coder {
            Button("Open in Coder") { UIApplication.shared.open(link.dashboardURL) }
                .secondaryActionStyle(controlSize: card ? .small : .large)
        }
    }
}

/// Starts the stopped workspace of a server reached through Coder, then waits for Xum in it.
struct StartWorkspaceButton: View {
    @Environment(AppModel.self) private var model
    let serverID: String
    @Binding var error: String?
    @State private var starting = false

    var body: some View {
        Button {
            starting = true
            Task {
                error = await model.startWorkspace(serverID)
                starting = false
            }
        } label: {
            HStack {
                if starting { ProgressView() }
                Text("Start Workspace")
            }
        }
        .disabled(starting)
    }
}

/// The server page's "Via Coder" section: the deployment and workspace, and the Coder actions.
struct CoderSection: View {
    @Environment(AppModel.self) private var model
    let server: ServerRecord
    let link: CoderLink
    let status: ServerStatus
    @State private var confirmSignOut = false
    @State private var startError: String?

    var body: some View {
        let account = model.servers.coderAccounts.account(for: link.deployment)
        Section {
            LabeledContent("Deployment", value: ServerAddress.label(link.deployment))
            LabeledContent("Workspace", value: link.workspaceLabel)
            if let account { LabeledContent("Signed in as", value: account.username) }
            if status == .workspaceStopped {
                StartWorkspaceButton(serverID: server.id, error: $startError)
                if let startError { Text(startError).foregroundStyle(XumColor.destructive) }
            }
            Button { UIApplication.shared.open(link.dashboardURL) } label: {
                Label("Open in Coder", systemImage: "arrow.up.forward.square")
            }
            if account == nil || status == .coderSignInNeeded {
                Button { model.openCoderSignIn(server.id) } label: { Label("Sign In to Coder", systemImage: "key") }
            }
            if account != nil {
                Button("Sign Out of Coder", role: .destructive) { confirmSignOut = true }
            }
        } header: {
            Text("Via Coder")
        } footer: {
            Text("Requests go through Coder's app proxy, which needs this \(DeviceNoun.current) signed in to the deployment.")
        }
        .confirmationDialog("Sign out of \(ServerAddress.label(link.deployment))?", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("Sign Out", role: .destructive) { Task { await model.signOutOfCoder(link.deployment) } }
        } message: {
            Text("Every server reached through this deployment needs a Coder sign-in again.")
        }
    }
}

/// After the last server reached through a deployment is forgotten: sign out of it too?
/// Shown by the Servers sheet while it is open (a server is forgotten there), else by the root.
struct CoderSignOutOffer: ViewModifier {
    @Environment(AppModel.self) private var model
    let inServersSheet: Bool

    func body(content: Content) -> some View {
        content.alert("Sign out of Coder?", isPresented: Binding(get: { model.coderSignOutOffer != nil && inServersSheet == (model.sheet == .servers) },
                                                                 set: { if !$0 { model.coderSignOutOffer = nil } })) {
            Button("Sign Out", role: .destructive) {
                if let d = model.coderSignOutOffer { Task { await model.signOutOfCoder(d) } }
                model.coderSignOutOffer = nil
            }
            Button("Stay Signed In", role: .cancel) { model.coderSignOutOffer = nil }
        } message: {
            Text("No saved server uses \(model.coderSignOutOffer.map(ServerAddress.label) ?? "this deployment") any more.")
        }
    }
}
