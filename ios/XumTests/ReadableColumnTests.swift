import CoreGraphics
import Testing
@testable import Xum

/// The readable column's inset rule (IPAD-02): panes up to 752 pt keep the list margin, wider
/// ones centre a 720 pt column in themselves.
struct ReadableColumnTests {
    @Test(arguments: [
        (CGFloat(390), CGFloat(16)),
        (CGFloat(466), CGFloat(16)),
        (CGFloat(752), CGFloat(16)),
        (CGFloat(834), CGFloat(57)),
        (CGFloat(1006), CGFloat(143)),
    ])
    func theInsetCentresTheColumnPast752Points(width: CGFloat, inset: CGFloat) {
        #expect(XumMetrics.readableInset(in: width) == inset,
                "\(width) pt pane: expected \(inset), got \(XumMetrics.readableInset(in: width))")
    }

    @Test func bubblesLeaveRoomForAlignmentOnNarrowPanesAndStopGrowingOnWideOnes() {
        #expect(XumMetrics.userBubbleWidth(in: 440) == 330)
        #expect(XumMetrics.userBubbleWidth(in: 720) == 520)
    }
}
