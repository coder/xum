import SwiftUI
import Testing
@testable import Xum

/// The queued card shows the message as the web's QueuedMessage does: wrapped, not cut to one
/// line while the dock has room below it.
@MainActor
struct QueuedDockLayoutTests {
    private func height(_ text: String, reviews: [JSONValue]) throws -> CGFloat {
        let event: JSONValue = [
            "type": "queued-message-changed", "workspaceId": "ws", "queuedMessages": [.string(text)],
            "displayText": .string(text), "sendIds": [], "fileParts": [], "reviews": .array(reviews),
        ]
        let queued = try #require(QueuedMessage(event: event))
        let dock = QueuedDock(queued: queued, sendingNow: false, canSendNow: true, onSendNow: {}, onRemove: {},
                              onEdit: {}, onMode: { _ in })
        return UIHostingController(rootView: dock).sizeThatFits(in: CGSize(width: 370, height: CGFloat.infinity)).height
    }

    @Test(arguments: [false, true])
    func aLongQueuedMessageWrapsInsteadOfBeingCut(withNote: Bool) throws {
        let note: [JSONValue] = withNote ? [["filePath": "math.ts", "lineRange": "+3", "selectedCode": "x", "userNote": "Rename this"]] : []
        let short = try height("Queued", reviews: note)
        let long = try height("Queued with note, then rename the helper", reviews: note)
        #expect(long > short)
    }
}
