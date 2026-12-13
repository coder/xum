import XCTest

final class ComposerLayoutUAT: XCTestCase {
    private func demoChat() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let demo = app.buttons["Try the demo"]
        if demo.waitForExistence(timeout: 3) { demo.tap() }
        let attach = app.buttons["Attach"]
        if !attach.waitForExistence(timeout: 3) {
            let chat = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Add rate limiting to the public API'")).firstMatch
            XCTAssertTrue(chat.waitForExistence(timeout: 10))
            chat.tap()
        }
        XCTAssertTrue(attach.waitForExistence(timeout: 10))
        return app
    }

    func testComposerReservesSeparateTouchTargets() {
        let app = demoChat()
        let attach = app.buttons["Attach"]
        let send = app.buttons["Send"]
        let ring = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Context '")).firstMatch
        for button in [ring, attach, send] {
            XCTAssertGreaterThanOrEqual(button.frame.width, 43.5)
            XCTAssertGreaterThanOrEqual(button.frame.height, 43.5)
        }
        XCTAssertLessThanOrEqual(ring.frame.maxX, attach.frame.minX + 0.5)
        XCTAssertLessThanOrEqual(attach.frame.maxX, send.frame.minX + 0.5)
        attach.tap()
        XCTAssertTrue(app.buttons["Photo Library"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Files"].exists)
    }

    func testBlurringTheFieldDismissesSuggestionsWithoutLosingText() throws {
        let app = demoChat()
        let field = app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch
        field.tap()
        field.typeText("/model")
        let suggestion = app.buttons["/compact"]
        XCTAssertTrue(suggestion.waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(app.buttons["/model"].frame.maxY, field.frame.minY)
        let transcript = app.collectionViews.allElementsBoundByIndex.last { $0.frame.contains(CGPoint(x: field.frame.midX, y: 100)) }
        try XCTUnwrap(transcript).coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.22)).tap()
        XCTAssertTrue(suggestion.waitForNonExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "/model")
    }
}
