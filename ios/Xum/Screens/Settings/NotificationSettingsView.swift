import SwiftUI
import UserNotifications

/// This iPhone > Notifications: the permission, one toggle per alert kind and the background check.
struct NotificationSettingsView: View {
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(AlertKind.finished.settingKey) private var finished = true
    @AppStorage(AlertKind.needsYou.settingKey) private var needsYou = true
    @AppStorage(AlertKind.failed.settingKey) private var failed = true
    @AppStorage(BackgroundCheck.enabledKey) private var background = true
    @AppStorage(BackgroundCheck.minutesKey) private var minutes = BackgroundCheck.defaultMinutes
    @AppStorage(BackgroundCheck.lastCheckKey) private var lastCheck = 0.0
    @State private var refreshStatus = UIBackgroundRefreshStatus.available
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
            backgroundSection
        }
        .surfaceList()
        .navigationTitle("Notifications")
        .navigationBarTitleDisplayMode(.inline)
        // Back from the Settings app with a changed permission.
        .task(id: scenePhase) {
            refreshStatus = UIApplication.shared.backgroundRefreshStatus
            await notifications.refreshAuthorization()
        }
    }

    static let footer = "While Xum is open, alerts arrive as things happen, except for the chat on screen. Finished turns alert only in chats with Notify on all responses on."

    static let backgroundFooter = "Xum has no push service. Instead, iOS wakes it now and then for one small request per server. iOS picks the moment, often later than the time above, and never after you force quit Xum."

    private var allowed: Bool { notifications.isAllowed }

    private var backgroundSection: some View {
        Section {
            Toggle(isOn: $background) {
                Text("Check in the background").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
            }
            .toggleStyle(.xumSwitch)
            .surfaceListRow(minHeight: 52)
            if background {
                Picker(selection: $minutes) {
                    ForEach(BackgroundCheck.minuteChoices, id: \.self) { Text(Self.intervalLabel($0)).tag($0) }
                } label: {
                    Text("At most every").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                }
                .pickerStyle(.menu)
                .surfaceListRow(minHeight: 52)
                if refreshStatus != .available {
                    ErrorAlertBox(message: "Background App Refresh is off for Xum", detail: "iOS will not wake Xum until it is on in the Settings app. Low Power Mode also turns it off.") {
                        openSettingsButton
                    }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                }
            }
        } header: {
            SectionLabel("While Xum is closed").textCase(nil).padding(.horizontal, -16)
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                Text(Self.backgroundFooter)
                if background, lastCheck > 0 {
                    Text("Last check: \(Date(timeIntervalSince1970: lastCheck).formatted(.relative(presentation: .named)))")
                }
            }
            .textStyle(.caption)
            .foregroundStyle(XumColor.contentSecondary)
        }
        .disabled(!allowed)
    }

    static func intervalLabel(_ minutes: Int) -> String {
        Duration.seconds(minutes * 60).formatted(.units(allowed: [.hours, .minutes], width: .wide))
    }

    private var openSettingsButton: some View {
        Button("Open Settings") {
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        }
        .buttonStyle(.plain)
        .textStyle(.callout)
        .foregroundStyle(XumColor.contentLink)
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
                    openSettingsButton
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
