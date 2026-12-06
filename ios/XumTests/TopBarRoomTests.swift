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
        let reader = TopBarRoomReader.ReaderView(frame: CGRect(x: 0, y: 0, width: 300, height: 100))
        #expect(reader.measuredRoom() == nil)
        window.addSubview(reader)
        #expect(reader.measuredRoom() == 300)
        reader.frame.size.width = 200
        #expect(reader.measuredRoom() == 200)
    }
}
