import XCTest

/// Workspace Info's header picks the section: it opens on Stats, its menu lists every section,
/// and picking one shows that section. Runs on the built-in demo from a fresh install.
@MainActor
final class InfoSectionUAT: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() async throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
    }

    private func element(containing text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    func testTheHeaderMenuSwitchesTheSection() {
        app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["Try the demo"].waitForExistence(timeout: 20), "Welcome does not offer the demo: run from a fresh install")
        app.buttons["Try the demo"].tap()
        let chat = element(containing: "Add rate limiting to the public API")
        XCTAssertTrue(chat.waitForExistence(timeout: 20))
        chat.tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10), "the chat did not open")
        app.buttons["Workspace info"].tap()

        let picker = app.buttons[InfoSectionIDs.picker]
        XCTAssertTrue(picker.waitForExistence(timeout: 10), "the header has no section picker")
        XCTAssertEqual(picker.value as? String, "Stats", "the sheet does not open on Stats")
        XCTAssertTrue(element(containing: "Branch").waitForExistence(timeout: 10), "Stats does not show")
        XCTAssertFalse(app.buttons["Changes"].exists, "a section is reachable without the menu: the tab strip is still there")

        // The whole title opens the menu: its upper edge sits under the sheet's grabber, whose tap
        // dismisses a sheet that has only the large detent.
        for (dy, spot) in [(0.05, "upper edge"), (0.5, "centre")] {
            picker.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: dy)).tap()
            XCTAssertTrue(app.buttons["Timeline"].waitForExistence(timeout: 5), "a tap on the title's \(spot) did not open the menu")
            app.buttons["Stats"].tap()
            XCTAssertTrue(picker.waitForExistence(timeout: 5), "a tap on the title's \(spot) closed the sheet")
            XCTAssertFalse(app.buttons["Timeline"].waitForExistence(timeout: 2), "picking Stats did not close the menu")
        }

        picker.tap()
        for section in ["Stats", "Changes", "Artifacts", "Timeline", "Workflows", "Goal"] {
            XCTAssertTrue(app.buttons[section].waitForExistence(timeout: 5), "the menu does not list \(section)")
        }
        app.buttons["Changes"].tap()
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        XCTAssertEqual(picker.value as? String, "Changes")
        XCTAssertTrue(element(containing: "routes.ts").waitForExistence(timeout: 10), "the Changes section does not show")
    }
}
