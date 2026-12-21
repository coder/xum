import Foundation
import Testing
@testable import Xum

/// IPAD-11's sidebar yield as a pure function of the detail pane width, and IPAD-12's
/// Opt-Cmd-Up/Down step through the visible workspace order.
struct SidePanelYieldTests {
    /// The pane widths the layout spec's worked widths name, where the panel plus the chat
    /// decide: 834 pt portrait with the sidebar yields, 1194 and 1366 pt landscape keep it.
    /// An unmeasured pane (0) keeps the sidebar: the first panel opens before the width lands.
    @Test func yieldFollowsThePaneWidth() {
        #expect(!XumMetrics.shouldYieldSidebar(detailWidth: 0))
        #expect(XumMetrics.shouldYieldSidebar(detailWidth: 474))
        #expect(XumMetrics.shouldYieldSidebar(detailWidth: 799))
        #expect(!XumMetrics.shouldYieldSidebar(detailWidth: 800))
        #expect(!XumMetrics.shouldYieldSidebar(detailWidth: 834))
        #expect(!XumMetrics.shouldYieldSidebar(detailWidth: 1006))
    }

    @Test func neighborStepsThroughTheVisibleOrderAndStopsAtItsEnds() {
        let order = ["a", "b", "c"]
        #expect(WorkspaceListStore.neighbor(of: "a", in: order, step: 1) == "b")
        #expect(WorkspaceListStore.neighbor(of: "b", in: order, step: -1) == "a")
        #expect(WorkspaceListStore.neighbor(of: "c", in: order, step: 1) == nil)
        #expect(WorkspaceListStore.neighbor(of: "a", in: order, step: -1) == nil)
        #expect(WorkspaceListStore.neighbor(of: nil, in: order, step: 1) == "a")
        #expect(WorkspaceListStore.neighbor(of: nil, in: order, step: -1) == "c")
        // The workspace on screen left the list (archived): Down opens the first row.
        #expect(WorkspaceListStore.neighbor(of: "gone", in: order, step: 1) == "a")
        #expect(WorkspaceListStore.neighbor(of: "b", in: [], step: 1) == nil)
        #expect(WorkspaceListStore.neighbor(of: "b", in: order, step: 0) == nil)
    }
}
