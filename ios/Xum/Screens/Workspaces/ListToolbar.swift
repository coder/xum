import SwiftUI

/// The top of every list tab: the server menu leading, New chat trailing. Toolbar items, so the
/// bar stays put and the large title collapses the system way.
struct ListToolbar: ToolbarContent {
    @Environment(AppModel.self) private var model
    var newChat = true

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) { ServerMenuButton() }
        if newChat {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    model.sheet = .newChat(projectPath: nil)
                } label: {
                    // A Label, not a bare Image: if the bar ever overflows, the system menu shows
                    // this title and icon instead of an untitled row.
                    Label("New chat", systemImage: "plus")
                }
                .disabled(model.list == nil || model.currentOffline)
            }
        }
    }
}
