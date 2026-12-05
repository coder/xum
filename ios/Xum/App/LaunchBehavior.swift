import Foundation

/// The server's `navigation.launchBehavior` (src/common/types/userPreferences.ts) on a cold
/// launch, mapped to this app's screens. The web's labels (GeneralSection.tsx): "dashboard" is
/// "Recent project" (here, the Workspaces list), "new-chat" is "New chat on recent project" and
/// "last-workspace" is "Last visited workspace".
enum LaunchTarget: Equatable {
    case list
    case newChat(projectPath: String)
    case workspace(String)

    /// A missing workspace or project falls back to the list, as the web falls back to "/".
    static func choose(behavior: String?, lastWorkspaceId: String?, workspaceExists: (String) -> Bool,
                       recentProjectPath: String?) -> LaunchTarget {
        switch behavior {
        case "last-workspace":
            if let id = lastWorkspaceId, workspaceExists(id) { return .workspace(id) }
            return .list
        case "new-chat":
            return recentProjectPath.map { .newChat(projectPath: $0) } ?? .list
        default:
            return .list
        }
    }

    /// The web's resolveFallbackWorkspaceScope: the project of the most recent listed workspace
    /// that is neither a scratch chat nor a sub-agent, else the first project.
    static func recentProjectPath(projects: [Project], workspaces: [Workspace],
                                  activity: [String: WorkspaceActivity]) -> String? {
        let paths = Set(projects.map(\.path))
        let candidates = workspaces.filter { !$0.isScratch && $0.parentWorkspaceId == nil && paths.contains($0.projectPath) }
        return WorkspaceListStore.sortByRecency(candidates, activity).first?.projectPath ?? projects.first?.path
    }
}
