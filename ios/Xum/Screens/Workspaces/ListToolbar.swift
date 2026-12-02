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
                    Image(systemName: "plus")
                }
                .accessibilityLabel("New chat")
                .disabled(model.list == nil || model.currentOffline)
            }
        }
    }
}
