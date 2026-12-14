import SwiftUI

/// Server > Heartbeats (HeartbeatSection.tsx).
struct HeartbeatSettingsView: View {
    var body: some View {
        ServerSettingsPage(title: "Heartbeats") { s in
            Section {
                // HeartbeatSection.tsx:23
                SettingSwitch(title: "Let agents set up their own heartbeats",
                              detail: "Give agents a heartbeat tool to schedule recurring follow-ups.",
                              isOn: s.bool(.agentHeartbeatsEnabled)) { await s.setToggle(.agentHeartbeatsEnabled, $0) }
                .settingsAnchor(.heartbeatTool)
            }
            Section {
                let ms = s.config?["heartbeatDefaultIntervalMs"]?.double
                // HeartbeatSection.tsx:212, :233
                SettingTextField(title: "Default heartbeat interval",
                                 detail: "Minutes between heartbeats for workspaces without their own interval.",
                                 placeholder: String(HeartbeatSettings.defaultMinutes),
                                 value: ms.map { SettingsNumbers.text(($0 / 60_000).rounded(.towardZero)) } ?? String(HeartbeatSettings.defaultMinutes),
                                 keyboard: .numberPad) { draft in
                    await s.send(HeartbeatSettings.intervalCall(draft))
                }
                .settingsAnchor(.heartbeatInterval)
                // HeartbeatSection.tsx:158
                SettingTextField(title: "Default heartbeat prompt",
                                 detail: "Used when a workspace does not set its own heartbeat message.",
                                 placeholder: "Built-in check-in prompt",
                                 value: s.config?["heartbeatDefaultPrompt"]?.string ?? "", axis: .vertical) { draft in
                    await s.send(HeartbeatSettings.promptCall(draft))
                }
                .settingsAnchor(.heartbeatPrompt)
            } footer: {
                SettingsFooter("From \(HeartbeatSettings.minMinutes) to \(HeartbeatSettings.maxMinutes) minutes. Leave empty for the default.")
            }
        }
    }
}

/// Server > Instructions (InstructionsSection.tsx): per-project custom instructions with an
/// explicit Save, as on the web.
struct InstructionsSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var projects: [(path: String, instructions: String)] = []
    @State private var selected: String?
    @State private var draft: String?
    @State private var saving = false
    @State private var error: String?

    private var saved: String { projects.first { $0.path == selected }?.instructions ?? "" }

    var body: some View {
        ServerSettingsPage(title: "Instructions", load: load) { s in
            if projects.isEmpty {
                Section { SettingsFooter("No projects on this server.") }
            } else {
                Section {
                    Picker("Project", selection: Binding(get: { selected ?? "" }, set: { selected = $0; draft = nil; error = nil })) {
                        ForEach(projects, id: \.path) { Text(URL(fileURLWithPath: $0.path).lastPathComponent).tag($0.path) }
                    }
                    .pickerStyle(.menu)
                    .surfaceListRow()
                    // The save's completion clears the draft of the project it saved.
                    .disabled(saving)
                }
                Section {
                    // InstructionsSection.tsx disables the editor while saving: an edit typed
                    // then would be dropped when the saved text replaces the draft.
                    TextEditor(text: Binding(get: { draft ?? saved }, set: { draft = $0 }))
                        .font(.system(.body, design: .monospaced))
                        .frame(minHeight: 220)
                        .disabled(saving)
                        .surfaceListRow()
                } header: {
                    SettingsHeader("Custom instructions").settingsAnchor(.customInstructions)
                } footer: {
                    SettingsFooter(error ?? "Appended to the system prompt of every workspace in the selected project.")
                }
                Section {
                    HStack {
                        Button("Reset") { draft = nil }.disabled(draft == nil || saving)
                        Spacer()
                        Button("Save") { Task { await save(s) } }
                            .disabled(draft == nil || draft == saved || saving)
                    }
                    .buttonStyle(.borderless)
                    .surfaceListRow()
                }
            }
        }
    }

    private func load() async {
        guard let res = try? await model.serverSettings.perform(InstructionsCalls.listProjects) else { return }
        projects = InstructionsCalls.projects(res)
        if selected == nil || !projects.contains(where: { $0.path == selected }) { selected = projects.first?.path }
    }

    private func save(_ s: ServerSettingsStore) async {
        guard let path = selected, let text = draft else { return }
        saving = true
        defer { saving = false }
        do {
            _ = try await s.perform(InstructionsCalls.set(projectPath: path, text))
            await load()
            draft = nil
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// Server > Memory (MemorySection.tsx), shown while the memory experiment is on.
struct MemorySettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var files: [MemoryFile] = []
    @State private var listError: String?

    var body: some View {
        ServerSettingsPage(title: "Memory", load: load) { s in
            if s.experiment("memory-consolidation") {
                dreamSection(s)
            }
            Section {
                if let listError {
                    SettingsFooter(listError).foregroundStyle(XumColor.destructive)
                } else if files.isEmpty {
                    Text("No global memories").textStyle(.body).foregroundStyle(XumColor.contentSecondary).surfaceListRow()
                }
                ForEach(files) { f in
                    NavigationLink {
                        MemoryFileView(file: f, workspaceId: nil) { await load() }
                    } label: {
                        HStack {
                            SettingTitle(title: f.name, detail: f.description.isEmpty ? nil : f.description)
                            Spacer()
                            if f.pinned { Image(systemName: "pin.fill").foregroundStyle(XumColor.contentSecondary).accessibilityLabel("Pinned") }
                        }
                    }
                    .surfaceListRow(minHeight: 60)
                }
            } header: {
                SettingsHeader("Global memories").settingsAnchor(.globalMemories)
            } footer: {
                SettingsFooter("Memory files the agent shares across every project and workspace.")
            }
        }
    }

    @ViewBuilder private func dreamSection(_ s: ServerSettingsStore) -> some View {
        let mem = s.preference(["memory"])
        Section {
            // MemoryDreamCostCeilingSetting.tsx:57
            DreamField(title: "Dream cost ceiling", detail: "Spending limit for a memory consolidation run, in US dollars. Leave empty for no ceiling.",
                       placeholder: "None", value: mem?["dreamCostCeilingUsd"]?.double.map { TerminalEditorSettingsView.number($0) } ?? "",
                       keyboard: .decimalPad,
                       error: { if case .failure(let e) = MemoryDreamSettings.parseCeiling($0) { e.message } else { nil } }) { d in
                if let p = MemoryDreamSettings.ceilingPatch(d, saved: mem?["dreamCostCeilingUsd"]?.double) {
                    await s.setPreference(["memory", "dreamCostCeilingUsd"], p)
                }
            }
            .settingsAnchor(.dreamCost)
            // MemoryDreamEditLimitSetting.tsx:46
            let limit = mem?["dreamEditLimit"]?.int
            DreamField(title: "Dream edit limit", detail: "Most memory edits one consolidation run may make. Enter 0 or leave empty for unlimited (safety cap: 1000 edits per run).",
                       placeholder: "Unlimited", value: limit.map { $0 == 0 ? "" : String($0) } ?? String(MemoryDreamSettings.editLimitDefault),
                       keyboard: .numberPad,
                       error: { d in
                           if case .failure(let e) = MemoryDreamSettings.parseWhole(d, max: MemoryDreamSettings.editLimitMax, empty: 0, error: MemoryDreamSettings.invalidEditLimit) { e.message } else { nil }
                       }) { d in
                if let p = MemoryDreamSettings.editLimitPatch(d, saved: limit) { await s.setPreference(["memory", "dreamEditLimit"], p) }
            }
            .settingsAnchor(.dreamEdits)
            // MemoryDreamRunTimeoutSetting.tsx:54
            let timeout = mem?["dreamRunTimeoutMinutes"]?.int
            DreamField(title: "Dream run timeout", detail: "Minutes a consolidation run may take. 0 means no timeout.",
                       placeholder: String(MemoryDreamSettings.timeoutDefault), value: String(timeout ?? MemoryDreamSettings.timeoutDefault),
                       keyboard: .numberPad,
                       error: { d in
                           if case .failure(let e) = MemoryDreamSettings.parseWhole(d, max: MemoryDreamSettings.timeoutMax, empty: nil, error: MemoryDreamSettings.invalidTimeout) { e.message } else { nil }
                       }) { d in
                if let p = MemoryDreamSettings.timeoutPatch(d, saved: timeout) { await s.setPreference(["memory", "dreamRunTimeoutMinutes"], p) }
            }
            .settingsAnchor(.dreamTimeout)
        } header: { SettingsHeader("Consolidation") }
    }

    private func load() async {
        do {
            let res = try await model.serverSettings.perform(MemoryCalls.list(nil))
            files = (res["data"]?["files"]?.array ?? []).compactMap(MemoryFile.init(json:)).filter { $0.scope == "global" }
            listError = nil
        } catch {
            listError = error.localizedDescription
        }
    }
}

/// A text field that shows the web's parse error under it and saves on commit.
private struct DreamField: View {
    let title: String
    let detail: String
    let placeholder: String
    let value: String
    let keyboard: UIKeyboardType
    let error: (String) -> String?
    let commit: (String) async -> Void
    @State private var lastError: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            SettingTextField(title: title, detail: detail, placeholder: placeholder, value: value, keyboard: keyboard) { d in
                lastError = error(d)
                if lastError == nil { await commit(d) }
            }
            if let lastError {
                Text(lastError).textStyle(.caption).foregroundStyle(XumColor.destructive).padding(.bottom, 6)
            }
        }
    }
}

struct MemoryFile: Identifiable, Hashable {
    var id: String { path }
    let path: String
    let scope: String
    let description: String
    let pinned: Bool

    var name: String { MemoryCalls.scopeRelativeName(path) }

    init?(json: JSONValue) {
        guard let path = json["path"]?.string else { return nil }
        self.path = path
        scope = json["scope"]?.string ?? ""
        description = json["description"]?.string ?? ""
        pinned = json["pinned"]?.bool ?? false
    }
}

/// One memory file: read, edit with the sha precondition, pin, delete after a confirmation.
/// Settings opens it in a navigation stack (nil workspaceId); the Workspace Info panel pushes it
/// without one (the chat's workspaceId), where the Save button renders in the list instead.
struct MemoryFileView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let file: MemoryFile
    /// The chat's workspace id; nil keeps the Settings surface's global-only scope rules.
    let workspaceId: String?
    let changed: () async -> Void
    var inNavigationStack = true
    /// Runs after a delete; nil dismisses (a Settings NavigationLink pop).
    var onDeleted: (() -> Void)? = nil
    @State private var content: String?
    @State private var sha: String?
    @State private var draft: String?
    @State private var error: String?
    @State private var conflict = false
    @State private var confirmDelete = false
    @State private var pinned: Bool?
    @State private var saving = false

    private var s: ServerSettingsStore { model.serverSettings }

    var body: some View {
        List {
            if let content {
                Section {
                    TextEditor(text: Binding(get: { draft ?? content }, set: { draft = $0 }))
                        .font(.system(.callout, design: .monospaced))
                        .frame(minHeight: 320)
                        // The saved text replaces the draft: an edit typed meanwhile would be lost.
                        .disabled(saving)
                        .surfaceListRow()
                } footer: {
                    if conflict {
                        SettingsFooter("This file changed since you opened it. Reload to see the new version.").foregroundStyle(XumColor.warning)
                    } else if let error {
                        SettingsFooter(error).foregroundStyle(XumColor.destructive)
                    }
                }
                Section {
                    if !inNavigationStack {
                        Button("Save") { Task { await save() } }.disabled(draft == nil || draft == content || saving).surfaceListRow()
                    }
                    SettingSwitch(title: "Pinned", isOn: pinned ?? file.pinned) { on in
                        do {
                            _ = try await s.perform(MemoryCalls.setPinned(workspaceId, file.path, on))
                            pinned = on
                            await changed()
                        } catch { self.error = error.localizedDescription }
                    }
                    if conflict { Button("Reload") { Task { await load() } }.surfaceListRow() }
                    Button("Delete", role: .destructive) { confirmDelete = true }.surfaceListRow()
                }
            } else if let error {
                ContentUnavailableView {
                    Label("Couldn't load \(file.name)", systemImage: "exclamationmark.triangle")
                } description: { Text(error) } actions: {
                    Button("Try Again") { Task { await load() } }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle(file.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if inNavigationStack {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }.disabled(draft == nil || draft == content || saving)
                }
            }
        }
        .confirmationDialog("Delete \(file.name)?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                Task {
                    do {
                        _ = try await s.perform(MemoryCalls.delete(workspaceId, file.path))
                        await changed()
                        if let onDeleted { onDeleted() } else { dismiss() }
                    } catch { self.error = error.localizedDescription }
                }
            }
        }
        .task { await load() }
    }

    private func load() async {
        do {
            let res = try await s.perform(MemoryCalls.read(workspaceId, file.path))
            content = res["data"]?["content"]?.string ?? ""
            sha = res["data"]?["sha256"]?.string
            draft = nil
            conflict = false
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func save() async {
        guard let d = draft, !saving else { return }
        saving = true
        defer { saving = false }
        do {
            let res = try await s.performResult(MemoryCalls.save(workspaceId, file.path, content: d, expectedSha256: sha))
            if res["success"]?.bool == false {
                if res["error"]?["kind"]?.string == "conflict" { conflict = true } else { error = APIClient.resultError(res["error"]) }
                return
            }
            sha = res["data"]?["sha256"]?.string
            content = d
            draft = nil
            error = nil
            await changed()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
