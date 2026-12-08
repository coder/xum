import SwiftUI

/// The workspace's "Configure heartbeat" dialog (WorkspaceHeartbeatModal.tsx).
struct WorkspaceHeartbeatSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var editor: WorkspaceHeartbeatEditor
    @FocusState private var intervalFocused: Bool

    init(workspaceId: String, client: APIClient) {
        _editor = State(initialValue: WorkspaceHeartbeatEditor(workspaceId: workspaceId) { try await client.call($0, $1) })
    }

    var body: some View {
        @Bindable var editor = editor
        NavigationStack {
            Group {
                if editor.loading {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    form($editor.form)
                }
            }
            .background(XumColor.surfacePrimary.ignoresSafeArea())
            .navigationTitle("Configure heartbeat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(editor.saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        Task { if await editor.save() { dismiss() } }
                    }
                    .disabled(!editor.canSave)
                }
            }
        }
        .task { await editor.load() }
    }

    private func form(_ form: Binding<WorkspaceHeartbeatForm>) -> some View {
        let draft = form.wrappedValue
        return List {
            Section {
                Toggle(isOn: form.enabled) {
                    SettingTitle(title: "Enable heartbeats", detail: "Keep this workspace eligible for future background heartbeat follow-ups.")
                }
                .toggleStyle(.xumSwitch)
                .surfaceListRow(minHeight: 64)
            } header: {
                SettingsFooter(intro).textCase(nil).padding(.horizontal, -16).padding(.bottom, 6)
            }
            Section {
                HStack(spacing: 8) {
                    SettingTitle(title: "Interval", detail: "Heartbeat cadence in minutes.")
                    Spacer()
                    TextField(String(HeartbeatSettings.defaultMinutes), text: form.intervalMinutes)
                        .textStyle(.code, size: 14)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .frame(width: 64)
                        .focused($intervalFocused)
                        .disabled(draft.useDefaultInterval)
                        .foregroundStyle(draft.useDefaultInterval ? XumColor.contentSecondary : XumColor.contentPrimary)
                        .accessibilityLabel("Heartbeat interval in minutes")
                    Text("min").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                .surfaceListRow(minHeight: 64)
                Toggle(isOn: Binding(get: { draft.useDefaultInterval }, set: { editor.setUseDefaultInterval($0) })) {
                    SettingTitle(title: useDefaultLabel)
                }
                .toggleStyle(.xumSwitch)
                .surfaceListRow(minHeight: 50)
            } footer: {
                if let e = draft.validationError { SettingsFooter(e).foregroundStyle(XumColor.destructive) }
            }
            Section {
                picker("Trigger", detail: "Choose how the heartbeat countdown is anchored.", selection: form.trigger) {
                    ForEach(WorkspaceHeartbeatForm.Trigger.allCases, id: \.self) { Text($0.label).tag($0) }
                }
            } footer: {
                SettingsFooter(draft.trigger.helper)
            }
            Section {
                picker("When busy", detail: "What happens when a heartbeat fires while the workspace is busy.", selection: form.whenBusy) {
                    Text("Default (\(draft.defaultWhenBusy.label))").tag(WorkspaceHeartbeatForm.WhenBusy?.none)
                    ForEach(WorkspaceHeartbeatForm.WhenBusy.allCases, id: \.self) { Text($0.label).tag(Optional($0)) }
                }
            } footer: {
                SettingsFooter(draft.effectiveWhenBusy.helper)
            }
            Section {
                picker("Context", detail: "Choose whether heartbeats reuse, compact, or reset request context.", selection: form.contextMode) {
                    ForEach(WorkspaceHeartbeatForm.ContextMode.allCases, id: \.self) { Text($0.label).tag($0) }
                }
            } footer: {
                SettingsFooter(draft.contextMode.helper)
            }
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    SettingTitle(title: "Message", detail: "Leave empty to use the default heartbeat message.")
                    TextField(editor.defaultPrompt ?? WorkspaceHeartbeatEditor.builtInPrompt, text: form.message, axis: .vertical)
                        .textStyle(.body)
                        .lineLimit(4...12)
                }
                .padding(.vertical, 6)
                .surfaceListRow(minHeight: 64)
            } footer: {
                if let e = editor.error { SettingsFooter(e).foregroundStyle(XumColor.destructive) }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .disabled(editor.saving)
        .onChange(of: intervalFocused) { _, focused in if !focused { editor.form.clampInterval() } }
    }

    private func picker<V: Hashable, Options: View>(_ title: String, detail: String, selection: Binding<V>,
                                                    @ViewBuilder options: () -> Options) -> some View {
        Picker(selection: selection, content: options) {
            SettingTitle(title: title, detail: detail)
        }
        .pickerStyle(.menu)
        .tint(XumColor.contentSecondary)
        .surfaceListRow(minHeight: 64)
    }

    /// The web names the global default only when the config loaded (#5704).
    private var intro: String {
        let range = "Schedule future background follow-ups for this workspace. Valid range: \(WorkspaceHeartbeatForm.minMinutes) to \(WorkspaceHeartbeatForm.maxMinutes) minutes."
        guard let ms = editor.defaultIntervalMs else { return range }
        return "\(range) Workspaces without their own interval use \(WorkspaceHeartbeatForm.formatMinutes(ms)) minutes."
    }

    private var useDefaultLabel: String {
        guard let ms = editor.defaultIntervalMs else { return "Use the global default" }
        return "Use the global default (\(WorkspaceHeartbeatForm.formatMinutes(ms)) min)"
    }
}
