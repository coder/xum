import SwiftUI

/// The web's Compaction Settings dialog in the info panel's Stats tab: the usage threshold of the
/// context model, its 1M context switch and the project's idle compaction.
struct CompactionSettingsCard: View {
    /// The model whose threshold this edits: the streaming model, else the composer's.
    let model: String?
    let projectPath: String?
    let workspaceId: String

    @Environment(AppModel.self) private var app
    @State private var draftStop: Double?
    @State private var dragging = false
    @State private var idle: IdleCompactionStore?

    private var settings: ServerSettingsStore { app.serverSettings }
    private var preferences: JSONValue { app.serverConfig?["userPreferences"] ?? [:] }
    private var providers: JSONValue? { app.providersConfig }
    private var rollover: Bool { CompactionSettings.rolloverEnabled(app.serverConfig?["experiments"]) }
    private var threshold: Int { CompactionSettings.threshold(preferences, model: model) }
    private var supports1M: Bool { model.map { ModelSettings.supports1MContext($0, providers) } ?? false }
    private var uses1M: Bool { supports1M && model.map { ModelSettings.has1MContext(preferences, $0, providers) } == true }

    private var contextLimit: Int? {
        model.flatMap { CompactionSettings.contextLimit($0, providers: providers, use1M: uses1M) }
    }

    private var shownThreshold: Int {
        draftStop.map { CompactionSettings.threshold(atStop: Int($0.rounded())) } ?? threshold
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // The sheet covers the chat's banner for the same failure.
            if let failure = settings.chatSaveFailure(in: workspaceId) {
                Text(failure.text)
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.destructive)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .contentShape(Rectangle())
                    .onTapGesture { settings.dismissChatSaveFailure(failure.id) }
                    .accessibilityHint("Dismisses the error")
                Divider().overlay(XumColor.border).padding(.leading, 14)
            }
            if contextLimit != nil {
                thresholdRow
                Divider().overlay(XumColor.border).padding(.leading, 14)
            }
            if supports1M, let model {
                Toggle(isOn: Binding(get: { uses1M }, set: { _ in
                    Task { await settings.setPreference(["ai", "providerOptions", "anthropic"],
                                                        ModelSettings.toggling1MContext(preferences, model, providers), from: .chat(workspaceId)) }
                })) {
                    SettingTitle(title: "1M context (beta)", detail: "For \(ModelName.display(model))")
                }
                .toggleStyle(.xumSwitch)
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                Divider().overlay(XumColor.border).padding(.leading, 14)
            }
            if let idle {
                idleRows(idle)
                Divider().overlay(XumColor.border).padding(.leading, 14)
            }
            Text("Run `/compact` to compact now: `-m model` picks the model, `-t tokens` caps the output, and a follow-up message goes on the next line.\nUsage threshold saved per model\(projectPath == nil ? "" : "; idle timer saved per project").")
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
        }
        .task {
            if settings.loadedServerID != app.servers.currentID { await settings.load(serverID: app.servers.currentID) }
        }
        .task(id: projectPath) {
            guard let projectPath else { idle = nil; return }
            let server = app.servers.currentID
            let store = IdleCompactionStore(projectPath: projectPath, isCurrent: { [app] in app.servers.currentID == server }) {
                [settings] in try await settings.perform($0)
            }
            idle = store
            await store.load()
        }
    }

    private var thresholdRow: some View {
        let label = CompactionSettings.label(shownThreshold, rollover: rollover, contextLimit: contextLimit)
        return VStack(alignment: .leading, spacing: 6) {
            SettingTitle(title: label, detail: model.map { "Saved for \(ModelName.display($0))" })
            Slider(value: Binding(get: { draftStop ?? Double(CompactionSettings.stop(for: threshold)) }, set: { v in
                draftStop = v
                // VoiceOver adjusts without a drag.
                if !dragging { commitThreshold() }
            }), in: 0...Double(CompactionSettings.offStop), step: 1) { editing in
                dragging = editing
                if !editing { commitThreshold() }
            }
            .tint(XumColor.contentPrimary)
            .accessibilityLabel("Usage threshold")
            .accessibilityValue(shownThreshold >= CompactionSettings.disabledThreshold ? "Off" : "\(shownThreshold) percent")
            HStack {
                Text("0%")
                Spacer()
                Text("Off")
            }
            .textStyle(.meta)
            .foregroundStyle(XumColor.contentSecondary)
            .accessibilityHidden(true)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func commitThreshold() {
        guard let stop = draftStop else { return }
        let value = CompactionSettings.threshold(atStop: Int(stop.rounded()))
        guard value != threshold else { draftStop = nil; return }
        Task {
            await settings.setPreference(CompactionSettings.thresholdPath(model), .number(Double(value)), from: .chat(workspaceId))
            if draftStop == stop, !dragging { draftStop = nil }
        }
    }

    @ViewBuilder private func idleRows(_ idle: IdleCompactionStore) -> some View {
        Toggle(isOn: Binding(get: { idle.hours != nil }, set: { on in Task { await idle.setEnabled(on) } })) {
            SettingTitle(title: "Idle compaction", detail: "Auto-compact after workspace inactivity")
        }
        .toggleStyle(.xumSwitch)
        .disabled(!idle.loaded)
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        if let hours = idle.hours {
            Stepper(value: Binding(get: { hours }, set: { h in Task { await idle.set(h) } }), in: 1...CompactionSettings.maxIdleHours) {
                Text("After \(hours) \(hours == 1 ? "hour" : "hours")")
                    .textStyle(.callout, size: 15)
                    .monospacedDigit()
                    .foregroundStyle(XumColor.contentPrimary)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 46)
        }
    }
}
