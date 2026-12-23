import SwiftUI
import Testing
@testable import Xum

@MainActor
struct TopBarRoomTests {
    /// The sidebar's bar is the column's width, not the window's: a room taken from the window
    /// let a long server name push the sidebar's items into "...".
    @Test func roomFollowsTheMeasuredViewNotTheWindow() throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 600, height: 400)
        let reader = WindowMetricReader.ReaderView(frame: CGRect(x: 0, y: 0, width: 300, height: 100))
        reader.metric = .topBarRoom
        #expect(reader.measurement() == nil)
        window.addSubview(reader)
        #expect(reader.measurement() == 300)
        reader.frame.size.width = 200
        #expect(reader.measurement() == 200)
        reader.metric = .height
        #expect(reader.measurement() == 400)
    }
}
