import SwiftUI
import UserNotifications

/// This iPhone > Notifications: the permission and one toggle per alert kind.
struct NotificationSettingsView: View {
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(AlertKind.finished.settingKey) private var finished = true
    @AppStorage(AlertKind.needsYou.settingKey) private var needsYou = true
    @AppStorage(AlertKind.failed.settingKey) private var failed = true
    private var notifications: LocalNotifications { .shared }

    var body: some View {
        List {
            permissionSection
            Section {
                toggle(.needsYou, $needsYou)
                toggle(.finished, $finished)
                toggle(.failed, $failed)
            } header: {
                SectionLabel("Notify me when").textCase(nil).padding(.horizontal, -16)
            } footer: {
                Text(Self.footer)
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
            }
            .disabled(!allowed)
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Notifications")
        .navigationBarTitleDisplayMode(.inline)
        // Back from the Settings app with a changed permission.
        .task(id: scenePhase) { await notifications.refreshAuthorization() }
    }

    static let footer = "Xum has no push service. It watches your workspaces while it is open on this iPhone: once you leave it and iOS suspends it, turns that end are not announced, then or later. The chat on screen never alerts."

    private var allowed: Bool {
        switch notifications.authorization {
        case .authorized, .provisional, .ephemeral: true
        default: false
        }
    }

    @ViewBuilder private var permissionSection: some View {
        switch notifications.authorization {
        case .notDetermined:
            Section {
                Button {
                    Task { await notifications.requestAuthorization() }
                } label: {
                    ActionLabel(title: "Allow Notifications", systemImage: "bell.badge")
                }
                .primaryActionStyle(controlSize: .large)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            } footer: {
                Text("Xum asks iOS once. You can change it later in the Settings app.")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
            }
        case .denied:
            Section {
                ErrorAlertBox(message: "Notifications are off for Xum", detail: "Turn them on in the Settings app to get these alerts.") {
                    Button("Open Settings") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                    }
                    .buttonStyle(.plain)
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentLink)
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            }
        default:
            EmptyView()
        }
    }

    private func toggle(_ kind: AlertKind, _ isOn: Binding<Bool>) -> some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: 2) {
                Text(kind.label).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Text(kind.detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
        }
        .toggleStyle(.xumSwitch)
        .surfaceListRow(minHeight: 64)
    }

    /// The Settings row's value: the kinds that alert, or Off.
    static func summary(_ enabled: Set<AlertKind>, authorization: UNAuthorizationStatus) -> String {
        guard authorization == .authorized || authorization == .provisional || authorization == .ephemeral else { return "Off" }
        let words: [(AlertKind, String)] = [(.finished, "done"), (.needsYou, "needs you"), (.failed, "failed")]
        let on = words.filter { enabled.contains($0.0) }.map(\.1)
        guard let first = on.first else { return "Off" }
        return ([first.prefix(1).uppercased() + first.dropFirst()] + on.dropFirst()).joined(separator: ", ")
    }
}
