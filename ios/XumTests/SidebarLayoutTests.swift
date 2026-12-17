import SwiftUI
import Testing
import UIKit
@testable import Xum

@MainActor
struct SidebarLayoutTests {
    @Test func sidebarRowsAlignTheirTimeWithOrWithoutADisclosure() throws {
        let activity = WorkspaceActivity(json: ["recency": .number(Date().addingTimeInterval(-180).timeIntervalSince1970 * 1000)])
        let workspace = try #require(Workspace(json: ["id": "app", "name": "App"]))
        func timeEdge(parent: Bool) throws -> Int {
            let row = WorkspaceRow(workspace: workspace, activity: activity, attention: nil, selected: false,
                                   diff: (1, 1), sidebar: true, disclosure: parent ? (false, {}) : nil)
                .frame(width: 344, height: 52)
                .environment(\.dynamicTypeSize, .large)
                .environment(\.colorScheme, .light)
            let image = try #require(ImageRenderer(content: row).cgImage)
            let width = image.width
            // Only the timestamp draws in the top trailing quarter. The chevron and diff sit below it.
            let top = try #require(image.cropping(to: CGRect(x: 0, y: 0, width: width, height: image.height / 2)))
            var alpha = [UInt8](repeating: 0, count: width * top.height * 4)
            try alpha.withUnsafeMutableBytes { buffer in
                let context = try #require(CGContext(data: buffer.baseAddress, width: width, height: top.height,
                                                     bitsPerComponent: 8, bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                                     bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
                context.draw(top, in: CGRect(x: 0, y: 0, width: width, height: top.height))
            }
            return try #require((width * 3 / 4..<width).last { x in
                (0..<top.height).contains { y in alpha[(y * width + x) * 4 + 3] > 128 }
            })
        }
        let parent = try timeEdge(parent: true)
        let leaf = try timeEdge(parent: false)
        #expect(abs(parent - leaf) <= 1)
    }

    @Test func labelledTabsFitInTheSidebar() {
        let tabs = SidebarTabs().environment(AppModel.shared)
        let size = UIHostingController(rootView: tabs).sizeThatFits(in: CGSize(width: 320, height: CGFloat.infinity))
        #expect(size.width <= 320)
        #expect(size.height == 56)
    }
}
