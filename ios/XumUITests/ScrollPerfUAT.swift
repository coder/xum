import XCTest

/// Hitch ratios for list and transcript scrolls (XCTOSSignpostMetric scroll metrics; real numbers
/// need a device, the simulator often reports none).
final class ScrollPerfUAT: UATCase {
    private var options: XCTMeasureOptions {
        let o = XCTMeasureOptions()
        o.iterationCount = 5
        return o
    }

    func testWorkspacesScrollHitches() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        event("perf workspaces start")
        let list = workspaceList
        measure(metrics: [XCTOSSignpostMetric.scrollDecelerationMetric, XCTOSSignpostMetric.scrollDraggingMetric], options: options) {
            list.swipeUp(velocity: .fast)
            list.swipeDown(velocity: .fast)
        }
        event("perf workspaces end")
    }

    func testTranscriptScrollHitches() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        let row = revealCell("Long transcript")
        row.tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10))
        sleep(2)
        event("perf transcript start")
        measure(metrics: [XCTOSSignpostMetric.scrollDecelerationMetric, XCTOSSignpostMetric.scrollDraggingMetric], options: options) {
            app.swipeDown(velocity: .fast)
            app.swipeUp(velocity: .fast)
        }
        event("perf transcript end")
    }
}
