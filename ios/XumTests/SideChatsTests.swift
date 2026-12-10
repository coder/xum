import Foundation
import Testing
@testable import Xum

@MainActor
struct SideChatsTests {
    private func side(_ id: String, of parent: String, title: String? = nil, createdAt: String) -> Workspace {
        var o = workspaceJSON(id, title: title, createdAt: createdAt).object!
        o["sideChatParentWorkspaceId"] = .string(parent)
        return Workspace(json: .object(o))!
    }

    /// The web's getOverviewSideChats: only this chat's side chats (not its sub-agents or another
    /// chat's side chats), newest first.
    @Test func listsOnlyThisChatsSideChatsNewestFirst() {
        let all = [
            Workspace(json: workspaceJSON("w"))!,
            side("old", of: "w", title: "Ideas", createdAt: "2026-12-01T00:00:00.000Z"),
            Workspace(json: workspaceJSON("agent", parent: "w", createdAt: "2026-12-03T00:00:00.000Z"))!,
            side("other", of: "x", createdAt: "2026-12-04T00:00:00.000Z"),
            side("new", of: "w", title: "Naming", createdAt: "2026-12-02T00:00:00.000Z"),
        ]
        let rows = SideChats.rows(of: "w", in: all)
        #expect(rows.map(\.id) == ["new", "old"])
        #expect(rows.map(\.label) == ["Naming", "Ideas"])
        #expect(rows.allSatisfy { $0.ordinal == nil })
    }

    /// Untitled side chats read "New chat" and are told apart by `#n`, the oldest `#1`, so a
    /// number stays with its chat as newer ones arrive.
    @Test func untitledSideChatsShareTheInitialTitleWithOrdinals() {
        let all = [
            side("a", of: "w", createdAt: "2026-12-01T00:00:00.000Z"),
            side("b", of: "w", title: "", createdAt: "2026-12-02T00:00:00.000Z"),
            side("c", of: "w", title: "Ideas", createdAt: "2026-12-03T00:00:00.000Z"),
            side("d", of: "w", createdAt: "2026-12-04T00:00:00.000Z"),
        ]
        let rows = SideChats.rows(of: "w", in: all)
        #expect(rows.map(\.id) == ["d", "c", "b", "a"])
        #expect(rows.map(\.label) == ["New chat", "Ideas", "New chat", "New chat"])
        #expect(rows.map(\.ordinal) == ["#3", nil, "#2", "#1"])
    }
}
