import Observation
import UIKit
import UserNotifications

/// Posts local alerts (there is no push; `BackgroundCheck` covers a closed app) and routes a tapped alert to its chat.
@Observable
final class LocalNotifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = LocalNotifications()

    private(set) var authorization: UNAuthorizationStatus = .notDetermined
    /// Opens a workspace on a server; set by AppModel. A tap before it is set waits here.
    var open: ((_ workspaceId: String, _ serverId: String?) -> Void)? {
        didSet { if let pendingOpen, let open { open(pendingOpen.0, pendingOpen.1); self.pendingOpen = nil } }
    }
    private var pendingOpen: (String, String?)?

    var isAllowed: Bool {
        switch authorization {
        case .authorized, .provisional, .ephemeral: true
        default: false
        }
    }

    private var center: UNUserNotificationCenter { .current() }

    /// Must run before launch finishes, so a tap that launches the app reaches the delegate.
    func activate() {
        center.delegate = self
        Task { await refreshAuthorization() }
    }

    func refreshAuthorization() async {
        authorization = await center.notificationSettings().authorizationStatus
    }

    func requestAuthorization() async {
        _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        await refreshAuthorization()
    }

    func post(_ alert: LocalAlert, serverId: String?) {
        let content = UNMutableNotificationContent()
        content.title = alert.title
        content.body = alert.body
        content.sound = .default
        content.threadIdentifier = alert.workspaceId
        var info: [String: String] = ["workspaceId": alert.workspaceId, "kind": alert.kind.rawValue]
        if let serverId { info["serverId"] = serverId }
        content.userInfo = info
        center.add(UNNotificationRequest(identifier: alert.identifier, content: content, trigger: nil))
    }

    /// Alerts are decided against what is on screen before they are posted, so one that arrives
    /// while the app is open still shows.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    /// The completion-handler form, finished on the main actor: UIKit asserts unless the handler
    /// runs on the main thread, and the async variant's thunk does not ensure that (a crash on tap).
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let workspaceId = info["workspaceId"] as? String
        let serverId = info["serverId"] as? String
        // UIKit hands the handler over on its own queue and only asks that it runs once.
        nonisolated(unsafe) let completionHandler = completionHandler
        Task { @MainActor in
            if let workspaceId {
                if let open = self.open { open(workspaceId, serverId) } else { self.pendingOpen = (workspaceId, serverId) }
            }
            completionHandler()
        }
    }
}
