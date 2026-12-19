import XCTest

/// Workspaces, Inbox and Settings: scrolling under the top chrome, pull to refresh, the toolbar
/// menus and sheets.
final class ListsUAT: UATCase {
    private var workspacesChrome: [String: (XCUIElementSnapshot) -> Bool] {
        [
            "navBar": Chrome.navBar("Workspaces"),
            "serverPill": Chrome.serverPill,
            "filter": Chrome.filter,
            "newChat": Chrome.button("New chat"),
            "overflow": Chrome.overflow,
            "tabBar": Chrome.tabBar,
        ]
    }

    func testWorkspacesScrollKeepsChromePinned() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20), "seeded rows did not load")
        let top = sample("Workspaces probe", workspacesChrome)
        let pinned = ["serverPill", "filter", "newChat", "overflow"].filter { top.frames[$0] != nil }
        report.samples.removeAll()
        scrollAndCheck(screen: "Workspaces", chrome: workspacesChrome, pinned: pinned)
    }

    func testInboxScrollKeepsChromePinned() throws {
        launch()
        openTab("Inbox")
        // The seed ends ten turns in an API error: they belong in Stopped (docs/03 §2).
        if !cell(named: "Failed").waitForExistence(timeout: 30) {
            attachScreenshot("inbox-empty")
            finding("inbox", "the Inbox lists none of the 10 workspaces whose last turn ended in an error")
            return
        }
        scrollAndCheck(screen: "Inbox", chrome: [
            "navBar": Chrome.navBar("Inbox"), "serverPill": Chrome.serverPill, "tabBar": Chrome.tabBar,
        ], pinned: ["serverPill"])
    }

    func testSettingsScrollKeepsChromePinned() throws {
        launch()
        openTab("Settings")
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
        scrollAndCheck(screen: "Settings", chrome: [
            "navBar": Chrome.navBar("Settings"), "serverPill": Chrome.serverPill, "tabBar": Chrome.tabBar,
        ], pinned: ["serverPill"])
    }

    /// Slow drags with the finger held (exact offsets), fast flings both ways, then pull to refresh.
    /// A pinned control must keep its frame within 1 pt at every step and the navigation bar must
    /// come back to its first frame once the list is at the top again.
    private func scrollAndCheck(screen: String, chrome: [String: (XCUIElementSnapshot) -> Bool], pinned: [String]) {
        let start = sample("\(screen) top", chrome)
        if let nav = start.frames["navBar"] { report.stableRegions["\(screen).navBar"] = nav }
        for key in pinned { if let f = start.frames[key] { report.stableRegions["\(screen).\(key)"] = f } }
        event("\(screen) slow scroll start")
        for i in 1...6 {
            drag(points: 60, velocity: 400)
            sample("\(screen) slow \(i * 60)pt", chrome)
        }
        event("\(screen) slow scroll end")
        event("\(screen) fast scroll start")
        for i in 1...3 {
            app.swipeUp(velocity: .fast)
            sample("\(screen) fling down \(i)", chrome)
        }
        for i in 1...4 {
            app.swipeDown(velocity: .fast)
            sample("\(screen) fling up \(i)", chrome)
        }
        event("\(screen) fast scroll end")
        let backAtTop = sample("\(screen) back at top", chrome)
        event("\(screen) pull to refresh")
        pullToRefresh()
        sample("\(screen) refresh held", chrome)
        sleep(2)
        let afterRefresh = sample("\(screen) after refresh", chrome)
        event("\(screen) after pull")

        var samples = report.samples.filter { $0.step.hasPrefix(screen) }
        // A bar under the navigation bar rides the large title's collapse: judge it by its gap to
        // the bar's bottom edge, which must not change.
        samples = samples.map { s in
            var s = s
            if var f = s.frames["filter"], let nav = s.frames["navBar"] { f.y -= nav.y + nav.h; s.frames["filter"] = f }
            return s
        }
        for key in pinned {
            let d = ChromeCheck.drift(samples, key: key)
            report.notes["\(screen).\(key).maxDy"] = String(format: "%.1f", d.maxDy)
            if d.maxDy > 1 { finding("sticky-chrome", "\(screen): \(key) moved \(String(format: "%.1f", d.maxDy)) pt while the list scrolled") }
            if !d.missingSteps.isEmpty, start.frames[key] != nil {
                finding("sticky-chrome", "\(screen): \(key) was gone at \(d.missingSteps.joined(separator: ", "))")
            }
        }
        if start.frames[pinned.first ?? ""] == nil { finding("sticky-chrome", "\(screen): \(pinned.first ?? "") not found at the top") }
        let nav = ChromeCheck.drift(samples, key: "navBar")
        report.notes["\(screen).navBar.maxDh"] = String(format: "%.1f", nav.maxDh)
        for (label, s) in [("back at top", backAtTop), ("after refresh", afterRefresh)] {
            if let a = start.frames["navBar"], let b = s.frames["navBar"], abs(a.h - b.h) > 1 || abs(a.y - b.y) > 1 {
                finding("sticky-chrome", "\(screen): navigation bar \(label) is \(Int(b.h)) pt high at y \(Int(b.y)), was \(Int(a.h)) at y \(Int(a.y))")
            }
        }
    }

    // MARK: Menus and sheets

    func testToolbarMenusAndSheetsOpenAndClose() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        let chrome = workspacesChrome
        let before = sample("menus start", chrome)

        // Server menu.
        let pill = app.navigationBars["Workspaces"].buttons.matching(NSPredicate(format: "label CONTAINS %@", UATEnv.serverName)).firstMatch
        XCTAssertTrue(pill.waitForExistence(timeout: 5), "server pill not found")
        let baseline = buttonLabels()
        event("server menu open")
        pill.tap()
        let serverItems = waitForMenu(excluding: baseline)
        report.notes["serverMenu"] = serverItems.joined(separator: " | ")
        event("server menu close")
        dismissMenu()

        // The filter segments: each must keep the chrome where it was.
        let picker = app.segmentedControls.firstMatch
        if picker.waitForExistence(timeout: 3) {
            let segments = picker.buttons.allElementsBoundByIndex.map(\.label)
            report.notes["filterSegments"] = segments.joined(separator: " | ")
            for label in segments.reversed() {
                event("filter tap \(label)")
                picker.buttons[label].tap()
                usleep(600_000)
                let s = sample("filter \(label)", chrome)
                for key in ["serverPill", "filter", "newChat"] {
                    if let a = before.frames[key], let b = s.frames[key], abs(a.y - b.y) > 1 {
                        finding("sticky-chrome", "\(key) moved \(Int(b.y - a.y)) pt when the filter switched to \(label)")
                    }
                }
                attachScreenshot("filter-\(label)")
            }
        } else {
            finding("sticky-chrome", "the Workspaces filter control is not on screen")
        }

        // Archived: the row at the foot of the list.
        let archivedRow = revealCell("Archived", maxSwipes: 15)
        if archivedRow.exists {
            event("archived sheet open")
            archivedRow.tap()
            closeSheet("archived sheet")
            app.swipeDown(velocity: .fast); app.swipeDown(velocity: .fast); app.swipeDown(velocity: .fast)
        } else {
            report.notes["archivedRow"] = "not found"
        }

        // New chat sheet.
        event("new chat sheet open")
        let newChatReach = tapToolbar("New chat")
        report.notes["reach.New chat"] = "\(newChatReach)"
        for (label, reach) in [("New chat", newChatReach)] where reach != .bar {
            finding("toolbar-overflow", "on this \(Int(report.screen.w)) pt wide screen \(label) is \(reach == .missing ? "on neither the bar nor its overflow menu" : "only in the toolbar overflow menu")")
        }
        if newChatReach != .missing { closeSheet("new chat sheet") }

        for action in ["Update", "Manage Server"] {
            pill.tap()
            let button = app.buttons[action]
            XCTAssertTrue(button.waitForExistence(timeout: 5))
            button.tap()
            XCTAssertTrue(app.navigationBars[UATEnv.serverName].waitForExistence(timeout: 5))
            if action == "Update" {
                XCTAssertTrue(app.staticTexts["Updates"].exists)
                XCTAssertFalse(app.buttons["Add Address"].exists)
            } else {
                XCTAssertTrue(app.buttons["Add Address"].exists)
            }
            app.navigationBars.buttons["Servers"].firstMatch.tap()
            closeSheet("servers sheet")
        }

        let after = sample("menus end", chrome)
        for key in ["serverPill", "filter", "newChat", "navBar"] {
            if let a = before.frames[key], let b = after.frames[key], b.moved(from: a) {
                finding("sticky-chrome", "\(key) frame changed after the sheets closed: \(a.rect) -> \(b.rect)")
            }
        }
    }

    // MARK: Helpers

    @discardableResult
    func waitForMenu(excluding before: Set<String>, timeout: TimeInterval = 3) -> [String] {
        let deadline = Date().addingTimeInterval(timeout)
        var items: [String] = []
        while Date() < deadline {
            items = visibleMenuLabels(excluding: before)
            if !items.isEmpty { break }
            usleep(150_000)
        }
        event("menu shown: \(items.count) items")
        return items
    }

    /// Closes the top sheet with its own button when it has one, else by dragging it down.
    func closeSheet(_ name: String) {
        let appeared = Date()
        let close = ["Cancel", "Done", "Close"].lazy.map { self.app.navigationBars.buttons[$0] }.first { $0.waitForExistence(timeout: 0.5) }
        report.notes["\(name).closeControl"] = close?.label ?? "drag"
        attachScreenshot(name)
        event("\(name) close")
        if let close { close.tap() } else {
            let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12))
            top.press(forDuration: 0.05, thenDragTo: top.withOffset(CGVector(dx: 0, dy: 600)), withVelocity: 1500, thenHoldForDuration: 0)
        }
        report.notes["\(name).visibleSeconds"] = String(format: "%.2f", Date().timeIntervalSince(appeared))
        usleep(700_000)
        event("\(name) closed")
    }
}
