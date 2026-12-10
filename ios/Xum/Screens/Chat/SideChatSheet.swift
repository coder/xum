import SwiftUI

/// A /side chat over its main chat, as the web shows one where its sidebar does not fit
/// (SideChatBanner): the main chat's state above the side chat's own transcript and composer.
/// Closing discards it, so a swipe cannot close it by accident.
struct SideChatSheet: View {
    let workspace: Workspace
    let parentId: String
    let onClose: () -> Void
    /// The side chat left the list without this sheet closing it.
    let onGone: () -> Void

    @Environment(AppModel.self) private var model

    private var parentWorking: Bool { model.list?.activity[parentId]?.streaming == true }
    private var parentTitle: String { model.list?.workspace(parentId)?.displayName ?? "main chat" }

    var body: some View {
        NavigationStack {
            ChatView(workspaceId: workspace.id)
                .safeAreaInset(edge: .top, spacing: 0) { banner }
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Close", systemImage: "xmark", action: onClose)
                            .keyboardShortcut("w", modifiers: .command)
                    }
                }
        }
        // The sheet is a phone-width column on every device: the chat's regular-width side panel
        // does not fit in it.
        .environment(\.horizontalSizeClass, .compact)
        .interactiveDismissDisabled()
        .xumPresentationTheme()
        // Archiving or removing the main chat discards its side chats on the server.
        .onChange(of: model.list?.workspace(workspace.id) == nil) { _, gone in if gone { onGone() } }
    }

    private var banner: some View {
        HStack(spacing: 6) {
            Image(systemName: "bubble.left.and.bubble.right")
                .font(.system(size: 12))
                .foregroundStyle(XumColor.contentSecondary)
            Text("Side chat")
                .textStyle(.caption)
                .fontWeight(.semibold)
                .foregroundStyle(XumColor.contentPrimary)
            Text("\(parentWorking ? "Main chat is working" : "Main chat is idle") · \(parentTitle)")
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary)
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(XumColor.surfaceSecondary)
        .overlay(alignment: .bottom) { Rectangle().fill(XumColor.border).frame(height: 1) }
    }
}
