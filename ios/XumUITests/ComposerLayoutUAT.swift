import XCTest

@MainActor
final class ComposerLayoutUAT: XCTestCase {
    private func demoApp(arguments: [String] = []) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = arguments
        app.launch()
        let demo = app.buttons["Try the demo"]
        if demo.waitForExistence(timeout: 3) { demo.tap() }
        return app
    }

    private func demoChat() -> XCUIApplication {
        let app = demoApp()
        let attach = app.buttons["Attach"]
        if !attach.waitForExistence(timeout: 3) {
            let chat = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Add rate limiting to the public API'")).firstMatch
            XCTAssertTrue(chat.waitForExistence(timeout: 10))
            chat.tap()
        }
        XCTAssertTrue(attach.waitForExistence(timeout: 10))
        return app
    }

    func testNewChatCompletesAnInlineSkillBeforeTheFirstSend() {
        let app = demoApp()
        let newChat = app.buttons["New chat"].firstMatch
        XCTAssertTrue(newChat.waitForExistence(timeout: 10))
        newChat.tap()
        let editor = app.textViews.firstMatch
        let field = editor.waitForExistence(timeout: 5) ? editor : app.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("Use $")
        let skill = app.buttons["$deep-research"]
        XCTAssertTrue(skill.waitForExistence(timeout: 5))
        let other = app.buttons["$background-monitors"]
        XCTAssertTrue(other.exists)
        field.typeText("deep")
        XCTAssertTrue(other.waitForNonExistence(timeout: 5))
        skill.tap()
        XCTAssertTrue(skill.waitForNonExistence(timeout: 5))
        field.typeText("on this project")
        XCTAssertEqual(field.value as? String, "Use $deep-research on this project")
    }

    func testToolSheet() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPad tool presentation")
        let original = XCUIDevice.shared.orientation
        defer { XCUIDevice.shared.orientation = original }
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = demoChat()
        let group = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '5 steps,'")).firstMatch
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.64, dy: 0.3))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.64, dy: 0.75)))
        XCTAssertTrue(group.waitForExistence(timeout: 5))
        if group.value as? String == "Collapsed" { group.tap() }
        let step = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'bash,'")).firstMatch
        XCTAssertTrue(step.waitForExistence(timeout: 5))
        step.tap()
        let next = app.buttons["Next step"]
        XCTAssertTrue(next.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Output"].isSelected)
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "preview"
        shot.lifetime = .keepAlways
        add(shot)
        let close = app.buttons["Close"].firstMatch
        XCTAssertLessThan(close.frame.minX, app.frame.midX, "Step detail should open over the chat, not in the trailing column")
        XCTAssertTrue(next.isHittable)
        next.tap()
        XCTAssertTrue(app.staticTexts["Step 3 of 5"].waitForExistence(timeout: 5))
        app.buttons["Previous step"].tap()
        XCTAssertTrue(app.staticTexts["Step 2 of 5"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Output"].isSelected)
        app.buttons["Command"].tap()
        XCTAssertTrue(app.buttons["Command"].isSelected)
        XCTAssertTrue(app.buttons["Copy"].isHittable)
        app.buttons["Call"].tap()
        app.buttons["Output"].tap()
        close.tap()
        XCTAssertTrue(next.waitForNonExistence(timeout: 5))
    }

    func testWideChatToolbarHasSeparateTouchTargets() throws {
        let app = demoChat()
        try XCTSkipUnless(min(app.frame.width, app.frame.height) >= 700, "Run on a wide window")
        let buttons = ["Notifications", "Workspace info", "More"].map { app.navigationBars.buttons[$0].firstMatch }
        for button in buttons {
            XCTAssertTrue(button.waitForExistence(timeout: 5))
            XCTAssertGreaterThanOrEqual(button.frame.width, 43.5)
            XCTAssertGreaterThanOrEqual(button.frame.height, 43.5)
        }
        for (left, right) in zip(buttons, buttons.dropFirst()) {
            XCTAssertFalse(left.frame.intersects(right.frame))
        }
    }

    func testSidebarTargetsAndSearchReturnToTheWorkspaceList() throws {
        let app = demoApp(arguments: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let show = app.buttons["Show sidebar"].firstMatch
        if show.exists { show.tap() }
        try XCTSkipUnless(min(app.frame.width, app.frame.height) >= 600, "Run with a split-view sidebar")
        let inbox = app.buttons["Inbox"].firstMatch
        let settings = app.buttons["Settings"].firstMatch
        let newChat = app.buttons["New chat"].firstMatch
        XCTAssertTrue(newChat.waitForExistence(timeout: 5))
        for button in [inbox, settings] {
            XCTAssertTrue(button.waitForExistence(timeout: 5))
            XCTAssertTrue(button.isHittable)
            XCTAssertEqual(button.frame.midY, newChat.frame.midY, accuracy: 1)
        }
        XCTAssertLessThanOrEqual(inbox.frame.maxX, settings.frame.minX)
        XCTAssertLessThanOrEqual(settings.frame.maxX, newChat.frame.minX)
        let workspaces = app.buttons["Workspaces"].firstMatch
        for button in [inbox, settings] {
            let original = button.frame
            button.tap()
            XCTAssertTrue(workspaces.waitForExistence(timeout: 5))
            XCTAssertEqual(button.frame.midX, original.midX, accuracy: 1)
            XCTAssertEqual(button.frame.midY, original.midY, accuracy: 1)
            workspaces.tap()
            XCTAssertTrue(workspaces.waitForNonExistence(timeout: 5))
        }
        let search = app.buttons["Search workspaces"].firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        app.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        XCTAssertFalse(field.exists)
    }

    func testCompactSidebarGapAndLeadingChatTitle() throws {
        let device = XCUIDevice.shared
        let original = device.orientation
        defer { device.orientation = original }
        device.orientation = .landscapeLeft
        let app = demoChat()
        try XCTSkipUnless(min(app.frame.width, app.frame.height) >= 600, "Run with a split-view sidebar")
        let show = app.buttons["Show sidebar"].firstMatch
        if show.exists { show.tap() }
        let hide = app.buttons["Hide sidebar"].firstMatch
        XCTAssertTrue(hide.waitForExistence(timeout: 5))
        let filter = app.segmentedControls.firstMatch
        let firstSection = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'harbor-api,'")).firstMatch
        XCTAssertTrue(filter.waitForExistence(timeout: 5))
        XCTAssertTrue(firstSection.waitForExistence(timeout: 5))
        let gap = firstSection.frame.minY - filter.frame.maxY
        XCTAssertGreaterThanOrEqual(gap, 0)
        XCTAssertLessThanOrEqual(gap, 12)

        let bar = app.navigationBars
        let title = bar.staticTexts["Add rate limiting to the public API"].firstMatch
        let context = bar.staticTexts.matching(NSPredicate(format: "label CONTAINS 'harbor-api'")).firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertTrue(context.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(title.frame.width, 100)
        XCTAssertGreaterThan(context.frame.width, 100)
        XCTAssertEqual(title.frame.minX, context.frame.minX, accuracy: 1)
        XCTAssertGreaterThanOrEqual(title.frame.minX, hide.frame.maxX)
        XCTAssertLessThanOrEqual(title.frame.minX - hide.frame.maxX, 32)
        XCTAssertTrue(context.label.contains("rate-limit"))
        hide.tap()
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        XCTAssertGreaterThanOrEqual(title.frame.minX, show.frame.maxX)
        XCTAssertLessThanOrEqual(title.frame.minX - show.frame.maxX, 32)
    }

    func testSidebarActionsStayPutWhileTyping() throws {
        let device = XCUIDevice.shared
        let original = device.orientation
        defer { device.orientation = original }
        device.orientation = .landscapeLeft
        let app = demoChat()
        try XCTSkipUnless(app.frame.width >= 1160, "Run in a full-size tablet window")
        let show = app.buttons["Show sidebar"].firstMatch
        if show.exists { show.tap() }
        let inbox = app.buttons["Inbox"].firstMatch
        XCTAssertTrue(inbox.waitForExistence(timeout: 5))
        let frame = inbox.frame
        app.textViews.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5)).tap()
        try XCTSkipUnless(app.keyboards.firstMatch.waitForExistence(timeout: 5), "Requires the software keyboard")
        XCTAssertEqual(inbox.frame, frame)
    }

    func testReadableChatAcrossWideWindowRotations() throws {
        let device = XCUIDevice.shared
        let original = device.orientation
        defer { device.orientation = original }
        device.orientation = .landscapeLeft
        let app = demoChat()
        try XCTSkipUnless(app.frame.width >= 1160, "Run in a full-size tablet window")
        let hide = app.buttons["Hide sidebar"].firstMatch
        if !hide.exists { app.buttons["Show sidebar"].firstMatch.tap() }
        XCTAssertTrue(hide.waitForExistence(timeout: 5))

        func checkColumn(_ name: String) throws {
            let send = app.buttons["Send"].firstMatch
            XCTAssertTrue(send.waitForExistence(timeout: 5))
            let chat = try XCTUnwrap(app.collectionViews.allElementsBoundByIndex.first {
                $0.frame.contains(CGPoint(x: send.frame.midX, y: app.frame.midY))
            })
            let cell = chat.cells.firstMatch
            XCTAssertTrue(cell.waitForExistence(timeout: 5))
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = name
            shot.lifetime = .keepAlways
            add(shot)
            XCTAssertEqual(cell.frame.width, 720, accuracy: 1)
            XCTAssertEqual(cell.frame.midX, chat.frame.midX, accuracy: 1)
            XCTAssertLessThanOrEqual(send.frame.maxX, cell.frame.maxX + 1)
        }

        try checkColumn("Landscape with sidebar")
        device.orientation = .portrait
        if hide.exists { hide.tap() }
        XCTAssertTrue(app.buttons["Show sidebar"].firstMatch.waitForExistence(timeout: 5))
        try checkColumn("Portrait without sidebar")
    }

    func testModelSearchCanBeClearedAndRefinedAboveTheKeyboard() throws {
        let device = XCUIDevice.shared
        let original = device.orientation
        defer { device.orientation = original }
        if UIDevice.current.userInterfaceIdiom == .pad { device.orientation = .landscapeLeft }
        let app = demoChat()
        let chip = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Model: '")).firstMatch
        chip.tap()
        let search = app.textFields.matching(NSPredicate(format: "placeholderValue CONTAINS 'models'")).firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("astra")
        let astra = app.buttons["GPT-6.3 Astra"].firstMatch
        XCTAssertTrue(astra.waitForExistence(timeout: 5) && astra.isHittable)
        let clear = app.buttons["Clear search"].firstMatch
        clear.tap()
        XCTAssertTrue(search.isHittable)
        search.typeText("astra opus")
        XCTAssertTrue(astra.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["No matching models"].firstMatch.isHittable)
        clear.tap()
        search.typeText("6.3 gpt astra")
        XCTAssertTrue(astra.waitForExistence(timeout: 5) && astra.isHittable)
        astra.tap()
        if app.buttons["OK"].exists { app.buttons["OK"].tap() }
        XCTAssertTrue(chip.label.contains("Astra"), chip.label)
    }

    func testCompactModelSearchKeepsThinkingAvailableUntilOK() throws {
        let app = demoChat()
        try XCTSkipUnless(app.frame.width < 600, "Run on a phone or closed Duo")
        let chip = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Model: '")).firstMatch
        app.textViews.firstMatch.tap()
        chip.tap()
        let search = app.textFields.matching(NSPredicate(format: "placeholderValue BEGINSWITH 'Search '")).firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        XCTAssertTrue(search.isHittable)
        search.tap()
        search.typeText("opus")
        let opus = app.buttons["Opus 5.5"]
        XCTAssertTrue(opus.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Haiku 5.5"].exists)
        let thinking = app.sliders["Thinking"]
        let ok = app.buttons["OK"]
        XCTAssertTrue(thinking.isHittable)
        XCTAssertTrue(ok.isHittable)
        opus.tap()
        XCTAssertTrue(opus.isSelected)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        thinking.adjust(toNormalizedSliderPosition: 1)
        XCTAssertEqual(thinking.value as? String, "Max")
        ok.tap()
        XCTAssertTrue(ok.waitForNonExistence(timeout: 5))
        XCTAssertTrue(chip.label.contains("Opus 5.5, thinking Max"), chip.label)
    }

    func testComposerReservesSeparateTouchTargets() {
        let app = demoChat()
        let attach = app.buttons["Attach"]
        let send = app.buttons["Send"]
        let ring = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Context '")).firstMatch
        for button in [ring, attach, send] {
            XCTAssertGreaterThanOrEqual(button.frame.width, 43.5)
            XCTAssertGreaterThanOrEqual(button.frame.height, 43.5)
        }
        XCTAssertLessThanOrEqual(ring.frame.maxX, attach.frame.minX + 0.5)
        XCTAssertLessThanOrEqual(attach.frame.maxX, send.frame.minX + 0.5)
        attach.tap()
        XCTAssertTrue(app.buttons["Photo Library"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Files"].exists)
    }

    func testTappingTheComposerCollapsesTheQuestionAndExpandsTheComposer() throws {
        let app = demoApp()
        let newChat = app.buttons["New chat"].firstMatch
        XCTAssertTrue(newChat.waitForExistence(timeout: 10))
        try XCTSkipUnless(app.frame.width < 600, "Run on a phone or closed Duo")
        newChat.tap()
        let field = app.textViews.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("Question")
        app.buttons["Send"].firstMatch.tap()

        let card = app.buttons["Question card"]
        let attach = app.buttons["Attach"]
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 15))
        XCTAssertTrue(attach.waitForNonExistence(timeout: 5))
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        XCTAssertEqual(card.value as? String, "Expanded")
        shot("question open")

        let prompt = app.textViews["Message"]
        prompt.tap()
        XCTAssertTrue(attach.waitForExistence(timeout: 5))
        XCTAssertEqual(card.value as? String, "Collapsed")
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        app.typeText("First line\nSecond line")
        XCTAssertEqual(prompt.value as? String, "First line\nSecond line")
        shot("composer open")

        card.tap()
        XCTAssertTrue(attach.waitForNonExistence(timeout: 5))
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        XCTAssertEqual(card.value as? String, "Expanded")
        XCTAssertEqual(prompt.value as? String, "First line\nSecond line")
        shot("question reopened")

        card.tap()
        XCTAssertTrue(attach.waitForExistence(timeout: 5))
        XCTAssertEqual(card.value as? String, "Collapsed")
        shot("question collapsed by its header")
    }

    private func shot(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testBlurringTheFieldDismissesSuggestionsWithoutLosingText() throws {
        let app = demoChat()
        let field = app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch
        field.tap()
        field.typeText("/model")
        let suggestion = app.buttons["/compact"]
        XCTAssertTrue(suggestion.waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(app.buttons["/model"].frame.maxY, field.frame.minY)
        let transcript = app.collectionViews.allElementsBoundByIndex.last { $0.frame.contains(CGPoint(x: field.frame.midX, y: 100)) }
        try XCTUnwrap(transcript).coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.22)).tap()
        XCTAssertTrue(suggestion.waitForNonExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "/model")
    }
}
