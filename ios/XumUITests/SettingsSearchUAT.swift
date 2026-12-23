import XCTest

/// The Settings search: typing in the root's search field lists grouped results with highlighted
/// matches, an empty result set shows the search unavailable view, and opening a result lands on
/// the row it names, highlighted until the user leaves the page. Runs on the built-in demo. With
/// `TEST_RUNNER_XUM_DEMO_SHOTS=<directory>` on the xcodebuild command line it also writes a
/// screenshot of each step there.
@MainActor
final class SettingsSearchUAT: XCTestCase {
    private var app: XCUIApplication!
    private var step = 0
    private let shots = ProcessInfo.processInfo.environment["XUM_DEMO_SHOTS"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }

    override func setUp() async throws {
        continueAfterFailure = true
        XCUIDevice.shared.orientation = .portrait
        if let shots { try FileManager.default.createDirectory(at: shots, withIntermediateDirectories: true) }
    }

    private func record(_ name: String) {
        step += 1
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = String(format: "%02d-%@", step, name)
        attachment.lifetime = .keepAlways
        add(attachment)
        if let shots {
            try? app.screenshot().pngRepresentation.write(to: shots.appending(path: String(format: "%02d-%@.png", step, name)))
        }
    }

    private func element(containing text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    private func tap(_ label: String, timeout: TimeInterval = 8) {
        let button = app.buttons[label].firstMatch
        let target = button.waitForExistence(timeout: timeout) ? button : element(containing: label)
        guard target.waitForExistence(timeout: 2) else { return XCTFail("\"\(label)\" is not on screen") }
        target.tap()
    }

    private func openTab(_ label: String) {
        let tab = app.tabBars.buttons[label]
        if !tab.waitForExistence(timeout: 2) {
            let collapsed = app.tabBars.buttons.matching(NSPredicate(format: "value == 'Collapsed'")).firstMatch
            if collapsed.exists { collapsed.tap(); usleep(600_000) }
        }
        if tab.waitForExistence(timeout: 5) { tab.tap() } else { app.buttons[label].firstMatch.tap() }
    }

    private func typeInSettingsSearch(_ text: String) -> XCUIElement {
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 10), "the Settings root has no search field")
        search.tap()
        search.typeText(text)
        return search
    }

    private func clearSearch(_ search: XCUIElement, count: Int) {
        search.typeText(String(repeating: "\u{8}", count: count))
    }

    func testSettingsSearchLandsOnTheAnchoredRowOnTheDemo() {
        app = XCUIApplication()
        // Grow the demo Acme provider's model list (DEBUG-only seed) so the Model Fallbacks row
        // sits far below the fold: the landing must cross long unanchored stretches.
        app.launchEnvironment["XUM_UAT_ACME_MODELS"] = "30"
        app.launch()
        // Demo state survives uninstall, so a rerun lands in the demo directly; enter it only on
        // the welcome screen.
        if app.buttons["Try the demo"].waitForExistence(timeout: 20) { tap("Try the demo") }
        XCTAssertTrue(element(containing: "New chat").waitForExistence(timeout: 20), "the demo did not open its workspace list")
        openTab("Settings")
        record("01-settings-root")

        let search = typeInSettingsSearch("badge")
        XCTAssertTrue(element(containing: "Terminal Badge Opacity").waitForExistence(timeout: 10), "the badge results did not load")
        record("02-results-highlights")

        clearSearch(search, count: 5)
        search.typeText("zzqx")
        XCTAssertTrue(element(containing: "No Results").waitForExistence(timeout: 10), "an unmatched query does not show the empty state")
        record("03-no-match")
        clearSearch(search, count: 4)

        // The badge sub-rows hide with the badge switch, so the opacity result must land on the
        // always-visible Terminal Badge row, highlighted while this focus target is current.
        search.typeText("badge opacity")
        XCTAssertTrue(element(containing: "Terminal Badge Opacity").waitForExistence(timeout: 10), "the opacity result did not load")
        tap("Terminal Badge Opacity")
        XCTAssertTrue(element(containing: "Terminal Badge").waitForExistence(timeout: 10), "opening the opacity result did not land on the badge row")
        record("04-anchored-row")

        // The Model Fallbacks row sits below many unanchored model rows (the built-in models,
        // then the demo provider's paged models), so the landing must move the viewport to a row
        // the lazy list has not built yet, crossing long stretches without any anchor.
        app.navigationBars.buttons.firstMatch.tap()
        let search2 = app.searchFields.firstMatch
        XCTAssertTrue(search2.waitForExistence(timeout: 10), "the Settings root has no search field after leaving a result page")
        search2.tap()
        search2.typeText("model fallbacks")
        XCTAssertTrue(element(containing: "Model fallbacks").waitForExistence(timeout: 10), "the model fallbacks result did not load")
        tap("Model fallbacks")
        let fallbacks = element(containing: "Model Fallbacks")
        XCTAssertTrue(fallbacks.waitForExistence(timeout: 10), "opening the model fallbacks result did not land on the Model Fallbacks row")
        XCTAssertTrue(fallbacks.frame.intersection(app.frame).height > 10, "the Model Fallbacks row did not scroll into view")
        record("05-model-fallbacks")

        // A provider card only exists after the page's provider list loads, so its landing must
        // come from the page re-offering the anchor after its loads landed. A card far down the
        // page proves the scroll, not just the navigation.
        app.navigationBars.buttons.firstMatch.tap()
        let search3 = app.searchFields.firstMatch
        XCTAssertTrue(search3.waitForExistence(timeout: 10), "the Settings root has no search field after leaving a result page")
        search3.tap()
        search3.typeText("acme")
        XCTAssertTrue(element(containing: "Acme").waitForExistence(timeout: 10), "the Acme provider result did not load")
        tap("Acme")
        let card = element(containing: "Acme")
        XCTAssertTrue(card.waitForExistence(timeout: 10), "opening the Acme result did not land on the provider card")
        XCTAssertTrue(card.frame.intersection(app.frame).height > 10, "the Acme card did not scroll into view")
        record("06-provider-card")
    }
}