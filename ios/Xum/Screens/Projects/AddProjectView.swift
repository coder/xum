import SwiftUI

/// The web's Add Project dialog (ProjectCreateModal.tsx): a server folder, a cloned repository
/// or a new git repository becomes a project of the current server.
struct AddProjectView: View {
    /// Called with the added project's path once the list shows it.
    var onAdded: (String) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var mode: Mode = .folder
    @State private var path = ""
    @State private var repoUrl = ""
    @State private var parentDir = ""
    @State private var defaultDir = ""
    @State private var working = false
    @State private var error: String?
    @State private var existingPath: String?
    @State private var cloneTask: Task<Void, Never>?
    @State private var cloneOutput: String?
    @State private var browsing = false
    @State private var sshPrompts = SSHPrompts.Queue()
    @State private var sshClient: APIClient?
    @State private var sshAnswer = ""
    /// The SSH server of the running clone's URL, fixed when it starts.
    @State private var sshDestination: String?
    /// Which clone the prompts belong to: a late answer of an ended one is dropped.
    @State private var cloneRun = 0

    enum Mode: String, CaseIterable, Hashable {
        case folder, clone, new
        var label: String {
            switch self {
            case .folder: "Server folder"
            case .clone: "Clone repo"
            case .new: "New project"
            }
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Add from", selection: $mode) {
                        ForEach(Mode.allCases, id: \.self) { Text($0.label).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .disabled(working)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                } footer: {
                    Text("Pick a folder on the server, clone a repository, or create a new project.")
                }
                switch mode {
                case .folder, .new: pathSection
                case .clone: cloneSection
                }
                if let error {
                    Section {
                        Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
                        if let existingPath, mode == .clone {
                            Button("Add this project instead") { Task { await add(existingPath) } }
                                .disabled(working)
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(XumColor.surfacePrimary.ignoresSafeArea())
            .navigationTitle("Add Project")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(isPresented: $browsing) {
                ServerFolderPicker(start: browseStart) { picked in
                    if mode == .clone { parentDir = picked } else { path = picked }
                    browsing = false
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                        .accessibilityLabel("Cancel")
                        .disabled(working && mode != .clone)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if cloneTask != nil {
                        Button("Stop", role: .destructive) { cloneTask?.cancel() }
                    } else {
                        Button(submitLabel) { submit() }
                            .disabled(working || (mode == .clone ? repoUrl : path).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
        }
        .alert(sshPrompts.front?.title ?? "", isPresented: Binding(get: { sshPrompts.front != nil }, set: { _ in }),
               presenting: sshPrompts.front) { p in
            switch p.kind {
            case .hostKey:
                Button("Reject", role: .cancel) { answer(p, "no") }
                Button("Accept & Connect") { answer(p, "yes") }
            case .credential(_, let secret):
                Group {
                    if secret { SecureField("Response", text: $sshAnswer) } else { TextField("Response", text: $sshAnswer) }
                }
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                Button("Cancel", role: .cancel) { answer(p, p.declined) }
                Button("Submit") { answer(p, sshAnswer) }
            }
        } message: { p in
            let message = p.message(destination: sshDestination)
            Text(sshPrompts.error.map { "Response failed: \($0)\n\n\(message)" } ?? message)
        }
        // As SshPromptDialog: each prompt starts with an empty field, so a draft never reaches
        // another prompt (or shows in plain text under a non-secret one).
        .onChange(of: sshPrompts.front?.id) { sshAnswer = "" }
        // A clone and its SSH prompts belong to the server they started on: a credential typed
        // after a switch must not reach the previous server.
        .onChange(of: model.servers.currentID) {
            cloneTask?.cancel()
            cloneRun += 1
            sshPrompts = SSHPrompts.Queue()
            sshClient = nil
            sshAnswer = ""
            // Paths typed or picked on the previous server mean nothing on this one.
            browsing = false
            path = ""
            parentDir = ""
            existingPath = nil
        }
        .interactiveDismissDisabled(working)
        .onChange(of: mode) {
            error = nil
            existingPath = nil
            cloneOutput = nil
        }
        .task(id: model.servers.currentID) { await loadDefaultDir() }
        // Leaving the sheet ends a clone, as closing the web dialog aborts it.
        .onDisappear { cloneTask?.cancel() }
    }

    private var submitLabel: String {
        switch mode {
        case .folder: "Add"
        case .clone: "Clone"
        case .new: "Create"
        }
    }

    private var browseStart: String {
        let current = (mode == .clone ? parentDir : path).trimmingCharacters(in: .whitespacesAndNewlines)
        return current.isEmpty ? (defaultDir.isEmpty ? "~" : defaultDir) : current
    }

    private var pathSection: some View {
        Section {
            TextField(mode == .new ? "my-new-project" : "/path/to/project", text: $path)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(.system(.body, design: .monospaced))
                .submitLabel(.go)
                .onSubmit { submit() }
                .disabled(working)
                .surfaceListRow()
            if mode == .folder {
                Button { browsing = true } label: { Label("Browse Server Folders", systemImage: "folder") }
                    .disabled(working)
                    .surfaceListRow()
            }
        } header: {
            SectionLabel("Path")
        } footer: {
            Text(mode == .new ? "A new folder with a git repository. A name without a path goes in \(defaultDir.isEmpty ? "the default project folder" : defaultDir)." : "A folder on the server, not on this phone.")
        }
    }

    @ViewBuilder private var cloneSection: some View {
        Section {
            TextField("owner/repo or https://github.com/...", text: $repoUrl)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .disabled(working)
                .surfaceListRow()
        } header: {
            SectionLabel("Repo URL")
        }
        Section {
            TextField(defaultDir.isEmpty ? "Select clone location" : defaultDir, text: $parentDir)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(.system(.body, design: .monospaced))
                .disabled(working)
                .surfaceListRow()
            Button { browsing = true } label: { Label("Browse Server Folders", systemImage: "folder") }
                .disabled(working)
                .surfaceListRow()
        } header: {
            SectionLabel("Location")
        } footer: {
            let target = ProjectManagement.destination(parentDir: parentDir.isEmpty ? defaultDir : parentDir,
                                                       repoName: ProjectManagement.repoName(repoUrl))
            if !target.isEmpty { Text("Will clone to \(target)") }
        }
        if let cloneOutput, working || !cloneOutput.isEmpty {
            Section {
                ScrollView {
                    Text(cloneOutput.isEmpty ? "Starting clone…" : cloneOutput)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(XumColor.contentSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .defaultScrollAnchor(.bottom)
                .frame(maxHeight: 180)
                .surfaceListRow()
            } header: {
                SectionLabel(error == nil ? "Cloning repository…" : "Clone failed")
            }
        }
    }

    private func submit() {
        guard !working else { return }
        if mode == .clone {
            startClone()
        } else {
            Task { await add(path, initGit: mode == .new) }
        }
    }

    private func loadDefaultDir() async {
        guard let client = model.servers.currentClient,
              let dir = try? await client.call("projects/getDefaultProjectDir").string else { return }
        defaultDir = dir
    }

    private func add(_ path: String, initGit: Bool = false) async {
        guard let client = model.servers.currentClient, let list = model.list else { error = "Not connected to server"; return }
        working = true
        defer { working = false }
        error = nil
        do {
            let added = try await ProjectManagement.create(client, path: path, initGit: initGit)
            finish(added, on: list)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func startClone() {
        guard let client = model.servers.currentClient, let list = model.list else { error = "Not connected to server"; return }
        working = true
        error = nil
        existingPath = nil
        cloneOutput = ""
        sshClient = client
        sshDestination = SSHPrompts.destination(cloneURL: repoUrl)
        cloneRun += 1
        let run = cloneRun
        var log = ProjectManagement.CloneLog()
        let url = repoUrl, parent = parentDir
        cloneTask = Task {
            // As SshPromptDialog: an SSH remote may ask to trust its host key or for a passphrase.
            let outcome = await SSHPrompts.answering(client, onEvent: { if run == cloneRun { sshPrompts.apply($0) } }) {
                await ProjectManagement.clone(client, repoUrl: url, parentDir: parent) { line in
                    log.append(line)
                    cloneOutput = log.text
                }
            }
            if run == cloneRun {
                sshPrompts = SSHPrompts.Queue()
                sshAnswer = ""
                sshClient = nil
            }
            cloneTask = nil
            working = false
            switch outcome {
            case .added(let added): finish(added, on: list)
            case .failed(let message, let existing):
                error = message
                existingPath = existing
            case .cancelled:
                error = "Clone cancelled"
            }
        }
    }

    /// The request went to the server `list` belongs to: after a server switch its project is
    /// not listed on, or opened in, the new one.
    private func finish(_ added: ProjectManagement.Added, on list: WorkspaceListStore) {
        guard list === model.list else {
            error = "The server changed. The project was added on the previous server."
            return
        }
        list.added(added)
        dismiss()
        if added.startsChats { onAdded(added.path) }
    }
}

extension AddProjectView {
    private func answer(_ p: SSHPrompts.Prompt, _ response: String) {
        guard let client = sshClient else { return }
        let run = cloneRun
        sshPrompts.answering(p.id)
        sshAnswer = ""
        Task {
            do {
                try await SSHPrompts.respond(client, id: p.id, response: response)
            } catch {
                guard run == cloneRun else { return }
                sshPrompts.failed(p, error.localizedDescription)
            }
        }
    }
}

/// The web's DirectoryPickerModal: the server's folders, one level at a time.
struct ServerFolderPicker: View {
    var start: String
    var onPick: (String) -> Void

    @Environment(AppModel.self) private var model
    @State private var path: String?
    @State private var browser = FolderBrowser()

    var body: some View {
        List {
            if let error = browser.error {
                ErrorAlertBox(message: error)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                if browser.folder == nil {
                    // The start folder (often the default project folder) may not exist yet.
                    Section { row("Home Folder", systemImage: "house") { open("~") } }
                }
            }
            if let folder = browser.folder {
                Section {
                    if folder.path != "/" {
                        row("..", systemImage: "arrow.turn.left.up") { open(folder.parentRequest) }
                    }
                    ForEach(folder.children, id: \.self) { child in
                        row(child.name, systemImage: "folder") { open(child.path) }
                    }
                } header: {
                    Text(folder.path).textStyle(.caption).font(.system(.caption, design: .monospaced)).textCase(nil)
                }
            } else if browser.error == nil {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Select Folder")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Select") { if let p = browser.selectable { onPick(p) } }
                    // As DirectoryPickerModal: no pick while a folder loads or after it failed.
                    .disabled(browser.selectable == nil)
            }
        }
        // As DirectoryPickerModal reloads for a new live API: another server lists from the start.
        .onChange(of: model.servers.currentID) { path = nil }
        .task(id: [model.servers.currentID ?? "", path ?? start]) {
            await browser.load(path ?? start, client: model.servers.currentClient, server: model.servers.currentID)
        }
    }

    private func row(_ title: String, systemImage: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Label(title, systemImage: systemImage).foregroundStyle(XumColor.contentPrimary)
                Spacer(minLength: 8)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(XumColor.contentSecondary)
            }
            .contentShape(Rectangle())
        }
        .surfaceListRow()
    }

    private func open(_ next: String) { path = next }
}
