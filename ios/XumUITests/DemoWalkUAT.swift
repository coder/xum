import XCTest

/// Walks the built-in demo the way a first-time user would: Welcome, "Try the demo", the list, a
/// chat with each kind of scripted turn, a new chat, every Settings page, then "Exit demo". It
/// needs no server. Run it from a fresh install; with
/// `TEST_RUNNER_XUM_DEMO_SHOTS=<directory>` on the xcodebuild command line it also writes a
/// screenshot and the visible text of each step there.
@MainActor
final class DemoWalkUAT: XCTestCase {
    private var app: XCUIApplication!
    private var step = 0
    private let shots = ProcessInfo.processInfo.environment["XUM_DEMO_SHOTS"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }

    override func setUp() async throws {
        continueAfterFailure = true
        XCUIDevice.shared.orientation = .portrait
        if let shots { try FileManager.default.createDirectory(at: shots, withIntermediateDirectories: true) }
    }

    // MARK: Evidence

    /// The labels on screen, top to bottom.
    private func visibleText() -> [String] {
        guard let root = try? app.snapshot() else { return [] }
        let screen = root.frame
        var seen: [String] = []
        func walk(_ e: XCUIElementSnapshot) {
            let label = e.label.isEmpty ? (e.value as? String ?? "") : e.label
            if !label.isEmpty, e.frame.intersects(screen), e.frame.height > 0, seen.last != label,
               [.staticText, .button, .textField, .textView, .switch, .link, .image, .cell].contains(e.elementType) {
                seen.append(label.replacingOccurrences(of: "\n", with: " ⏎ "))
            }
            e.children.forEach(walk)
        }
        walk(root)
        return seen
    }

    /// Records the screen; a text that reads like a failure is a finding.
    private func record(_ name: String, file: StaticString = #filePath, line: UInt = #line) {
        step += 1
        let slug = String(format: "%02d-%@", step, name)
        let screenshot = app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = slug
        attachment.lifetime = .keepAlways
        add(attachment)
        let text = visibleText()
        if let shots {
            try? screenshot.pngRepresentation.write(to: shots.appending(path: slug + ".png"))
            try? text.joined(separator: "\n").write(to: shots.appending(path: slug + ".txt"), atomically: true, encoding: .utf8)
        }
        for bad in ["Server error", "Unexpected response", "Sign-in required", "Can't reach", "Not saved", "raw JSON", "{\"defined\""] {
            for hit in text where hit.contains(bad) { XCTFail("\(slug): \(hit)", file: file, line: line) }
        }
    }

    private func element(containing text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    @discardableResult
    private func wait(for text: String, timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) -> Bool {
        let found = element(containing: text).waitForExistence(timeout: timeout)
        XCTAssertTrue(found, "\"\(text)\" did not appear", file: file, line: line)
        return found
    }

    private func tap(_ label: String, timeout: TimeInterval = 8, file: StaticString = #filePath, line: UInt = #line) {
        let button = app.buttons[label].firstMatch
        let target = button.waitForExistence(timeout: timeout) ? button : element(containing: label)
        guard target.waitForExistence(timeout: 2) else { return XCTFail("\"\(label)\" is not on screen", file: file, line: line) }
        target.tap()
    }

    private func back() {
        let button = app.navigationBars.buttons.firstMatch
        if button.waitForExistence(timeout: 5) { button.tap() }
    }

    private func openTab(_ label: String) {
        let tab = app.tabBars.buttons[label]
        if !tab.waitForExistence(timeout: 2) {
            let collapsed = app.tabBars.buttons.matching(NSPredicate(format: "value == 'Collapsed'")).firstMatch
            if collapsed.exists { collapsed.tap(); usleep(600_000) }
        }
        if tab.waitForExistence(timeout: 5) { tab.tap() } else { app.buttons[label].firstMatch.tap() }
    }

    /// A row of Settings or of one of its pages, scrolled into reach. "Appearance" is also this
    /// device's menu, above the server's page of that name, so the last match wins.
    private func settingsRow(_ page: String) -> XCUIElement? {
        let rows = app.buttons.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", page, page + ","))
        func row() -> XCUIElement? { rows.allElementsBoundByIndex.last { $0.isHittable } }
        var swipes = 0
        while row() == nil, swipes < 8 {
            app.swipeUp(velocity: .slow)
            swipes += 1
        }
        return row()
    }

    private var serverMenu: XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Server: Demo")).firstMatch
    }

    private func send(_ text: String, file: StaticString = #filePath, line: UInt = #line) {
        let editor = app.textViews.firstMatch
        let field = editor.waitForExistence(timeout: 5) ? editor : app.textFields.firstMatch
        guard field.waitForExistence(timeout: 5) else { return XCTFail("no composer", file: file, line: line) }
        field.tap()
        field.typeText(text)
        tap("Send", file: file, line: line)
    }

    func testComposerHardwareReturn() {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments = ["-xum.composer.enterSends", "NO"]
        app.launch()
        let enteredDemo = app.buttons["Try the demo"].waitForExistence(timeout: 5)
        if enteredDemo { tap("Try the demo") }
        XCTAssertTrue(serverMenu.waitForExistence(timeout: 10))
        tap("New chat")
        let field = app.textViews.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.08, dy: 0.5)).tap()
        app.typeKey("a", modifierFlags: .command)
        app.typeText("Question")
        app.typeKey("\n", modifierFlags: [])
        app.typeKey("b", modifierFlags: [])
        app.typeKey("\n", modifierFlags: .shift)
        app.typeKey("c", modifierFlags: [])
        XCTAssertEqual((field.value as? String)?.lowercased(), "question\nb\nc")
        record("newline")
        app.typeKey("\n", modifierFlags: .command)
        XCTAssertTrue(app.buttons["Question card"].waitForExistence(timeout: 15))
        let followUp = app.textViews.matching(NSPredicate(
            format: "label IN {'Queue a follow-up', 'Or reply in your own words'}"
        )).firstMatch
        XCTAssertTrue(followUp.waitForExistence(timeout: 15))
        followUp.coordinate(withNormalizedOffset: CGVector(dx: 0.08, dy: 0.5)).tap()
        app.typeText("Run the tests")
        app.typeKey("\n", modifierFlags: .control)
        wait(for: "sends after this turn")
        record("after-turn")
        if enteredDemo {
            if !serverMenu.isHittable { back() }
            serverMenu.tap()
            tap("Exit demo")
            XCTAssertTrue(app.buttons["Try the demo"].waitForExistence(timeout: 10))
        }
    }

    // MARK: The walk

    func testTheDemoFromWelcomeToExit() {
        app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["Try the demo"].waitForExistence(timeout: 20), "Welcome does not offer the demo: run from a fresh install")
        record("welcome")

        tap("Try the demo")
        wait(for: "Add rate limiting to the public API")
        XCTAssertTrue(serverMenu.waitForExistence(timeout: 5), "the list does not say Demo")
        record("workspaces")

        serverMenu.tap()
        wait(for: "Exit demo", timeout: 5)
        record("server-menu")
        tap("Manage Server")
        wait(for: "Nothing is sent over the network")
        record("server-detail")
        back()
        wait(for: "Sample data in the app")
        record("servers")
        tap("Close")

        // A chat, and one of each scripted turn.
        element(containing: "Add rate limiting to the public API").tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10), "the chat did not open")
        wait(for: "The limit now comes from the key's plan")
        record("chat")
        send("Run the tests")
        wait(for: "scripted agent", timeout: 40)
        record("chat-reply")
        send("What next?")
        wait(for: "Where should the rate limit counters live?", timeout: 40)
        record("chat-question")
        tap("In memory")
        tap("Submit")
        wait(for: "I will go with that choice", timeout: 40)
        record("chat-question-answered")
        send("Show me the entry point")
        wait(for: "Here is how the service starts", timeout: 40)
        send("Install the test runner")
        wait(for: "Run outside once", timeout: 40)
        record("chat-approval")
        tap("Run outside once")
        wait(for: "That is the sandbox approval flow", timeout: 40)
        record("chat-approved")

        tap("Workspace info")
        for tab in ["Stats", "Changes", "Artifacts"] {
            XCTAssertTrue(app.pickInfoSection(tab), "the section menu has no \(tab)")
            usleep(1_500_000)
            record("info-" + tab.lowercased())
        }
        XCTAssertTrue(app.pickInfoSection("Changes"), "the section menu has no Changes")
        if element(containing: "routes.ts").waitForExistence(timeout: 5) {
            element(containing: "routes.ts").tap()
            wait(for: "rateLimit", timeout: 8)
            record("info-diff")
            tap("Back")
        } else {
            XCTFail("the Changes tab lists no files")
        }
        tap("Close")
        back()

        // A new chat takes a first message.
        tap("New chat")
        wait(for: "Where it runs")
        record("new-chat")
        send("Add a health check endpoint")
        wait(for: "Each message gets a different turn", timeout: 60)
        record("new-chat-reply")
        back()
        wait(for: "Add a health check endpoint")
        record("workspaces-after")

        openTab("Inbox")
        usleep(1_000_000)
        record("inbox")

        openTab("Settings")
        wait(for: "Notifications")
        record("settings")
        for page in ["Notifications", "Appearance", "Terminal & editor", "Behavior", "Agents", "Heartbeats", "Instructions", "Providers", "Models",
                     "MCP", "Plugins", "Runtimes", "Sandbox & limits", "Project trust", "Secrets", "Experiments", "Backup"] {
            guard let row = settingsRow(page) else { XCTFail("Settings has no \(page) row"); continue }
            row.tap()
            let opened = app.navigationBars.buttons["Settings"].waitForExistence(timeout: 5)
            XCTAssertTrue(opened, "\(page) did not open")
            usleep(1_500_000)
            record("settings-" + page.lowercased().replacingOccurrences(of: " & ", with: "-").replacingOccurrences(of: " ", with: "-"))
            if opened, page == "Providers" {
                // A sign-in that would open a browser is refused in plain words.
                if let copilot = settingsRow("GitHub Copilot") {
                    copilot.tap()
                    tap("Login with GitHub")
                    wait(for: "Not available in the demo.", timeout: 10)
                    record("settings-provider-login-refused")
                    app.navigationBars.buttons["Providers"].tap()
                } else {
                    XCTFail("Providers has no GitHub Copilot row")
                }
            }
            if opened { app.navigationBars.buttons["Settings"].tap() }
            usleep(400_000)
        }

        // A write reaches the page that depends on it: the Memory page follows its experiment.
        settingsRow("Experiments")?.tap()
        let memory = app.switches.matching(NSPredicate(format: "label BEGINSWITH %@", "Agent Memory")).firstMatch
        if memory.waitForExistence(timeout: 5) {
            // The control sits at the row's trailing edge.
            memory.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
            app.navigationBars.buttons["Settings"].tap()
            app.swipeDown()
            if app.buttons["Memory"].waitForExistence(timeout: 8), let row = settingsRow("Memory") {
                row.tap()
                usleep(1_500_000)
                record("settings-memory")
                app.navigationBars.buttons["Settings"].tap()
            } else {
                XCTFail("turning the Memory experiment on did not add its page")
            }
        } else {
            XCTFail("Experiments has no Agent Memory switch")
        }

        openTab("Workspaces")
        XCTAssertTrue(serverMenu.waitForExistence(timeout: 8))
        serverMenu.tap()
        tap("Exit demo")
        XCTAssertTrue(app.buttons["Try the demo"].waitForExistence(timeout: 10), "Exit demo did not return to Welcome")
        record("welcome-after-exit")
    }
}
