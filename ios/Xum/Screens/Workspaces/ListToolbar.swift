import SwiftUI

/// The top of every list tab: the server menu leading, New chat trailing, as toolbar items so
/// the bar stays put while the rows scroll.
struct ListToolbar: ToolbarContent {
    @Environment(AppModel.self) private var model
    var newChat = true

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) { ServerMenuButton(sharesBar: newChat) }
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
    /// The list tabs show no title: the tab bar already names them, and a large title stretched
    /// down with the rows on pull to refresh, taking the pinned filter with it (Mike). The title
    /// stays set for VoiceOver and the back button.
    func listTabTitle() -> some View {
        navigationBarTitleDisplayMode(.inline).toolbar(removing: .title)
    }
}
