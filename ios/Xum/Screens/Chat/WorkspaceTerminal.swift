import SwiftUI
import SwiftTerm

struct WorkspaceTerminal: View {
    struct Target: Identifiable {
        let workspace: Workspace
        let client: APIClient
        var id: String { workspace.id }
    }

    let target: Target
    @Environment(\.dismiss) private var dismiss
    @State private var page = Page.load(openIfEmpty: true)
    @State private var confirmClose = false
    @State private var attempt = 0

    private enum Page: Equatable {
        case load(openIfEmpty: Bool), choose([String]), create, session(String), close(String), failed(String)
    }

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("Terminal")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Back to chat", systemImage: "chevron.left") { dismiss() }
                            .keyboardShortcut("w", modifiers: .command)
                    }
                    ToolbarItem(placement: .principal) {
                        VStack(spacing: 1) {
                            Text("Terminal").font(.headline)
                            Text(target.workspace.displayName).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    if case .session(let id) = page {
                        ToolbarItem(placement: .topBarTrailing) {
                            Menu("Terminal actions", systemImage: "ellipsis") {
                                Button("All terminals", systemImage: "square.stack") { page = .load(openIfEmpty: false) }
                                Button("New terminal", systemImage: "plus") { page = .create }
                                    .keyboardShortcut("t", modifiers: .command)
                                Button("End session", systemImage: "trash", role: .destructive) { confirmClose = true }
                            }
                            .confirmationDialog("End this terminal session?", isPresented: $confirmClose, titleVisibility: .visible) {
                                Button("End session", role: .destructive) { page = .close(id) }
                            } message: {
                                Text("This stops the shell on the server for everyone using it. Go back to chat to leave it running.")
                            }
                        }
                    }
                }
        }
        .preferredColorScheme(.dark)
        .task(id: page) { await load() }
    }

    @ViewBuilder private var content: some View {
        switch page {
        case .load, .create, .close:
            ProgressView(page == .create ? "Starting terminal…" : "Updating terminals…")
        case .choose(let ids):
            List {
                Section {
                    Button("New terminal", systemImage: "plus") { page = .create }
                }
                Section {
                    ForEach(Array(ids.enumerated()), id: \.element) { index, id in
                        Button { page = .session(id) } label: {
                            HStack {
                                Label("Terminal \(index + 1)", systemImage: "terminal")
                                Spacer()
                                Text(id.suffix(8)).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                            }
                        }
                        .tint(.primary)
                    }
                } header: { Text(ids.isEmpty ? "No running terminals" : "Running") } footer: {
                    Text("Sessions stay open when you return to chat. Resuming one shares its input and size with any other connected devices.")
                }
            }
        case .session(let id):
            TerminalPane(client: target.client, id: id, retry: { attempt += 1 }, newSession: { page = .create })
                .id(attempt)
        case .failed(let message):
            ContentUnavailableView {
                Label("Terminal unavailable", systemImage: "terminal")
            } description: { Text(message) } actions: {
                Button("Try again") { page = .load(openIfEmpty: false) }
            }
        }
    }

    private func load() async {
        do {
            switch page {
            case .load(let openIfEmpty):
                let result = try await target.client.call("terminal/listSessions", ["workspaceId": .string(target.id)])
                try Task.checkCancellation()
                guard let sessions = result.array else { throw APIError.decoding }
                let ids = sessions.compactMap(\.string)
                guard ids.count == sessions.count else { throw APIError.decoding }
                page = openIfEmpty && ids.isEmpty ? .create : .choose(ids)
            case .create:
                let result = try await target.client.call("terminal/create", [
                    "workspaceId": .string(target.id), "cols": 80, "rows": 24,
                ])
                try Task.checkCancellation()
                guard let id = result["sessionId"]?.string, result["workspaceId"]?.string == target.id else { throw APIError.decoding }
                page = .session(id)
            case .close(let id):
                try await target.client.call("terminal/close", ["sessionId": .string(id)])
                if !Task.isCancelled { dismiss() }
            default: break
            }
        } catch {
            if !Task.isCancelled { page = .failed(error.localizedDescription) }
        }
    }
}

private struct TerminalPane: View {
    let client: APIClient
    let id: String
    let retry: () -> Void
    let newSession: () -> Void
    @Environment(\.scenePhase) private var scenePhase
    @State private var session: TerminalSession?

    var body: some View {
        VStack(spacing: 0) {
            if let session {
                TerminalSurface(view: session.view)
                    .id(ObjectIdentifier(session))
                    .padding(8)
                    .background(.black)
                    .overlay {
                        if session.status == .connecting { ProgressView("Connecting…") }
                    }
            }
            switch session?.status {
            case .disconnected(let message):
                HStack {
                    Text(message).font(.callout)
                    Spacer()
                    Button("Reconnect", action: retry)
                }.padding()
            case .exited(let code):
                HStack {
                    Text("Session ended (\(code))").font(.callout)
                    Spacer()
                    Button("New terminal", action: newSession)
                }.padding()
            default: EmptyView()
            }
        }
        .task(id: scenePhase == .background) {
            guard scenePhase != .background else { return }
            switch session?.status {
            case .exited, .disconnected: return
            case .live, .connecting, nil:
                let next = TerminalSession()
                session = next
                await next.connect(client: client, id: id)
            }
        }
    }
}

private struct TerminalSurface: UIViewRepresentable {
    let view: TerminalView
    func makeUIView(context: Context) -> TerminalView { view }
    func updateUIView(_ uiView: TerminalView, context: Context) {}
}
