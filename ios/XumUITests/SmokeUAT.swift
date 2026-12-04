import XCTest

/// End-to-end smoke of the fixed flows, driven by the scratch smoke runner: mock server A behind
/// a control endpoint (`XUM_UAT_CONTROL_URL`, `/stop` and `/start` take A offline and back) and an
/// optional real-model server B (`XUM_UAT_SERVER2_URL`) holding a pending question card.
final class SmokeUAT: UATCase {
    static let env = ProcessInfo.processInfo.environment
    var serverB: String? { Self.env["XUM_UAT_SERVER2_URL"].flatMap { $0.isEmpty ? nil : $0 } }
    var control: String? { Self.env["XUM_UAT_CONTROL_URL"].flatMap { $0.isEmpty ? nil : $0 } }
    static let serverBName = "UAT real"

    override func setUpWithError() throws {
        // Only ios/scripts/uat-smoke.sh seeds the smoke workspaces; it also sets the control URL.
        guard control != nil else { throw XCTSkip("run through ios/scripts/uat-smoke.sh") }
        try super.setUpWithError()
    }

    // MARK: Helpers

    func launchServer(url: String, name: String, reset: Bool) {
        app = XCUIApplication()
        app.launchEnvironment["XUM_UAT_SERVER_URL"] = url
        app.launchEnvironment["XUM_UAT_TOKEN"] = UATEnv.token
        app.launchEnvironment["XUM_UAT_SERVER_NAME"] = name
        app.launchEnvironment["XUM_UAT_RESET"] = reset ? "1" : "0"
        event("launch \(name)")
        app.launch()
        dismissSystemAlerts()
        XCTAssertTrue(app.tabBars.firstMatch.waitForExistence(timeout: 20) || app.navigationBars.firstMatch.waitForExistence(timeout: 5),
                      "the app did not reach its main screen")
        report.screen = UATFrame(app.windows.firstMatch.frame)
    }

    @discardableResult
    func get(_ path: String) -> String {
        guard let base = control, let url = URL(string: base + path) else { return "no control url" }
        let sem = DispatchSemaphore(value: 0)
        var out = "no reply"
        URLSession.shared.dataTask(with: url) { d, _, e in
            out = d.flatMap { String(data: $0, encoding: .utf8) } ?? "error \(e?.localizedDescription ?? "")"
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 20)
        event("control \(path): \(out)")
        return out
    }

    func open(_ title: String) {
        let row = revealCell(title, maxSwipes: 20)
        XCTAssertTrue(row.exists, "\(title) row not found")
        event("chat open \(title)")
        row.tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10), "\(title): chat did not open")
        sleep(1)
    }

    var composer: XCUIElement {
        let tv = app.textViews.firstMatch
        return tv.waitForExistence(timeout: 3) ? tv : app.textFields.firstMatch
    }

    func type(_ text: String) {
        let f = composer
        XCTAssertTrue(f.waitForExistence(timeout: 5), "composer not found")
        f.tap()
        f.typeText(text)
    }

    var sendButton: XCUIElement { app.buttons["Send"] }
    var stopButton: XCUIElement { app.buttons[Chrome.stopLabel] }

    func texts(containing s: String) -> [String] {
        guard let root = snap() else { return [] }
        return root.all { ($0.elementType == .staticText || $0.elementType == .textView || $0.elementType == .other) && $0.label.contains(s) }.map(\.label)
    }

    func waitText(_ s: String, timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if !texts(containing: s).isEmpty { return true }
            usleep(400_000)
        }
        return false
    }

    func back() {
        let b = app.navigationBars.buttons.element(boundBy: 0)
        if b.exists { b.tap() }
        usleep(800_000)
    }

    func fmt(_ r: CGRect) -> String { String(format: "(%.1f, %.1f, %.1f, %.1f)", r.minX, r.minY, r.width, r.height) }

    // MARK: (a) layout

    func testLayoutChromeAndComposerGap() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let win = app.windows.firstMatch.frame
        report.notes["window"] = fmt(win)
        // On the Duo SpringBoard's first window is not the display, so measure the screenshot instead.
        let shot = XCUIScreen.main.screenshot().image.size
        report.notes["screen"] = fmt(CGRect(origin: .zero, size: shot))
        if win.width < shot.width - 1 { finding("layout", "the app window is \(Int(win.width)) pt wide on a \(Int(shot.width)) pt screen") }
        func statusBar(_ step: String) {
            let sb = springboard.statusBars.firstMatch
            let f = sb.exists ? sb.frame : .zero
            report.notes["statusBar.\(step)"] = sb.exists ? fmt(f) : "not found"
            if sb.exists, f.height > f.width, f.width <= 120 { finding("status-bar", "\(step): the status bar is a vertical column \(fmt(f))") }
        }
        statusBar("workspaces")
        for tab in ["Workspaces", "Inbox"] {
            openTab(tab)
            sleep(1)
            let nav = app.navigationBars.firstMatch
            report.notes["\(tab).navBar"] = nav.exists ? fmt(nav.frame) : "none"
            // A large title is a static text of the tab name taller than an inline title.
            let big = app.staticTexts.matching(NSPredicate(format: "label == %@", tab)).allElementsBoundByIndex
                .map(\.frame).filter { $0.height >= 34 }
            report.notes["\(tab).titleFrames"] = app.staticTexts.matching(NSPredicate(format: "label == %@", tab)).allElementsBoundByIndex.map { fmt($0.frame) }.joined(separator: " ")
            if !big.isEmpty || (nav.exists && nav.frame.height > 70) {
                finding("large-title", "\(tab) shows a large title (nav bar \(fmt(nav.frame)))")
            }
            attachScreenshot("layout-\(tab)")
        }
        openTab("Workspaces")
        open("Chat target")
        let c = composer
        let cf = c.frame
        // The composer's card is the text view's container; take the lowest control in its band.
        let lowest = (app.buttons.allElementsBoundByIndex.map(\.frame) + [cf])
            .filter { $0.minY >= cf.minY - 4 && $0.minY < win.maxY && $0.width > 0 }
            .map(\.maxY).max() ?? cf.maxY
        report.notes["chat.composerText"] = fmt(cf)
        report.notes["chat.composerBottom"] = String(format: "%.1f", lowest)
        report.notes["chat.gapToWindowBottom"] = String(format: "%.1f", win.maxY - lowest)
        statusBar("chat")
        let backButton = app.navigationBars.buttons.element(boundBy: 0)
        report.notes["chat.back"] = backButton.exists ? "\(backButton.label) \(fmt(backButton.frame)) hittable=\(backButton.isHittable)" : "missing"
        attachScreenshot("layout-chat")
        chatMore.tap()
        usleep(900_000)
        statusBar("chat More menu open")
        attachScreenshot("layout-chat-more")
        closeMenu()
        sleep(1)
        statusBar("chat More menu closed")
        event("back")
        XCTAssertTrue(backButton.exists && backButton.isHittable, "back button not hittable")
        backButton.tap()
        let backed = cell(named: "Filler").waitForExistence(timeout: 5)
        report.notes["chat.backWorks"] = "\(backed && !app.buttons["Workspace info"].exists)"
        if !backed || app.buttons["Workspace info"].exists { finding("back", "the chat back button did not return to the list") }
    }

    // MARK: (b) flows

    func testSendThenStopRightAfterSend() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        open("Smoke send")
        type("[mock:list-languages] smoke ping")
        event("send")
        sendButton.tap()
        let replied = waitText("Python", timeout: 20) && sendButton.waitForExistence(timeout: 20)
        report.notes["send.replied"] = "\(replied)"
        if !replied { finding("send", "no reply after Send") }
        type("[mock:long-stream] stop me")
        event("send long")
        sendButton.tap()
        let t0 = Date()
        let stopShown = stopButton.waitForExistence(timeout: 5)
        report.notes["stop.shownAfter"] = String(format: "%.2f", Date().timeIntervalSince(t0))
        if stopShown { stopButton.tap(); event("stop tap") } else { finding("stop", "Stop never appeared after Send") }
        let back = sendButton.waitForExistence(timeout: 8)
        report.notes["stop.sendBackAfter"] = String(format: "%.2f", Date().timeIntervalSince(t0))
        report.notes["stop.failedTexts"] = "\(texts(containing: "Failed").count)"
        report.notes["stop.interrupted"] = "\(texts(containing: "nterrupt").count)"
        attachScreenshot("stop")
        if !back { finding("stop", "Send did not come back after Stop") }
        if !texts(containing: "Failed").isEmpty { finding("stop", "a Failed row after Stop") }
        // The chat keeps working after the Stop.
        type("[mock:list-languages] after stop")
        sendButton.tap()
        let after = waitText("after stop", timeout: 10) && sendButton.waitForExistence(timeout: 20)
        if !after { finding("stop", "a send after Stop did not go through") }
    }

    func testQueueThenEditAndRemove() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        open("Smoke queue")
        let caption = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Queued'")).firstMatch
        // A mock long stream lasts about 20 s, so each case starts its own busy turn.
        func queueWhileBusy(_ text: String) -> Bool {
            if !stopButton.exists {
                type("[mock:long-stream] keep busy")
                sendButton.tap()
                XCTAssertTrue(stopButton.waitForExistence(timeout: 5), "stream did not start")
            }
            type(text)
            event("queue send \(text)")
            // While streaming the composer's send control queues.
            let sendWhileBusy = app.buttons.matching(NSPredicate(format: "label == 'Send' OR label BEGINSWITH 'Queue'")).firstMatch
            report.notes["queue.sendLabel"] = sendWhileBusy.exists ? sendWhileBusy.label : "none"
            if sendWhileBusy.exists { sendWhileBusy.tap() } else { app.keyboards.buttons["return"].tap() }
            return caption.waitForExistence(timeout: 5)
        }
        func stopAndSettle() {
            if stopButton.exists { stopButton.tap() }
            _ = sendButton.waitForExistence(timeout: 8)
            sleep(2)
        }
        // Remove.
        let queued = queueWhileBusy("queued removed")
        report.notes["queue.dock"] = queued ? caption.label : "missing"
        attachScreenshot("queue-dock")
        guard queued else { finding("queue", "no Queued dock after sending while busy"); stopAndSettle(); return }
        event("queue remove")
        let remove = app.buttons["Remove queued message"]
        if !remove.waitForExistence(timeout: 1) { caption.tap() }
        XCTAssertTrue(remove.waitForExistence(timeout: 3), "Remove button missing")
        remove.tap()
        let gone = waitGone(caption, timeout: 4)
        report.notes["queue.removed"] = "\(gone)"
        if !gone { finding("queue", "the Queued dock stayed after Remove") }
        stopAndSettle()
        let leaked = texts(containing: "queued removed").filter { !$0.contains("Queued") }
        report.notes["queue.removedTextInTranscript"] = "\(leaked.count)"
        if !leaked.isEmpty { finding("queue", "the removed queued message was sent anyway") }
        // Edit.
        XCTAssertTrue(queueWhileBusy("queued edited"), "requeue failed")
        event("queue edit")
        caption.tap()
        let edit = app.buttons["Edit"]
        XCTAssertTrue(edit.waitForExistence(timeout: 3), "Edit not in the queued menu")
        edit.tap()
        sleep(1)
        let field = (composer.value as? String) ?? ""
        report.notes["queue.afterEdit.composer"] = field
        report.notes["queue.afterEdit.dock"] = "\(caption.exists)"
        attachScreenshot("queue-edit")
        if !field.contains("queued edited") { finding("queue", "Edit did not put the queued text back in the composer (composer: \"\(field)\")") }
        if caption.exists { finding("queue", "the Queued dock stayed after Edit") }
        stopAndSettle()
        let editedSent = texts(containing: "queued edited").filter { !$0.contains("Queued") && $0 != field }
        report.notes["queue.editedTextInTranscript"] = "\(editedSent.count)"
    }

    func testOfflineDeferredSend() throws {
        guard control != nil else { throw XCTSkip("no control url") }
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        open("Smoke offline")
        get("/stop")
        let reconnecting = waitText("Reconnecting", timeout: 30)
        report.notes["offline.reconnectingShown"] = "\(reconnecting)"
        attachScreenshot("offline-reconnecting")
        type("[mock:list-languages] deferred ping")
        event("send offline")
        sendButton.tap()
        sleep(2)
        let field = (composer.value as? String) ?? ""
        report.notes["offline.composerAfterSend"] = field
        report.notes["offline.notSent"] = "\(texts(containing: "Not sent").count)"
        attachScreenshot("offline-send")
        get("/start")
        let delivered = waitText("deferred ping", timeout: 60)
        let replied = delivered && waitText("Python", timeout: 30)
        sleep(3)
        let copies = texts(containing: "deferred ping").count
        report.notes["offline.delivered"] = "\(delivered)"
        report.notes["offline.copies"] = "\(copies)"
        attachScreenshot("offline-back")
        if !delivered { finding("offline", "the deferred send never reached the chat after the server came back") }
        if copies > 1 { finding("offline", "the deferred message shows \(copies) times") }
        _ = replied
    }

    func testCompact() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        open("Smoke compact")
        type("/compact")
        event("compact send")
        sendButton.tap()
        let done = waitText("ompact", timeout: 30)
        sleep(4)
        report.notes["compact.texts"] = texts(containing: "ompact").prefix(5).joined(separator: " | ")
        report.notes["compact.sendBack"] = "\(sendButton.waitForExistence(timeout: 20))"
        attachScreenshot("compact")
        if !done { finding("compact", "/compact showed no compaction row") }
        type("[mock:list-languages] after compact")
        sendButton.tap()
        if !(waitText("after compact", timeout: 10) && sendButton.waitForExistence(timeout: 20)) {
            finding("compact", "a send after /compact did not go through")
        }
    }

    func testForkFromMoreMenu() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        open("Smoke fork")
        let before = app.navigationBars.staticTexts.allElementsBoundByIndex.map(\.label)
        chatMore.tap()
        XCTAssertTrue(app.buttons["Fork workspace"].waitForExistence(timeout: 3), "Fork workspace missing")
        // Each message's action row has its own "Fork workspace" icon button; the menu row is the wide one.
        let fork = app.buttons.matching(NSPredicate(format: "label == 'Fork workspace'")).allElementsBoundByIndex
            .max { $0.frame.width < $1.frame.width }!
        event("fork")
        fork.tap()
        sleep(5)
        let after = app.navigationBars.staticTexts.allElementsBoundByIndex.map(\.label)
        report.notes["fork.titleBefore"] = before.joined(separator: " | ")
        report.notes["fork.titleAfter"] = after.joined(separator: " | ")
        report.notes["fork.errors"] = texts(containing: "Failed").joined(separator: " | ")
        attachScreenshot("fork")
        if after == before { finding("fork", "Fork workspace did not open a new chat (header unchanged)") }
        back()
        let forks = app.cells.containing(NSPredicate(format: "label CONTAINS 'Smoke fork'")).count
        report.notes["fork.rowsNamedSmokeFork"] = "\(forks)"
    }

    func testArchiveFromContextMenu() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        let row = revealCell("Smoke archive", maxSwipes: 20)
        XCTAssertTrue(row.exists, "row missing")
        row.press(forDuration: 1.2)
        let b = app.buttons["Archive workspace"]
        XCTAssertTrue(b.waitForExistence(timeout: 3), "Archive missing")
        event("archive")
        b.tap()
        let gone = waitGone(row, timeout: 6)
        report.notes["archive.rowGone"] = "\(gone)"
        if !gone { finding("archive", "the archived row stayed in the list") }
        let archived = revealCell("Archived", maxSwipes: 20)
        if archived.exists {
            archived.tap()
            let listed = app.cells.containing(NSPredicate(format: "label CONTAINS 'Smoke archive'")).firstMatch.waitForExistence(timeout: 6)
            report.notes["archive.inArchived"] = "\(listed)"
            attachScreenshot("archived")
            if !listed { finding("archive", "the archived workspace is not in Archived") }
        }
    }

    // Runs before testOfflineDeferredSend (XCTest runs a class's tests by name): restarting server A
    // interrupts the seeded children, and the tree shows only working children.
    func testChildRowsExpandAndCollapse() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        let parent = revealCell("Tree parent", maxSwipes: 20)
        XCTAssertTrue(parent.exists, "Tree parent missing")
        let child = app.cells.containing(NSPredicate(format: "label CONTAINS 'Tree child'")).firstMatch
        report.notes["tree.childVisibleAtStart"] = "\(child.exists)"
        report.notes["tree.parentLabel"] = parent.label
        let toggle = app.buttons.matching(NSPredicate(format: "label == 'Expand' OR label == 'Collapse'")).allElementsBoundByIndex
            .first { abs($0.frame.midY - parent.frame.midY) < parent.frame.height }
        report.notes["tree.toggle"] = toggle.map { "\($0.label) \(fmt($0.frame))" } ?? "none"
        attachScreenshot("tree-start")
        guard let toggle else { finding("tree", "no Expand/Collapse control on the parent row"); return }
        let startLabel = toggle.label
        event("tree toggle 1")
        toggle.tap()
        sleep(1)
        let visible1 = child.exists && child.isHittable
        attachScreenshot("tree-toggled")
        event("tree toggle 2")
        let toggle2 = app.buttons.matching(NSPredicate(format: "label == 'Expand' OR label == 'Collapse'")).allElementsBoundByIndex
            .first { abs($0.frame.midY - parent.frame.midY) < parent.frame.height }
        toggle2?.tap()
        sleep(1)
        let visible2 = child.exists && child.isHittable
        report.notes["tree.sequence"] = "\(startLabel): child after 1st tap=\(visible1), after 2nd tap=\(visible2)"
        let kids = app.cells.containing(NSPredicate(format: "label CONTAINS 'Tree child'")).count
        report.notes["tree.childRows"] = "\(kids)"
        if visible1 == visible2 { finding("tree", "Expand/Collapse did not change the child rows (\(startLabel), child visible \(visible1) then \(visible2))") }
    }

    func testUnicodeLineSeparator() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        open("Smoke unicode")
        let seeded = waitText("line two", timeout: 5) || waitText("line one", timeout: 2)
        report.notes["unicode.seededRendered"] = "\(seeded)"
        attachScreenshot("unicode-seeded")
        type("typed one\u{2028}typed two [mock:list-languages]")
        sendButton.tap()
        let ok = waitText("typed", timeout: 10) && sendButton.waitForExistence(timeout: 20)
        sleep(2)
        report.notes["unicode.typedDelivered"] = "\(ok)"
        report.notes["unicode.appState"] = "\(app.state.rawValue)"
        attachScreenshot("unicode-typed")
        if app.state != .runningForeground { finding("unicode", "the app left the foreground after a U+2028 message") }
        if !seeded { finding("unicode", "the seeded U+2028 message did not render") }
        if !ok { finding("unicode", "a typed U+2028 message did not go through") }
    }

    func testQuestionCardAnswer() throws {
        guard let b = serverB else { throw XCTSkip("no real-model server") }
        launch()
        launchServer(url: b, name: Self.serverBName, reset: false)
        let row = cell(named: "Question card")
        if !row.waitForExistence(timeout: 20) {
            // The new server may not be the active one: pick it in the pill.
            let pill = app.navigationBars.buttons.matching(NSPredicate(format: "label CONTAINS 'UAT'")).firstMatch
            pill.tap()
            let item = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", Self.serverBName)).firstMatch
            if item.waitForExistence(timeout: 3) { item.tap() }
        }
        open("Question card")
        let option = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Red'")).firstMatch
        let shown = option.waitForExistence(timeout: 30)
        report.notes["question.cardShown"] = "\(shown)"
        report.notes["question.texts"] = texts(containing: "color").prefix(3).joined(separator: " | ")
        attachScreenshot("question-card")
        guard shown else { finding("question", "no question card with option Red"); return }
        event("question answer")
        option.tap()
        let submit = app.buttons["Submit"]
        if submit.waitForExistence(timeout: 3) { submit.tap() }
        let cardGone = waitGone(option, timeout: 15)
        report.notes["question.cardGoneAfterSubmit"] = "\(cardGone)"
        sleep(2)
        report.notes["question.answerTexts"] = texts(containing: "Red").prefix(3).joined(separator: " | ")
        attachScreenshot("question-answered")
        if !cardGone { finding("question", "the question card stayed after Submit") }
    }

    func testSwitchServersWithChatAndSettingsOpen() throws {
        guard let b = serverB else { throw XCTSkip("no real-model server") }
        launch()
        launchServer(url: b, name: Self.serverBName, reset: false)
        // Make A current: open the pill and pick UAT mock.
        func pick(_ name: String) {
            let pill = app.navigationBars.buttons.matching(NSPredicate(format: "label CONTAINS 'UAT'")).firstMatch
            XCTAssertTrue(pill.waitForExistence(timeout: 5), "server pill missing")
            pill.tap()
            let item = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
            XCTAssertTrue(item.waitForExistence(timeout: 3), "\(name) not in the server menu")
            event("switch to \(name)")
            item.tap()
            sleep(2)
        }
        // ChatView hides the tab bar, so on iPhone a chat and Settings cannot both be on screen: the
        // chat is opened and closed in the Workspaces stack, and a Settings page stays pushed in its tab.
        openTab("Workspaces")
        if !cell(named: "Filler").waitForExistence(timeout: 5) { pick(UATEnv.serverName) }
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 15), "server A list not shown")
        openTab("Settings")
        sleep(1)
        let page = app.cells.element(boundBy: 1)
        report.notes["switch.settingsPage"] = page.exists ? page.label : "none"
        if page.exists { page.tap(); sleep(1) }
        openTab("Workspaces")
        open("Chat target")
        report.notes["switch.tabBarInChat"] = "\(app.tabBars.firstMatch.exists && app.tabBars.firstMatch.isHittable)"
        attachScreenshot("switch-chat-open")
        back()
        pick(Self.serverBName)
        report.notes["switch.appState"] = "\(app.state.rawValue)"
        let bList = cell(named: "Question card").waitForExistence(timeout: 15)
        let staleChat = app.buttons["Workspace info"].exists
        report.notes["switch.bListShown"] = "\(bList)"
        report.notes["switch.staleChatFromA"] = "\(staleChat)"
        attachScreenshot("switch-workspaces-after")
        if app.state != .runningForeground { finding("switch", "the app left the foreground on a server switch") }
        if !bList { finding("switch", "after switching to \(Self.serverBName) the Workspaces tab does not list its chats") }
        if staleChat { finding("switch", "the chat from the old server is still open after the switch") }
        openTab("Settings")
        sleep(1)
        report.notes["switch.settingsAfter"] = app.navigationBars.firstMatch.exists ? app.navigationBars.firstMatch.identifier : "none"
        attachScreenshot("switch-settings-after")
        if !app.navigationBars.buttons.matching(NSPredicate(format: "label CONTAINS 'UAT'")).firstMatch.exists { back() }
        pick(UATEnv.serverName)
        openTab("Workspaces")
        let aBack = cell(named: "Filler").waitForExistence(timeout: 15)
        report.notes["switch.backToA"] = "\(aBack)"
        if !aBack { finding("switch", "switching back to \(UATEnv.serverName) did not show its list") }
        open("Chat target")
        report.notes["switch.chatAfterBack"] = "true"
    }

    // MARK: (c) relaunch loop

    func testRelaunchLoopWithTaps() throws {
        var log: [String] = []
        for i in 1...10 {
            launch(reset: i == 1)
            let ok = cell(named: "Filler").waitForExistence(timeout: 20)
            var step = "\(i): list=\(ok)"
            if ok {
                let r = revealCell(i % 2 == 0 ? "Chat target" : "Long transcript")
                if r.exists { r.tap(); step += " chat=\(app.buttons["Workspace info"].waitForExistence(timeout: 8))"; back() }
                openTab("Inbox"); openTab("Settings"); openTab("Workspaces")
            }
            step += " state=\(app.state.rawValue)"
            log.append(step)
            if app.state != .runningForeground { finding("relaunch", "launch \(i): the app is not in the foreground (state \(app.state.rawValue))") }
            app.terminate()
        }
        report.notes["relaunch.log"] = log.joined(separator: " | ")
    }
}
