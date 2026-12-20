import XCTest

/// The workspace menu's "Configure goal" item (issue #8533): it sits next to "Configure
/// heartbeat" in the chat's More menu and opens Workspace info on the Goal section, the same
/// request path as the /goal command. Runs on the built-in demo from a fresh install.
@MainActor
final class GoalMenuUAT: XCTestCase {
    private var app: XCUIApplication!
    private var step = 0
    /// With `TEST_RUNNER_XUM_DEMO_SHOTS=<directory>` on the xcodebuild command line, a PNG of
    /// each step lands there (the env reaches the test runner process, not the app).
    private let shots = ProcessInfo.processInfo.environment["XUM_DEMO_SHOTS"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }

    override func setUp() async throws {
        continueAfterFailure = false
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

    /// The chat's own More menu (not the system toolbar overflow, which has the same label).
    private var more: XCUIElement {
        app.navigationBars.buttons.matching(NSPredicate(format: "label == 'More' AND identifier != 'TopOverflowBarButtonItem'")).firstMatch
    }

    private func openDemoChat() {
        app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["Try the demo"].waitForExistence(timeout: 20), "Welcome does not offer the demo: run from a fresh install")
        app.buttons["Try the demo"].tap()
        let chat = element(containing: "Add rate limiting to the public API")
        XCTAssertTrue(chat.waitForExistence(timeout: 20))
        chat.tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10), "the chat did not open")
    }

    func testTheChatMenuOpensWorkspaceInfoOnGoal() {
        openDemoChat()
        // The slow way first (the ⓘ sheet, its section menu, then Goal) so the menu item is then
        // exercised on a chat whose goal request was already consumed once.
        app.buttons["Workspace info"].tap()
        XCTAssertTrue(app.pickInfoSection("Goal"), "the section menu does not list Goal")
        XCTAssertTrue(element(containing: "Set a goal").waitForExistence(timeout: 10))
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 5), "closing the sheet did not return to the chat")

        let more = more
        XCTAssertTrue(more.waitForExistence(timeout: 5), "the chat has no More menu")
        more.tap()

        let item = app.buttons["Configure goal"]
        XCTAssertTrue(item.waitForExistence(timeout: 5), "the More menu does not offer Configure goal")
        XCTAssertTrue(app.buttons["Configure heartbeat"].exists, "Configure goal is not next to Configure heartbeat")
        record("menu-configure-goal")
        item.tap()

        let picker = app.buttons[InfoSectionIDs.picker]
        XCTAssertTrue(picker.waitForExistence(timeout: 10), "Configure goal did not open Workspace info")
        XCTAssertEqual(picker.value as? String, "Goal", "Workspace info did not open on the Goal section")
        XCTAssertTrue(element(containing: "Set a goal").waitForExistence(timeout: 10), "the Goal section does not show its Set goal form")
        record("goal-section")
    }
}
