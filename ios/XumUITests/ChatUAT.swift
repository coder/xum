import XCTest

/// The chat: transcript scrolling under the header, send with its status line and docks, Stop,
/// keyboard, rotation, the info sheet and More menu.
final class ChatUAT: UATCase {
    /// The composer is the text input in the lower part of the screen (its placeholder goes
    /// away once text is typed, so it cannot be the key).
    static let composerMatch: (XCUIElementSnapshot) -> Bool = {
        ($0.elementType == .textView || $0.elementType == .textField) && $0.frame.minY > 200
    }

    func chrome(_ title: String) -> [String: (XCUIElementSnapshot) -> Bool] {
        [
            "navBar": Chrome.anyNavBar,
            "title": Chrome.text(title),
            "info": Chrome.button("Workspace info"),
            "more": { $0.elementType == .button && $0.label == "More" && $0.identifier != "TopOverflowBarButtonItem" },
            "composer": Self.composerMatch,
            "send": Chrome.button("Send"),
            "stop": Chrome.button(Chrome.stopLabel),
        ]
    }

    func openChat(_ title: String) {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        let row = revealCell(title)
        XCTAssertTrue(row.exists, "\(title) row not found")
        event("chat open \(title)")
        row.tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10), "chat did not open")
        sleep(2)
    }

    var composer: XCUIElement {
        let tv = app.textViews.firstMatch
        return tv.waitForExistence(timeout: 3) ? tv : app.textFields.firstMatch
    }

    func testTranscriptScrollKeepsHeaderPinned() throws {
        let title = "Long transcript"
        openChat(title)
        let c = chrome(title)
        let start = sample("chat bottom", c)
        for k in ["navBar", "title", "info", "more"] { if let f = start.frames[k] { report.stableRegions["chat.\(k)"] = f } }
        event("transcript slow scroll start")
        for i in 1...8 {
            drag(points: -80, from: CGVector(dx: 0.5, dy: 0.3), velocity: 400)
            sample("chat slow up \(i * 80)pt", c)
        }
        event("transcript slow scroll end")
        event("transcript fast scroll start")
        for i in 1...4 { app.swipeDown(velocity: .fast); sample("chat fling up \(i)", c) }
        for i in 1...6 { app.swipeUp(velocity: .fast); sample("chat fling down \(i)", c) }
        event("transcript fast scroll end")
        let samples = report.samples
        for key in ["navBar", "title", "info", "more", "composer"] {
            let d = ChromeCheck.drift(samples, key: key)
            report.notes["chat.\(key).maxDy"] = String(format: "%.1f", d.maxDy)
            if start.frames[key] == nil { finding("sticky-chrome", "chat: \(key) not found"); continue }
            if d.maxDy > 1 { finding("sticky-chrome", "chat: \(key) moved \(String(format: "%.1f", d.maxDy)) pt while the transcript scrolled") }
            if !d.missingSteps.isEmpty { finding("sticky-chrome", "chat: \(key) was gone at \(d.missingSteps.joined(separator: ", "))") }
        }
    }

    func testSendShowsStatusLineAndKeepsComposerSteady() throws {
        let title = "Chat target"
        openChat(title)
        let c = chrome(title)
        let field = composer
        XCTAssertTrue(field.waitForExistence(timeout: 5), "composer not found")
        let beforeKeyboard = sample("before keyboard", c)
        event("keyboard show")
        field.tap()
        let kbShown = app.keyboards.firstMatch.waitForExistence(timeout: 3)
        report.notes["keyboard.shown"] = "\(kbShown)"
        sleep(1)
        let withKeyboard = sample("keyboard up", c)
        compareHeader(beforeKeyboard, withKeyboard, "keyboard up")
        field.typeText("[mock:list-languages] uat ping")
        sleep(1)
        let typed = sample("typed", c)
        guard let comp = typed.frames["composer"] else { return finding("composer", "composer gone after typing") }

        let band = CGRect(x: 0, y: comp.y - 160, width: report.screen.w, height: 160)
        let sendTap = Date()
        event("send tap")
        app.buttons["Send"].tap()
        var trace: [UATReport.Sample] = []
        while Date().timeIntervalSince(sendTap) < 8 {
            trace.append(sample(String(format: "after send %.2fs", Date().timeIntervalSince(sendTap)), c, labelsIn: band))
        }
        event("status trace end")
        analyzeComposer(trace, since: sendTap)
        let firstStop = trace.first { $0.frames["stop"] != nil }
        report.notes["send.stopVisibleAfter"] = firstStop.map { String(format: "%.2f", $0.t - sendTap.timeIntervalSince1970) } ?? "never"

        event("keyboard hide")
        // Drag the transcript itself: with the keyboard up the composer covers the window's
        // middle, where `app.swipeDown` starts, so that swipe drags the text field instead.
        let up = sample("before drag", c)
        let screenH = Double(report.screen.h)
        let top = up.frames["navBar"].map { $0.y + $0.h } ?? screenH * 0.12
        let bottom = up.frames["composer"]?.y ?? screenH * 0.5
        func point(_ fraction: Double) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: report.screen.w / 2, dy: top + (bottom - top) * fraction))
        }
        // Toward the newest messages: the keyboard stays.
        point(0.8).press(forDuration: 0.05, thenDragTo: point(0.3))
        sleep(1)
        let keptOnUpSwipe = app.keyboards.firstMatch.exists
        report.notes["keyboard.keptOnUpSwipe"] = "\(keptOnUpSwipe)"
        if !keptOnUpSwipe {
            finding("keyboard", "a swipe toward the newest messages hid the keyboard")
            composer.tap()
            _ = app.keyboards.firstMatch.waitForExistence(timeout: 3)
        }
        // A short drag toward older messages, far above the keyboard: it hides.
        point(0.2).press(forDuration: 0.05, thenDragTo: point(0.5))
        let kbHidden = waitGone(app.keyboards.firstMatch, timeout: 2)
        report.notes["keyboard.hiddenByDrag"] = "\(kbHidden)"
        if !kbHidden {
            finding("keyboard", "a short drag of the transcript toward older messages does not hide the keyboard")
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4)).tap()
        }
        sleep(1)
        compareHeader(beforeKeyboard, sample("keyboard hidden", c), "keyboard hidden")
    }

    /// The composer may move by the height of a dock or the keyboard, never twice for one change.
    private func analyzeComposer(_ trace: [UATReport.Sample], since: Date) {
        var jumps: [String] = []
        var maxJump = 0.0
        for (a, b) in zip(trace, trace.dropFirst()) {
            guard let fa = a.frames["composer"], let fb = b.frames["composer"] else { continue }
            let dy = fb.y - fa.y
            if abs(dy) > 1 {
                jumps.append(String(format: "%+.0f pt at %.2fs", dy, b.t - since.timeIntervalSince1970))
                maxJump = max(maxJump, abs(dy))
            }
        }
        report.notes["send.composerMoves"] = jumps.joined(separator: ", ")
        report.notes["send.composerMaxJump"] = String(format: "%.0f", maxJump)
        if jumps.count > 2 { finding("dock-motion", "the composer moved \(jumps.count) times in one send: \(jumps.joined(separator: ", "))") }
        let emptyBand = trace.filter { ($0.labels ?? []).isEmpty && $0.frames["stop"] != nil }
        report.notes["send.samplesWithoutStatusText"] = "\(emptyBand.count)/\(trace.count)"
    }

    private func compareHeader(_ a: UATReport.Sample, _ b: UATReport.Sample, _ when: String) {
        for key in ["navBar", "title", "more"] {
            guard let fa = a.frames[key] else { continue }
            guard let fb = b.frames[key] else { finding("sticky-chrome", "chat: \(key) gone with \(when)"); continue }
            if abs(fa.y - fb.y) > 1 || abs(fa.h - fb.h) > 1 {
                finding("sticky-chrome", "chat: \(key) moved with \(when): y \(Int(fa.y)) -> \(Int(fb.y)), h \(Int(fa.h)) -> \(Int(fb.h))")
            }
        }
    }

    func testStopInterruptsTheTurn() throws {
        let title = "Chat target"
        openChat(title)
        let field = composer
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("[mock:long-stream] keep streaming until stopped")
        let tap = Date()
        event("send long stream")
        app.buttons["Send"].tap()
        let stop = app.buttons[Chrome.stopLabel]
        guard stop.waitForExistence(timeout: 6) else { return finding("stop", "Stop never appeared after Send") }
        report.notes["stop.visibleAfter"] = String(format: "%.2f", Date().timeIntervalSince(tap))
        sleep(2)
        let stopTap = Date()
        event("stop tap")
        stop.tap()
        let sendBack = app.buttons["Send"].waitForExistence(timeout: 6)
        report.notes["stop.sendBackAfter"] = sendBack ? String(format: "%.2f", Date().timeIntervalSince(stopTap)) : "never"
        if !sendBack { finding("stop", "Send did not come back within 6 s of Stop") }
        sleep(2)
        let interrupted = app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] 'interrupted'")).count
        let failed = app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] 'failed'")).count
        report.notes["stop.interruptedTexts"] = "\(interrupted)"
        report.notes["stop.failedTexts"] = "\(failed)"
        attachScreenshot("after-stop")
        if failed > 0 { finding("stop", "after Stop the transcript says Failed (\(failed) texts)") }
    }

    func testInfoSheetMoreMenuAndRotation() throws {
        let title = "Chat target"
        openChat(title)
        let c = chrome(title)
        let before = sample("chat rest", c)

        event("info sheet open")
        app.buttons["Workspace info"].tap()
        sleep(1)
        attachScreenshot("workspace-info")
        event("info sheet close")
        let close = ["Done", "Close"].lazy.map { self.app.buttons[$0] }.first { $0.exists }
        if let close { close.tap() } else {
            let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
            top.press(forDuration: 0.05, thenDragTo: top.withOffset(CGVector(dx: 0, dy: 600)), withVelocity: 1500, thenHoldForDuration: 0)
        }
        sleep(1)
        compareHeader(before, sample("info closed", c), "the info sheet closed")

        let baseline = buttonLabels()
        event("more menu open")
        chatMore.tap()
        usleep(800_000)
        report.notes["moreMenu"] = visibleMenuLabels(excluding: baseline).joined(separator: " | ")
        event("more menu close")
        closeMenu()
        sleep(1)

        event("rotate landscape")
        XCUIDevice.shared.orientation = .landscapeLeft
        sleep(2)
        let land = sample("landscape", c)
        let win = app.windows.firstMatch.frame
        report.notes["rotation.window"] = "\(Int(win.width))x\(Int(win.height))"
        let rotated = win.width > win.height
        report.notes["rotation.applied"] = "\(rotated)"
        if rotated {
            attachScreenshot("landscape")
            for key in ["title", "more", "composer"] where land.frames[key] == nil {
                finding("rotation", "landscape: \(key) is missing")
            }
        }
        event("rotate portrait")
        XCUIDevice.shared.orientation = .portrait
        sleep(2)
        compareHeader(before, sample("portrait again", c), "rotation back to portrait")
    }
}
