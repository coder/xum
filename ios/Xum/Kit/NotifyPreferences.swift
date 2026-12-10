import Foundation

/// The web's notify-on-response preferences (WorkspaceMenuBar.tsx) as merge patches and readers:
/// per workspace `notifications.notifyOnResponseByWorkspace[id]`, per project
/// `workspaceCreation.byProject[scope].notifyOnResponseAutoEnable`. A missing entry is off, and a
/// write of `false` sends `null` like the web (`enabled || null`), which removes the entry.
enum NotifyPreferences {
    static let scratchScope = "_scratch"

    /// WorkspaceMenuBar's notificationScope: scratch chats sit under the `_scratch` project.
    static func autoEnableScope(_ workspace: Workspace) -> String {
        workspace.isScratch ? scratchScope : workspace.projectPath
    }

    static func setWorkspacePatch(_ workspaceId: String, _ enabled: Bool) -> JSONValue {
        ["notifications": ["notifyOnResponseByWorkspace": [workspaceId: enabled ? .bool(true) : .null]]]
    }

    static func setAutoEnablePatch(_ scope: String, _ enabled: Bool) -> JSONValue {
        ["workspaceCreation": ["byProject": [scope: ["notifyOnResponseAutoEnable": enabled ? .bool(true) : .null]]]]
    }

    static func workspaceEnabled(_ config: JSONValue?, _ workspaceId: String) -> Bool {
        config?["userPreferences"]?["notifications"]?["notifyOnResponseByWorkspace"]?[workspaceId]?.bool == true
    }

    static func autoEnable(_ config: JSONValue?, _ scope: String) -> Bool {
        config?["userPreferences"]?["workspaceCreation"]?["byProject"]?[scope]?["notifyOnResponseAutoEnable"]?.bool == true
    }
}
