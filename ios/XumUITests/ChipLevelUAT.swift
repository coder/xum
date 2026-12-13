import XCTest

/// Seed “Chip level” with a model name wider than the compact composer (#8654).
final class ChipLevelUAT: UATCase {
    func testLongModelStaysInsideItsChip() throws {
        launch()
        XCTAssertTrue(cell(named: "Chip level").waitForExistence(timeout: 20), "seeded workspace missing")
        revealCell("Chip level").tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10))
        let chip = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Model: '")).firstMatch
        let ring = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Context '")).firstMatch
        XCTAssertTrue(chip.waitForExistence(timeout: 5))
        XCTAssertTrue(ring.waitForExistence(timeout: 5))
        XCTAssertTrue(chip.label.contains("thinking Medium"))
        XCTAssertLessThanOrEqual(chip.frame.intersection(ring.frame).width, 0.5)
        if app.frame.width <= 430 {
            XCTAssertFalse(chip.staticTexts["Med"].exists, "The long model should displace the level on a phone")
        }
        attachScreenshot("long-model")
    }
}
