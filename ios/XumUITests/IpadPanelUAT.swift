import XCTest

final class IpadPanelUAT: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .landscapeLeft
    }

    override func tearDownWithError() throws {
        XCUIDevice.shared.orientation = .portrait
    }

    /// The sidebar's tab bar: only the split view's sidebar column carries it.
    private var sidebar: XCUIElement { app.buttons["Workspaces"].firstMatch }
    private var infoToggle: XCUIElement { app.buttons["Workspace info"].firstMatch }
    private var infoClose: XCUIElement { app.buttons["Close"].firstMatch }

    private func waitSidebar(_ onScreen: Bool, timeout: TimeInterval = 5, _ what: String,
                             file: StaticString = #filePath, line: UInt = #line) {
        let matches = onScreen ? sidebar.waitForExistence(timeout: timeout) : sidebar.waitForNonExistence(timeout: timeout)
        XCTAssertTrue(matches, "the sidebar should be \(what)", file: file, line: line)
    }

    private func shot(_ name: String) {
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    func testLandscapeInfoKeepsTheSidebarAndPortraitYieldsIt() throws {
        app = XCUIApplication()
        app.launch()
        try XCTSkipUnless(app.frame.width >= 1160, "Run in a full-size tablet window")
        let demo = app.buttons["Try the demo"].firstMatch
        if demo.waitForExistence(timeout: 5) { demo.tap() }
        let show = app.buttons["Show sidebar"].firstMatch
        if show.exists { show.tap() }
        XCTAssertTrue(infoToggle.waitForExistence(timeout: 20), "the chat did not open")
        waitSidebar(true, timeout: 8, "on screen in landscape")
        shot("landscape-chat")

        // 1194 pt landscape: pane 834 with the sidebar, so the chat column stays at 474 and the
        // sidebar must not close.
        infoToggle.tap()
        XCTAssertTrue(infoClose.waitForExistence(timeout: 8), "Info did not open")
        waitSidebar(true, timeout: 5, "kept while Info is open in landscape")
        shot("landscape-info-sidebar")

        infoClose.tap()
        waitSidebar(true, timeout: 8, "still on screen after Info closed")

        // 834 pt portrait: pane 474 with the sidebar, under the panel's 360 plus the 440 chat
        // column, so the sidebar yields; closing the panel restores it.
        XCUIDevice.shared.orientation = .portrait
        waitSidebar(true, timeout: 8, "back after the rotation")
        infoToggle.tap()
        XCTAssertTrue(infoClose.waitForExistence(timeout: 8), "Info did not open")
        waitSidebar(false, timeout: 5, "yielded while Info is open in portrait")
        shot("portrait-info-yielded")
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        XCTAssertLessThan(show.frame.maxX, app.frame.midX, "Show sidebar belongs on the left when Info is open")

        infoClose.tap()
        waitSidebar(true, timeout: 8, "restored after Info closed")
        shot("portrait-sidebar-restored")
    }
}
