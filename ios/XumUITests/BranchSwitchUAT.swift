import XCTest

/// The Workspace Info branch picker: the Branch row opens a searchable picker, a checkout
/// switches the demo workspace to main and the row follows. Runs on the built-in demo, which
/// answers the picker's git calls from its fixtures. With
/// `TEST_RUNNER_XUM_DEMO_SHOTS=<directory>` on the xcodebuild command line it also writes a
/// screenshot of each step there.
final class BranchSwitchUAT: XCTestCase {
    private var app: XCUIApplication!
    private var step = 0
    private let shots = ProcessInfo.processInfo.environment["XUM_DEMO_SHOTS"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }

    override func setUpWithError() throws {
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

    @discardableResult
    private func wait(for text: String, timeout: TimeInterval = 20) -> Bool {
        element(containing: text).waitForExistence(timeout: timeout)
    }

    private func tap(_ label: String, timeout: TimeInterval = 8) {
        let target = app.buttons[label].firstMatch.waitForExistence(timeout: timeout)
            ? app.buttons[label].firstMatch : element(containing: label)
        guard target.waitForExistence(timeout: 2) else { return XCTFail("\"\(label)\" is not on screen") }
        target.tap()
    }

    func testBranchPickerSearchAndCheckoutOnTheDemo() {
        app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["Try the demo"].waitForExistence(timeout: 20), "Welcome does not offer the demo: run from a fresh install")

        tap("Try the demo")
        wait(for: "Add rate limiting to the public API")

        element(containing: "Add rate limiting to the public API").tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10), "the chat did not open")
        wait(for: "The limit now comes from the key's plan")

        tap("Workspace info")
        tap("Stats")
        XCTAssertTrue(element(containing: "rate-limit").waitForExistence(timeout: 10), "the Branch row is missing")
        record("info-branch-row")

        // The Branch row opens the picker; the demo answers the probe and the fetches.
        tap("Branch")
        XCTAssertTrue(element(containing: "origin").waitForExistence(timeout: 20), "the picker did not load branches")
        record("picker")

        // Remotes are expandable groups with their own branch lists.
        tap("origin")
        if element(containing: "rate-limit-v2").waitForExistence(timeout: 10) {
            record("picker-remote")
        } else {
            XCTFail("the expanded remote does not list its branches")
        }

        // Search narrows both lists.
        let search = app.textFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 5), "the picker has no search field")
        search.tap()
        search.typeText("main")
        usleep(500_000)
        record("picker-search")

        // A remote row checks out the short name (git's dwim creates the local branch). Both
        // matching rows are labeled "main" (locals first, remotes after), so tap the remote one.
        let rows = app.buttons.matching(NSPredicate(format: "label == %@", "main")).allElementsBoundByIndex
        guard let remoteRow = rows.last else { XCTFail("the search does not match main"); return }
        remoteRow.tap()
        XCTAssertTrue(element(containing: "main").waitForExistence(timeout: 20), "the checkout did not land on the Branch row")
        record("info-after-checkout")

        // Reopening shows the checked-out branch as current, from a fresh fetch.
        tap("Branch")
        if element(containing: "Search branches").waitForExistence(timeout: 10) || app.textFields.firstMatch.waitForExistence(timeout: 5) {
            XCTAssertTrue(element(containing: "main").waitForExistence(timeout: 20), "the reopened picker does not show the new current branch")
            record("picker-reopened")
        }

        tap("Back")
        tap("Close")
    }
}