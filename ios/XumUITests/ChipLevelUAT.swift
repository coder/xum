import XCTest

/// Issue #8502: with a long model name on a narrow row, the composer chip must truncate the
/// name and keep the thinking level visible (the web keeps the label at every width,
/// ThinkingSelector.tsx:245+252). The seeded workspace "Chip level" runs a long-name model
/// (the run setup adds it to the mock catalog and selects it).
final class ChipLevelUAT: UATCase {
    func testChipKeepsTheLevelUnderALongName() throws {
        launch()
        XCTAssertTrue(cell(named: "Chip level").waitForExistence(timeout: 20), "seeded workspace missing")
        revealCell("Chip level").tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10))
        sleep(2)
        let chip = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Model: '")).firstMatch
        guard chip.waitForExistence(timeout: 5) else { return finding("chip", "no Model chip") }
        report.notes["chip.label"] = chip.label
        report.notes["chip.width"] = String(format: "%.1f", chip.frame.width)
        // The level label is a rendered Text inside the chip; the old chip dropped it once the
        // name truncated, so its absence is the regression this test guards.
        let level = chip.staticTexts["Med"].exists ? chip.staticTexts["Med"] : app.staticTexts["Med"]
        if !level.exists {
            finding("chip", "the thinking level label is not rendered with a truncated name (label \(chip.label))")
        } else {
            report.notes["level.frame"] = String(format: "%.1fx%.1f", level.frame.width, level.frame.height)
        }
        // The name must actually give up width: the full long display name would make the chip
        // far wider than a truncated one on this row.
        if chip.frame.width > 200 {
            finding("chip", "the model name did not truncate (chip width \(chip.frame.width))")
        }
        dismissMenu()
    }
}
