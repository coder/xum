import SwiftUI

/// The label the demo carries wherever a server's name or status shows, so none of its screens
/// is taken for a real server.
struct DemoChip: View {
    var body: some View {
        Text(DemoServer.name)
            .textStyle(.meta)
            .fontWeight(.semibold)
            .foregroundStyle(XumColor.gitModified)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(XumColor.surfaceOrange, in: Capsule())
            .fixedSize()
    }
}

extension DemoServer {
    /// What stands where a real server shows its address.
    nonisolated static let summary = "Sample data in the app, no server"
}

extension AppModel {
    var inDemo: Bool { servers.current?.isDemo == true }
}
