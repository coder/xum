import SwiftUI

/// Server > Experiments (ExperimentsSection.tsx).
struct ExperimentsSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var desktopStatus: JSONValue?
    @State private var desktopLoading = false
    @State private var restarting = false
    @State private var desktopError: String?

    private static let configPages: [String: SettingsSearchSection] = [
        Experiment.configurableBindURL: .serverAccess,
        Experiment.memoryConsolidation: .memory,
        Experiment.artifacts: .sandbox,
        Experiment.voiceAssistant: .models,
        Experiment.autoModelRouting: .models,
    ]

    var body: some View {
        ServerSettingsPage(title: "Experiments") { s in
            Section {
                ForEach(ExperimentSettings.topLevel, id: \.id) { exp in
                    row(exp, s)
                    if s.experiment(exp.id) {
                        ForEach(ExperimentSettings.children(of: exp.id, enabled: s.experiment), id: \.id) { child in
                            row(child, s).padding(.leading, 16)
                        }
                    }
                    if exp.id == "portable-desktop", s.experiment(exp.id) {
                        portableDesktopWarning
                    }
                }
                if ExperimentSettings.topLevel.isEmpty {
                    Text("No experiments available at this time.").foregroundStyle(XumColor.contentSecondary)
                }
            } footer: { SettingsFooter("Experimental features that are still in development. Enable at your own risk.") }
        }
        .task(id: model.serverSettings.experiment("portable-desktop")) {
            if model.serverSettings.experiment("portable-desktop") { await loadDesktopStatus() } else { desktopStatus = nil; desktopError = nil }
        }
    }

    @ViewBuilder private func row(_ exp: ExperimentSettings.Definition, _ s: ServerSettingsStore) -> some View {
        let on = s.experiment(exp.id)
        SettingSwitch(title: exp.name, detail: exp.description, isOn: on) { v in
            // No optimistic state, as on the web: the switch shows the config read after the write.
            await s.send(ExperimentSettings.calls(toggling: exp.id, v))
        }
        .settingsAnchor(.experimentRow(exp.id))
        if on, let config = Self.configPages[exp.id] {
            NavigationLink { config.page.view } label: {
                Label("Configure in \(config.label)", systemImage: "gearshape").textStyle(.callout).foregroundStyle(XumColor.contentLink)
            }
            .surfaceListRow(minHeight: 44)
        }
    }

    @ViewBuilder private var portableDesktopWarning: some View {
        if ExperimentSettings.portableDesktopMissing(desktopStatus) {
            VStack(alignment: .leading, spacing: 8) {
                Text("The portabledesktop binary was not found in PATH, so Portable Desktop is currently disabled. Install it from https://github.com/coder/portabledesktop to enable this feature. If you installed it into a location that xum can already see, choose Check again. If you changed PATH after xum launched, restart xum to pick it up.")
                    .textStyle(.caption).foregroundStyle(XumColor.warning)
                HStack {
                    Button(desktopLoading ? "Checking..." : "Check again") { Task { await loadDesktopStatus() } }
                        .disabled(desktopLoading || restarting)
                    Button(restarting ? "Restarting..." : "Restart Xum") { Task { await restart() } }
                        .disabled(desktopLoading || restarting)
                }
                .buttonStyle(.bordered)
                if let desktopError { Text(desktopError).textStyle(.caption).foregroundStyle(XumColor.warning) }
            }
            .padding(.vertical, 6)
        }
    }

    private func loadDesktopStatus() async {
        desktopLoading = true
        desktopError = nil
        defer { desktopLoading = false }
        do { desktopStatus = try await model.serverSettings.perform(SettingsCall("desktop/getPrereqStatus")) } catch {
            desktopError = error.localizedDescription
        }
    }

    private func restart() async {
        restarting = true
        desktopError = nil
        defer { restarting = false }
        do {
            let r = try await model.serverSettings.perform(SettingsCall("general/restartApp"))
            if r["supported"]?.bool == false { desktopError = r["message"]?.string }
        } catch {
            desktopError = error.localizedDescription
        }
    }
}
