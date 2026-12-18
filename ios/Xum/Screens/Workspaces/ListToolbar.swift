import SwiftUI

struct ListToolbar: ToolbarContent {
    @Environment(AppModel.self) private var model
    @Environment(\.inSidebar) private var sidebar
    var newChat = true

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            if sidebar && model.tab != .workspaces {
                Button { model.tab = .workspaces } label: {
                    Label(model.tab == .search ? "Cancel" : "Workspaces", systemImage: "chevron.backward")
                }
                .keyboardShortcut("1", modifiers: .command)
            } else {
                ServerMenuButton(trailing: sidebar ? .sidebar : newChat ? .newChat : .none)
            }
        }
        if sidebar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                let badge = model.list?.summary.badge ?? 0
                Button { model.tab = .inbox } label: {
                    Label("Inbox", systemImage: model.tab == .inbox ? "tray.fill" : "tray")
                }
                .badge(badge)
                .accessibilityValue(badge > 0 ? "\(badge) need you" : "")
                .accessibilityAddTraits(model.tab == .inbox ? .isSelected : [])
                .keyboardShortcut("2", modifiers: .command)
                Button { model.tab = .settings } label: {
                    Label("Settings", systemImage: model.tab == .settings ? "gearshape.fill" : "gearshape")
                }
                .accessibilityAddTraits(model.tab == .settings ? .isSelected : [])
                .keyboardShortcut("3", modifiers: .command)
            }
        }
        if newChat {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    model.sheet = .newChat(projectPath: nil)
                } label: {
                    // A Label, not a bare Image: if the bar ever overflows, the system menu shows
                    // this title and icon instead of an untitled row.
                    Label("New chat", systemImage: "plus")
                }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(model.list == nil || model.currentOffline)
            }
        }
    }
}

extension View {
    /// A large title stretched down on pull to refresh, taking the pinned filter with it. Keep
    /// the title for VoiceOver and the back button.
    func listTabTitle() -> some View {
        navigationBarTitleDisplayMode(.inline).toolbar(removing: .title)
    }
}
