import SwiftUI

/// The web sidebar's project list: add a project, or remove one (ProjectSidebar's remove, with
/// ProjectDeleteConfirmationModal when workspaces would be deleted with it).
struct ProjectsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var adding = false
    @State private var removing: Set<String> = []
    @State private var confirm: Confirm?
    @State private var typed = ""
    @State private var error: String?

    struct Confirm: Identifiable {
        var project: Project
        var blockers: ProjectManagement.Blockers
        /// The server the blockers came from: a forced removal must not reach another server.
        var list: WorkspaceListStore
        var id: String { project.path }
    }

    var body: some View {
        NavigationStack {
            Group {
                let projects = model.list?.userProjects ?? []
                if projects.isEmpty {
                    EmptyStateView("No projects", systemImage: "folder", description: "Add a folder on the server, clone a repository, or create a new project.") {
                        Button("Add Project") { adding = true }.primaryActionStyle(controlSize: .large)
                    }
                } else {
                    list(projects)
                }
            }
            .background(XumColor.surfacePrimary.ignoresSafeArea())
            .navigationTitle("Projects")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Label("Close", systemImage: "xmark") }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button { adding = true } label: { Label("Add Project", systemImage: "plus") }
                        .disabled(model.currentOffline)
                }
            }
            .alert(confirm.map { "Delete “\($0.project.name)”?" } ?? "", isPresented: Binding(get: { confirm != nil }, set: { if !$0 { confirm = nil } }),
                   presenting: confirm) { c in
                TextField("Type \"\(c.project.name)\" to confirm", text: $typed)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("Delete Project", role: .destructive) {
                    // An alert button cannot be disabled by the field, so a mismatch only says why.
                    guard typed == c.project.name else {
                        error = "Type \"\(c.project.name)\" to delete the project and its workspaces."
                        return
                    }
                    Task { await remove(c.project, force: true, on: c.list) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { c in
                Text(ProjectManagement.deleteWarning(c.blockers))
            }
        }
        .onChange(of: model.servers.currentID) {
            confirm = nil
            removing.removeAll()
            error = nil
        }
        .sheet(isPresented: $adding) {
            // As the web's add flow: the new project opens its creation screen.
            AddProjectView { path in model.sheet = .newChat(projectPath: path) }
                .xumPresentationTheme()
        }
    }

    private func list(_ projects: [Project]) -> some View {
        List {
            if let error {
                ErrorAlertBox(message: error)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
            }
            Section {
                ForEach(projects) { p in
                    HStack(spacing: XumMetrics.space12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(p.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                            if let parent = model.list?.parentProject(of: p.path) {
                                Text("Sub-project of \(URL(fileURLWithPath: parent).lastPathComponent)").textStyle(.caption)
                                    .foregroundStyle(XumColor.contentSecondary).lineLimit(1)
                            }
                            Text(p.path).textStyle(.caption).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.middle)
                        }
                        Spacer(minLength: 8)
                        if removing.contains(p.path) { ProgressView().controlSize(.small) }
                    }
                    .surfaceListRow(minHeight: 60)
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        // No destructive role: the row stays until the removal is confirmed
                        // (see WorkspaceActionButton.inSwipe).
                        Button { Task { await startRemove(p) } } label: { Label("Remove", systemImage: "trash") }
                            .tint(XumColor.destructive)
                    }
                    .contextMenu {
                        // New Chat starts in top-level projects only (creatableProjects).
                        if model.list?.parentProject(of: p.path) == nil {
                            Button { model.sheet = .newChat(projectPath: p.path) } label: { Label("New Chat", systemImage: "square.and.pencil") }
                        }
                        Button(role: .destructive) { Task { await startRemove(p) } } label: { Label("Remove Project", systemImage: "trash") }
                    }
                }
            } header: {
                SectionLabel("Projects · \(projects.count)")
            } footer: {
                Text("Removing a project leaves its folder on the server.")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .refreshable { await model.list?.refresh() }
    }

    /// The web asks for the removal blockers first: none removes at once, any asks to type the name.
    private func startRemove(_ p: Project) async {
        guard let list = model.list, let client = model.servers.currentClient, !removing.contains(p.path) else { return }
        error = nil
        removing.insert(p.path)
        let blockers: ProjectManagement.Blockers
        do {
            blockers = try await ProjectManagement.blockers(client, path: p.path)
        } catch {
            removing.remove(p.path)
            // A refusal from the previous server must not show on this one.
            guard list === model.list else { return }
            self.error = "Failed to remove project: \(error.localizedDescription)"
            return
        }
        guard list === model.list else { removing.remove(p.path); return }
        if blockers.total == 0 {
            await remove(p, force: false, on: list)
        } else {
            removing.remove(p.path)
            typed = ""
            confirm = Confirm(project: p, blockers: blockers, list: list)
        }
    }

    private func remove(_ p: Project, force: Bool, on list: WorkspaceListStore) async {
        guard list === model.list else {
            error = "The server changed. Remove the project again."
            return
        }
        removing.insert(p.path)
        defer { removing.remove(p.path) }
        do {
            try await list.removeProject(p.path, force: force)
        } catch {
            guard list === model.list else { return }
            self.error = "Failed to remove project: \(error.localizedDescription)"
        }
    }
}
