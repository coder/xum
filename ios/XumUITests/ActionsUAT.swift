import XCTest

/// The same workspace action must have the same name, order, confirmation and result on every
/// surface: row swipe, row context menu and the chat's More menu.
final class ActionsUAT: UATCase {
    enum Concept: String, CaseIterable { case pin, rename, regenerate, read, fork, archive }

    static func concept(_ label: String) -> Concept? {
        let l = label.lowercased()
        if l.hasPrefix("archived") || l.contains("restore") { return nil }
        if l.contains("archive") { return .archive }
        if l.hasPrefix("pin") || l.hasPrefix("unpin") { return .pin }
        if l.contains("unread") || l.contains("mark read") || l.contains("mark as read") { return .read }
        if l.contains("generate") { return .regenerate }
        if l.contains("rename") || (l.contains("edit") && l.contains("title")) { return .rename }
        if l.contains("fork") { return .fork }
        return nil
    }

    func testActionsMatchAcrossSurfaces() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        var surfaces: [String: [String]] = [:]
        let title = "Filler 05"
        let row = revealCell(title)
        XCTAssertTrue(row.isHittable, "\(title) not reachable")

        let baseline = buttonLabels()
        event("context menu open")
        row.press(forDuration: 1.2)
        surfaces["context menu"] = settleLabels(excluding: baseline)
        attachScreenshot("context-menu")
        event("context menu close")
        closeMenu()

        row.tap()
        event("chat open")
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10), "chat did not open")
        let more = chatMore
        XCTAssertTrue(more.exists, "chat More menu not found")
        let chatBaseline = buttonLabels()
        event("more menu open")
        more.tap()
        surfaces["chat More menu"] = settleLabels(excluding: chatBaseline)
        attachScreenshot("more-menu")
        event("more menu close")
        closeMenu()

        // Swipes go last: after a swipe the cell's accessibility frame keeps the revealed offset
        // although the row has closed on screen, so a later press or tap on the cell misses it.
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        let listRow = revealCell(title)
        XCTAssertTrue(listRow.isHittable, "\(title) not reachable after relaunch")
        let listBaseline = buttonLabels()
        event("swipe trailing")
        swipe(listRow, toLeading: false)
        surfaces["swipe trailing"] = settleLabels(excluding: listBaseline)
        attachScreenshot("swipe-trailing")
        closeSwipe()

        event("swipe leading")
        swipe(listRow, toLeading: true)
        surfaces["swipe leading"] = settleLabels(excluding: listBaseline)
        attachScreenshot("swipe-leading")
        closeSwipe()

        for (k, v) in surfaces { report.notes["labels.\(k)"] = v.joined(separator: " | ") }
        compare(surfaces)
    }

    private func compare(_ surfaces: [String: [String]]) {
        var byConcept: [Concept: [String: String]] = [:]
        for (surface, labels) in surfaces {
            for l in labels { if let c = Self.concept(l) { byConcept[c, default: [:]][surface] = l } }
        }
        for c in Concept.allCases {
            guard let seen = byConcept[c], Set(seen.values).count > 1 else { continue }
            let detail = seen.sorted { $0.key < $1.key }.map { "\($0.key): \"\($0.value)\"" }.joined(separator: ", ")
            finding("action-consistency", "\(c.rawValue) is named differently: \(detail)")
        }
        if let ctx = surfaces["context menu"], let more = surfaces["chat More menu"] {
            let a = ctx.compactMap(Self.concept).filter { $0 != .read }
            let b = more.compactMap(Self.concept).filter { $0 != .read }
            let shared = a.filter(b.contains)
            if shared != b.filter(a.contains) {
                finding("action-consistency", "order differs: context menu \(a.map(\.rawValue)) vs More menu \(b.map(\.rawValue))")
            }
            let missing = Set(a).symmetricDifference(Set(b))
            if !missing.isEmpty {
                report.notes["onlyOnOneMenu"] = missing.map(\.rawValue).sorted().joined(separator: ",")
            }
        }
    }

    /// Archive from each surface on its own row: does it ask, and does the row go away?
    func testArchiveBehavesTheSameEverywhere() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        var outcome: [String: String] = [:]

        outcome["swipe"] = archive("Filler 22") { row in
            self.swipe(row, toLeading: false)
            let b = self.app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Archive'")).firstMatch
            guard b.waitForExistence(timeout: 2) else { return false }
            b.tap()
            return true
        }
        outcome["context menu"] = archive("Filler 21") { row in
            row.press(forDuration: 1.2)
            let b = self.app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Archive'")).firstMatch
            guard b.waitForExistence(timeout: 2) else { return false }
            b.tap()
            return true
        }
        outcome["chat More menu"] = archive("Filler 20") { row in
            row.tap()
            guard self.app.buttons["Workspace info"].waitForExistence(timeout: 10) else { return false }
            let more = self.chatMore
            more.tap()
            let b = self.app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Archive'")).firstMatch
            guard b.waitForExistence(timeout: 2) else { return false }
            b.tap()
            return true
        }
        for (k, v) in outcome { report.notes["archive.\(k)"] = v }
        if Set(outcome.values).count > 1 {
            finding("action-consistency", "archive differs by surface: " + outcome.sorted { $0.key < $1.key }.map { "\($0.key) -> \($0.value)" }.joined(separator: "; "))
        }
    }

    /// Returns "confirm: <dialog buttons>" or "no confirm", plus whether the row went away.
    private func archive(_ title: String, via trigger: (XCUIElement) -> Bool) -> String {
        if !app.navigationBars["Workspaces"].exists { app.navigationBars.buttons.firstMatch.tap() }
        let row = revealCell(title)
        guard row.exists else { return "row missing" }
        event("archive \(title)")
        guard trigger(row) else { return "no archive action" }
        var result = "no confirm"
        if app.alerts.firstMatch.waitForExistence(timeout: 1.5) || app.sheets.firstMatch.exists {
            let dialogButtons = app.alerts.buttons.allElementsBoundByIndex + app.sheets.buttons.allElementsBoundByIndex
            result = "confirm: " + dialogButtons.map(\.label).joined(separator: "/")
            dialogButtons.first { $0.label.lowercased().contains("archive") }?.tap()
        }
        if app.buttons["Workspace info"].exists {
            sleep(1)
            result += app.navigationBars["Workspaces"].exists ? ", chat closed" : ", chat stayed open"
            if !app.navigationBars["Workspaces"].exists { app.navigationBars.buttons.firstMatch.tap() }
        }
        let gone = waitGone(cell(named: title), timeout: 6)
        return result + (gone ? ", row removed" : ", row stayed")
    }

    // MARK: Helpers

    /// A partial swipe (40% of the row) that reveals the actions without the full-swipe action.
    // Screen coordinates, not the cell's: a cell with revealed actions is offset, so a drag
    // anchored to it can start off screen (x = -162 on a 393pt screen).
    func swipe(_ row: XCUIElement, toLeading: Bool) {
        let width = app.windows.firstMatch.frame.width
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let y = row.frame.midY
        let a = origin.withOffset(CGVector(dx: width * (toLeading ? 0.15 : 0.85), dy: y))
        let b = origin.withOffset(CGVector(dx: width * (toLeading ? 0.55 : 0.45), dy: y))
        a.press(forDuration: 0.05, thenDragTo: b, withVelocity: 600, thenHoldForDuration: 0.05)
    }

    // A tap on empty nav bar space closes revealed swipe actions. A counter swipe can open the other
    // edge's actions, and both edges allow a full swipe. The bar's centre is not always empty: on
    // the iPhone Duo cover New chat sits there, so take the nearest point clear of every button.
    func closeSwipe() {
        let bar = app.navigationBars.firstMatch.frame
        let buttons = app.navigationBars.firstMatch.buttons.allElementsBoundByIndex.map { $0.frame.insetBy(dx: -6, dy: 0) }
        let y = bar.minY + bar.height * 0.75
        func clear(_ x: CGFloat) -> Bool {
            let p = CGPoint(x: x, y: y)
            return x > bar.minX + 8 && x < bar.maxX - 8 && !buttons.contains { $0.contains(p) }
        }
        var x = bar.midX
        for d in stride(from: CGFloat(0), to: bar.width / 2, by: 8) {
            if clear(bar.midX + d) { x = bar.midX + d; break }
            if clear(bar.midX - d) { x = bar.midX - d; break }
        }
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y)).tap()
        usleep(500_000)
    }

    func settleLabels(excluding before: Set<String>) -> [String] {
        var items: [String] = []
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            items = visibleMenuLabels(excluding: before)
            if !items.isEmpty { break }
            usleep(150_000)
        }
        usleep(300_000)
        return visibleMenuLabels(excluding: before)
    }
}
