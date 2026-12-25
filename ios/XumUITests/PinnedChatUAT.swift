import XCTest

@MainActor
final class PinnedChatUAT: XCTestCase {
    /// SwiftUI fires every default-style Button in a List row when the row is clicked, so a hidden
    /// shortcut button in the row made a click on the open chat start reordering.
    func testAPinnedChatRowOnlyOpensAndItsMenuAndShortcutReorder() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        try XCTSkipUnless(min(app.frame.width, app.frame.height) >= 600, "Run with a split-view sidebar")
        let demo = app.buttons["Try the demo"].firstMatch
        if demo.waitForExistence(timeout: 5) { demo.tap() }
        let show = app.buttons["Show sidebar"].firstMatch
        if show.waitForExistence(timeout: 2) { show.tap() }

        func row(_ title: String) -> XCUIElement {
            app.collectionViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        }
        let first = row("Add rate limiting to the public API"), second = row("Fix the flaky checkout test")
        XCTAssertTrue(second.waitForExistence(timeout: 10))
        // Reordering needs two pins in a section; the demo starts with one.
        if !second.label.contains("Pinned") {
            second.press(forDuration: 1.2)
            let pin = app.buttons["Pin workspace"].firstMatch
            XCTAssertTrue(pin.waitForExistence(timeout: 5))
            pin.tap()
            let pinned = expectation(for: NSPredicate(format: "label CONTAINS 'Pinned'"), evaluatedWith: second)
            wait(for: [pinned], timeout: 5)
        }

        let editor = app.navigationBars["Edit chat order"]
        for (chat, title) in [(second, "Fix the flaky checkout test"), (first, "Add rate limiting to the public API")] {
            chat.click()
            XCTAssertTrue(app.navigationBars.staticTexts[title].firstMatch.waitForExistence(timeout: 5))
            for open in [{ chat.click() }, { chat.tap() }] {
                open()
                XCTAssertFalse(editor.waitForExistence(timeout: 2), "the open chat's row started reordering")
            }
        }

        first.rightClick()
        let edit = app.buttons["Edit chat order"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.tap()
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        app.typeKey("e", modifierFlags: [.command, .option, .shift])
        XCTAssertTrue(editor.waitForNonExistence(timeout: 5))
        app.typeKey("e", modifierFlags: [.command, .option, .shift])
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
    }
}
