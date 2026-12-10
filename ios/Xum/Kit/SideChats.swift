import Foundation

/// RightSidebarOverview's "Side chats" list: the side chats of one chat, newest first. A side
/// chat outlives its sheet when the app dies with it open, and only this list can reopen or close
/// it from the phone (every other list hides side chats).
enum SideChats {
    struct Row: Identifiable, Equatable {
        let workspace: Workspace
        /// The chat's title, or SIDE_CHAT_INITIAL_TITLE while it has none.
        let label: String
        /// getSideChatOrdinals: `#n` (`#1` the oldest) when several rows share a label.
        let ordinal: String?
        var id: String { workspace.id }
    }

    static let initialTitle = "New chat"

    static func rows(of parentId: String, in workspaces: [Workspace]) -> [Row] {
        // The web compares the raw ISO strings, so ties and unparsable dates order as there.
        let chats = workspaces
            .filter { $0.isSideChat && $0.parentWorkspaceId == parentId }
            .sorted { ($0.raw["createdAt"]?.string ?? "") > ($1.raw["createdAt"]?.string ?? "") }
        let labels = chats.map { w in
            if let t = w.title, !t.isEmpty { return t }
            return initialTitle
        }
        var total: [String: Int] = [:]
        for label in labels { total[label, default: 0] += 1 }
        var seen: [String: Int] = [:]
        return zip(chats, labels).map { w, label in
            let count = total[label] ?? 0
            guard count > 1 else { return Row(workspace: w, label: label, ordinal: nil) }
            let met = seen[label] ?? 0
            seen[label] = met + 1
            return Row(workspace: w, label: label, ordinal: "#\(count - met)")
        }
    }
}
