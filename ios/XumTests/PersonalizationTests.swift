import SwiftUI
import Testing
@testable import Xum

struct ThemeResolutionTests {
    @Test(arguments: [
        ("auto", nil as ColorScheme?, XumPalette.coder),
        ("light", .light, .coder),
        ("dark", .dark, .coder),
        ("flexoki-light", .light, .flexoki),
        ("flexoki-dark", .dark, .flexoki),
    ])
    func followsTheServerByDefault(server: String, scheme: ColorScheme?, palette: XumPalette) {
        let expected = ResolvedTheme(colorScheme: scheme, palette: palette)
        #expect(ResolvedTheme.resolve(serverTheme: server, override: nil) == expected)
        #expect(ResolvedTheme.resolve(serverTheme: server, override: Appearance.server.rawValue) == expected)
    }

    @Test func missingOrUnknownServerThemeIsAuto() {
        let auto = ResolvedTheme(colorScheme: nil, palette: .coder)
        #expect(ResolvedTheme.resolve(serverTheme: nil, override: nil) == auto)
        #expect(ResolvedTheme.resolve(serverTheme: "solarized", override: nil) == auto)
    }

    @Test func overrideReplacesTheServerTheme() {
        #expect(ResolvedTheme.resolve(serverTheme: "flexoki-dark", override: "light") == ResolvedTheme(colorScheme: .light, palette: .coder))
        #expect(ResolvedTheme.resolve(serverTheme: "light", override: "flexoki-dark") == ResolvedTheme(colorScheme: .dark, palette: .flexoki))
    }

    /// "system" is what this setting stored before it could follow the server: it still follows the OS.
    @Test func legacySystemOverrideFollowsTheOS() {
        #expect(ResolvedTheme.resolve(serverTheme: "dark", override: "system") == ResolvedTheme(colorScheme: nil, palette: .coder))
    }

    @Test func unreadableOverrideFollowsTheServer() {
        #expect(ResolvedTheme.resolve(serverTheme: "dark", override: "sepia") == ResolvedTheme(colorScheme: .dark, palette: .coder))
    }
}

struct LaunchTargetTests {
    private static func ws(_ id: String, project: String, scratch: Bool = false, parent: String? = nil,
                           created: String) -> Workspace {
        var json: [String: JSONValue] = ["id": .string(id), "projectPath": .string(project), "createdAt": .string(created)]
        if scratch { json["kind"] = "scratch" }
        if let parent { json["parentWorkspaceId"] = .string(parent) }
        return Workspace(json: .object(json))!
    }

    private static func choose(_ behavior: String?, last: String? = "w1", exists: Bool = true, recent: String? = "/p") -> LaunchTarget {
        LaunchTarget.choose(behavior: behavior, lastWorkspaceId: last, workspaceExists: { _ in exists }, recentProjectPath: recent)
    }

    @Test func dashboardAndUnknownStayOnTheList() {
        #expect(Self.choose("dashboard") == .list)
        #expect(Self.choose(nil) == .list)
        #expect(Self.choose("analytics") == .list)
    }

    @Test func lastWorkspaceReopensItWhileItExists() {
        #expect(Self.choose("last-workspace") == .workspace("w1"))
        #expect(Self.choose("last-workspace", exists: false) == .list)
        #expect(Self.choose("last-workspace", last: nil) == .list)
    }

    @Test func newChatOpensTheComposerOnTheRecentProject() {
        #expect(Self.choose("new-chat") == .newChat(projectPath: "/p"))
        #expect(Self.choose("new-chat", recent: nil) == .list)
    }

    @Test func recentProjectSkipsScratchChatsAndSubAgents() {
        let projects = [Project(path: "/a", name: "a"), Project(path: "/b", name: "b")]
        let workspaces = [
            Self.ws("old", project: "/a", created: "2026-01-01T00:00:00.000Z"),
            Self.ws("new", project: "/b", created: "2026-02-01T00:00:00.000Z"),
            Self.ws("scratch", project: "/a", scratch: true, created: "2026-03-01T00:00:00.000Z"),
            Self.ws("child", project: "/a", parent: "old", created: "2026-03-02T00:00:00.000Z"),
        ]
        #expect(LaunchTarget.recentProjectPath(projects: projects, workspaces: workspaces, activity: [:]) == "/b")
    }

    @Test func recentProjectFallsBackToTheFirstProject() {
        let projects = [Project(path: "/a", name: "a"), Project(path: "/b", name: "b")]
        #expect(LaunchTarget.recentProjectPath(projects: projects, workspaces: [], activity: [:]) == "/a")
        #expect(LaunchTarget.recentProjectPath(projects: [], workspaces: [], activity: [:]) == nil)
    }
}
