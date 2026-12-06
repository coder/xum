import SwiftUI

/// Server > Secrets (SecretsSection.tsx): global or project secrets, edited as one list and saved
/// with Save. Sub-projects take their parent's secrets, so only top-level projects are listed.
struct SecretsSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var projects: [SandboxSettings.Project] = []
    @State private var projectScope = false
    @State private var selectedProject = ""
    @State private var loaded: [SecretSettings.Secret] = []
    @State private var secrets: [SecretSettings.Secret] = []
    @State private var visible: Set<UUID> = []
    @State private var globalKeys: [String] = []
    @State private var injected: [String] = []
    @State private var loading = false
    @State private var saving = false
    @State private var error: String?
    /// Ignores a load that finishes after the scope or project changed.
    @State private var loadVersion = 0

    private var s: ServerSettingsStore { model.serverSettings }
    private var projectPath: String? { projectScope && !selectedProject.isEmpty ? selectedProject : nil }
    private var dirty: Bool { !SecretSettings.equal(secrets, loaded) }

    var body: some View {
        ServerSettingsPage(title: "Secrets", load: reloadAll) { _ in
            Section {
                Picker("Scope", selection: $projectScope) {
                    Text("Global").tag(false)
                    Text("Project").tag(true)
                }
                .pickerStyle(.segmented)
                .disabled(saving)
                .surfaceListRow(minHeight: 50)
                if projectScope {
                    Picker(selection: $selectedProject) {
                        ForEach(projects, id: \.path) { Text($0.name).tag($0.path) }
                    } label: { SettingTitle(title: "Project", detail: "Select a project to configure") }
                        .pickerStyle(.menu).tint(XumColor.contentSecondary).surfaceListRow(minHeight: 64)
                        // A save in flight belongs to this project: switching would let its
                        // completion show this project's rows under the next one.
                        .disabled(saving)
                }
            } footer: {
                SettingsFooter("Secrets are stored in ~/.xum/secrets.json (kept out of source control). Toggle Inject on a global secret to automatically inject it into every project. Project secrets control injection. Use Type: Global to reference a global value.")
            }
            if let projectPath {
                Section {
                    if injected.isEmpty {
                        Text("No global secrets are currently injected into this project.").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    } else {
                        Text(SecretSettings.sortedKeys(injected).joined(separator: "  ")).textStyle(.code, size: 13).foregroundStyle(XumColor.contentPrimary)
                    }
                } header: { SettingsHeader("Injected from Global") } footer: {
                    SettingsFooter("Read-only. Project secrets override injected globals when keys match.")
                }
                .id(projectPath)
            }
            if let error { Section { Text(error).textStyle(.callout).foregroundStyle(XumColor.destructive) } }
            Section {
                if loading {
                    HStack { ProgressView(); Text("Loading secrets...").foregroundStyle(XumColor.contentSecondary) }
                } else if projectScope, projectPath == nil {
                    Text("No projects configured. Add a project first to manage project secrets.").foregroundStyle(XumColor.contentSecondary)
                } else if secrets.isEmpty {
                    Text("No secrets configured").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                } else {
                    ForEach($secrets) { $secret in row($secret) }
                }
                Button("Add Secret") { secrets.append(SecretSettings.Secret()) }
                    .disabled(saving || (projectScope && projectPath == nil))
            } header: { SettingsHeader(projectScope ? "Project secrets" : "Global secrets") }
            Section {
                HStack {
                    Button("Reset") {
                        secrets = loaded
                        visible = []
                        error = nil
                    }
                    .disabled(!dirty || saving || loading)
                    Spacer()
                    Button(saving ? "Saving..." : "Save") { Task { await save() } }
                        .primaryActionStyle(controlSize: .regular)
                        .disabled(!dirty || saving || loading)
                }
                .buttonStyle(.bordered)
            }
        }
        .task(id: "\(projectScope)|\(selectedProject)") { await loadSecrets() }
    }

    @ViewBuilder private func row(_ secret: Binding<SecretSettings.Secret>) -> some View {
        let value = secret.wrappedValue.value
        let isReference = projectScope && { if case .reference = value { true } else { false } }()
        let sorted = SecretSettings.sortedKeys(globalKeys)
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                TextField("SECRET_NAME", text: Binding(get: { secret.wrappedValue.key },
                                                       set: { secret.wrappedValue.key = SecretSettings.normalizedKey($0) }))
                    .textStyle(.code, size: 14)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .accessibilityLabel("Secret key")
                Button(role: .destructive) { remove(secret.wrappedValue.id) } label: { Image(systemName: "trash") }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Remove secret")
            }
            if projectScope {
                let referenced = if case let .reference(r) = value { r } else { "" }
                let keys = SecretSettings.availableKeys(referenced, sorted)
                Picker("Source", selection: Binding(get: { isReference }, set: { toGlobal in
                    secret.wrappedValue = SecretSettings.switchKind(secret.wrappedValue, toGlobal: toGlobal, globalKeys: globalKeys)
                })) {
                    Text("Value").tag(false)
                    if !keys.isEmpty || isReference { Text("Global").tag(true) }
                }
                .pickerStyle(.segmented)
                if isReference {
                    Picker("Global secret", selection: Binding(get: { referenced }, set: { secret.wrappedValue.value = .reference($0) })) {
                        if referenced.isEmpty { Text("Select global secret").tag("") }
                        ForEach(keys, id: \.self) { Text($0).tag($0) }
                    }
                    .pickerStyle(.menu).tint(XumColor.contentSecondary)
                    .accessibilityLabel("Global secret key")
                }
            }
            if !isReference {
                let id = secret.wrappedValue.id
                let literal = Binding(get: { if case let .literal(t) = secret.wrappedValue.value { t } else if case let .reference(r) = secret.wrappedValue.value { r } else { "" } },
                                      set: { secret.wrappedValue.value = .literal($0) })
                HStack {
                    Group {
                        if visible.contains(id) { TextField("secret value", text: literal) } else { SecureField("secret value", text: literal) }
                    }
                    .textStyle(.code, size: 14)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityLabel("Secret value")
                    Button { if visible.contains(id) { visible.remove(id) } else { visible.insert(id) } } label: {
                        Image(systemName: visible.contains(id) ? "eye.slash" : "eye")
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel(visible.contains(id) ? "Hide secret" : "Show secret")
                }
            }
            if !projectScope {
                Toggle("Inject into all projects", isOn: secret.injectAll).toggleStyle(.xumSwitch)
            }
        }
        .disabled(saving)
        .padding(.vertical, 6)
    }

    private func remove(_ id: UUID) {
        secrets.removeAll { $0.id == id }
        visible.remove(id)
    }

    private func reloadAll() async {
        if let list = try? await s.perform(RuntimeCalls.listProjects) {
            projects = SandboxSettings.projects(list)
            if !projects.contains(where: { $0.path == selectedProject }) { selectedProject = projects.first?.path ?? "" }
        }
        if let g = try? await s.perform(SecretCalls.get(nil)) { globalKeys = SecretSettings.parse(g).map(\.key) }
        await loadSecrets()
    }

    private func loadSecrets() async {
        loadVersion += 1
        let version = loadVersion
        let path = projectPath
        let wantsProject = projectScope
        loaded = []
        secrets = []
        injected = []
        visible = []
        error = nil
        if wantsProject, path == nil { return }
        loading = true
        defer { if version == loadVersion { loading = false } }
        do {
            let list = SecretSettings.parse(try await s.perform(SecretCalls.get(path)))
            guard version == loadVersion else { return }
            loaded = list
            secrets = list
            guard let path else { return }
            do {
                let keys = try await s.perform(SecretCalls.injectedGlobals(path))
                guard version == loadVersion else { return }
                injected = keys.array?.compactMap(\.string) ?? []
            } catch {
                guard version == loadVersion else { return }
                self.error = "Secrets loaded, but failed to load injected globals: \(error.localizedDescription)"
            }
        } catch {
            guard version == loadVersion, !APIClient.isCancellation(error) else { return }
            self.error = error.localizedDescription
        }
    }

    private func save() async {
        if projectScope, projectPath == nil {
            error = "Select a project to save project secrets."
            return
        }
        saving = true
        error = nil
        defer { saving = false }
        let valid = SecretSettings.valid(secrets)
        let path = projectPath
        // A reload (Refresh, a server switch) while saving starts another load: its result wins.
        let version = loadVersion
        do {
            _ = try await s.perform(SecretCalls.update(path, valid))
        } catch {
            guard version == loadVersion else { return }
            self.error = error.localizedDescription
            return
        }
        guard version == loadVersion else { return }
        loaded = valid
        secrets = valid
        visible = []
        if let path {
            do {
                let keys = try await s.perform(SecretCalls.injectedGlobals(path)).array?.compactMap(\.string) ?? []
                guard version == loadVersion else { return }
                injected = keys
            } catch {
                guard version == loadVersion else { return }
                self.error = "Secrets saved, but failed to refresh injected globals: \(error.localizedDescription)"
            }
        } else {
            globalKeys = valid.map(\.key)
        }
    }
}
