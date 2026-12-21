import XCTest

/// The Workspace Info branch picker: the Branch row opens a searchable picker, a checkout
/// switches the demo workspace to main and the row follows. Runs on the built-in demo, which
/// answers the picker's git calls from its fixtures. With
/// `TEST_RUNNER_XUM_DEMO_SHOTS=<directory>` on the xcodebuild command line it also writes a
/// screenshot of each step there.
///
/// Every assertion follows a real interaction (typing, expanding, checking out). On the iOS 27.2
/// simulator a presented sheet commits its frames one input event behind the store: a keystroke
/// commits the previously evaluated body, so a wait after only deletions reads a stale needle.
/// Each observation therefore ends by typing characters whose prefix states all still match the
/// target ("v2" matches rate-limit-v2 at needle v, v2 and empty), and the assertion reads the
/// frame those keystrokes committed.
@MainActor
final class BranchSwitchUAT: XCTestCase {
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

    /// The picker's search field, focused so the next keystrokes re-compose the sheet.
    private func focusSearch(timeout: TimeInterval = 10) -> XCUIElement {
        let search = app.textFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: timeout), "the picker has no search field")
        search.tap()
        return search
    }

    /// Types `text` into the focused search field and takes it back out. Deletions never end an
    /// observation: whatever follows must type again, because a keystroke is what commits the
    /// frame the next assertion reads.
    private func clear(_ search: XCUIElement, count: Int) {
        search.typeText(String(repeating: "\u{8}", count: count))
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
        XCTAssertTrue(app.pickInfoSection("Stats"), "the section menu has no Stats")
        // The Stats tab runs no git probe: opening Workspace Info must not wake a stopped
        // runtime. Until the picker is opened, the row shows the workspace's metadata name.
        XCTAssertTrue(element(containing: "Branch rate-limit").waitForExistence(timeout: 15), "the Branch row is missing")
        XCTAssertTrue(app.buttons["Branch rate-limit"].waitForExistence(timeout: 5), "the Branch row is not openable before the picker load")
        record("info-branch-row")

        // The demo's locals: "v2" narrows to rate-limit-v2, and every committed lag frame (needle
        // v, v2) still matches it. Clearing, then typing "m", commits the frame that lists every
        // local branch.
        tap("Branch")
        let search = focusSearch()
        // An empty needle lists every branch (Foundation's contains("") is false, so an
        // unguarded filter opened on an empty list) and the truncation note still shows.
        XCTAssertTrue(element(containing: "rate-limit-v2").waitForExistence(timeout: 15), "an empty search does not list every local branch")
        XCTAssertTrue(element(containing: "origin").waitForExistence(timeout: 10), "an empty search does not list the remotes")
        XCTAssertTrue(element(containing: "+more branches").waitForExistence(timeout: 10), "the truncation note is missing on an empty search")
        search.typeText("v2")
        XCTAssertTrue(element(containing: "rate-limit-v2").waitForExistence(timeout: 15), "the local branches did not load")
        clear(search, count: 2)
        search.typeText("m")
        XCTAssertTrue(element(containing: "main").waitForExistence(timeout: 10), "the picker does not list the local branches")
        record("picker")
        clear(search, count: 1)

        // The remote expands and its fetch answers between keystrokes; the frames the next
        // keystrokes commit already read the loaded refs.
        tap("origin")
        search.typeText("v2")
        XCTAssertTrue(element(containing: "rate-limit-v2").waitForExistence(timeout: 15), "the expanded remote does not list its branches")
        record("picker-remote")
        clear(search, count: 2)

        // Search narrows both lists; the frame committed after "main" shows needle mai.
        search.typeText("main")
        XCTAssertTrue(element(containing: "main").waitForExistence(timeout: 10), "the search does not match main")
        record("picker-search")

        // A remote row checks out the short name (git's dwim creates the local branch). Remotes
        // render before locals, so the first "main" row is the remote origin/main.
        let rows = app.buttons.matching(NSPredicate(format: "label == %@", "main")).allElementsBoundByIndex
        guard let remoteRow = rows.first else { XCTFail("the search does not match main"); return }
        remoteRow.tap()
        XCTAssertTrue(app.buttons["Branch main"].waitForExistence(timeout: 20), "the checkout did not land on the Branch row")
        record("info-after-checkout")

        // Reopening shows the checked-out branch as current; typing "m" commits the frame that
        // reads the refreshed fetch.
        tap("Branch")
        let reopened = focusSearch()
        reopened.typeText("m")
        XCTAssertTrue(element(containing: "main, current branch").waitForExistence(timeout: 15), "the reopened picker does not show the new current branch")
        record("picker-reopened")
        clear(reopened, count: 1)

        tap("Back")
        tap("Close")
    }
}