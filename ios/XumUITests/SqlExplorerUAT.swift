import XCTest

/// Drives the #8615 analytics SQL explorer and saved-query panels against a seeded dev-server
/// sandbox (`TEST_RUNNER_XUM_UAT_SERVER_URL` + `TEST_RUNNER_XUM_UAT_TOKEN`, one workspace with a
/// couple of finished turns, `analytics/rebuildDatabase` already run). Screenshots land in the
/// xcresult as `shot-*` attachments.
final class SqlExplorerUAT: UATCase {
    override func setUpWithError() throws {
        try super.setUpWithError()
        launch(reset: false)
    }

    // MARK: Steps

    private func openAnalyticsSheet() {
        let pill = app.navigationBars["Workspaces"].buttons
            .matching(NSPredicate(format: "label CONTAINS %@", "UAT")).firstMatch
        XCTAssertTrue(pill.waitForExistence(timeout: 10), "server pill not found")
        pill.tap()
        let analytics = app.buttons["Analytics"]
        XCTAssertTrue(analytics.waitForExistence(timeout: 5), "Analytics row missing from the server menu")
        attachScreenshot("shot-01-server-menu")
        analytics.tap()
        XCTAssertTrue(app.buttons["SQL Explorer"].waitForExistence(timeout: 10), "analytics sheet did not open")
        attachScreenshot("shot-02-analytics-sheet")
    }

    private func openExplorer() {
        app.buttons["SQL Explorer"].tap()
        XCTAssertTrue(app.textViews["SQL editor"].waitForExistence(timeout: 10), "explorer did not open")
        attachScreenshot("shot-03-explorer")
    }

    @discardableResult
    private func runSample(_ label: String) -> XCUIElement {
        app.buttons["Sample Queries"].tap()
        let item = app.buttons[label]
        XCTAssertTrue(item.waitForExistence(timeout: 5), "sample \(label) missing")
        item.tap()
        let run = app.buttons["Run Query"]
        XCTAssertTrue(run.waitForExistence(timeout: 3))
        run.tap()
        let rowLine = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'rows' AND label CONTAINS 'ms'")).firstMatch
        XCTAssertTrue(rowLine.waitForExistence(timeout: 15), "query result line did not appear for \(label)")
        return rowLine
    }

    /// The panel title renders as Button(query.label), so the card is a button, not a staticText.
    private func panelCard(_ label: String) -> XCUIElement {
        app.buttons[label].firstMatch
    }

    /// The saved panels section sits below the charts; swipe up until the element is on screen.
    @discardableResult
    private func scrollIntoView(_ e: XCUIElement, maxSwipes: Int = 8) -> Bool {
        for _ in 0..<maxSwipes {
            if e.exists && e.isHittable { return true }
            app.swipeUp()
        }
        return e.exists
    }

    /// Pop the explorer back to the Analytics root, where the saved panels section lives.
    private func backToAnalytics() {
        let back = app.navigationBars.buttons.element(boundBy: 0)
        XCTAssertTrue(back.waitForExistence(timeout: 5), "explorer back button missing")
        back.tap()
        XCTAssertTrue(app.buttons["SQL Explorer"].waitForExistence(timeout: 5), "analytics root did not reappear")
    }

    // MARK: Tests

    func testSqlExplorerRunAndSavePanel() throws {
        openAnalyticsSheet()
        openExplorer()

        // The prefilled sample runs; 1 category + 1 numeric over 2 rows infers a pie chart.
        let rowLine = runSample("Top Models by Cost")
        report.notes["rowLine"] = rowLine.label
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ==[c] 'pie'")).firstMatch.waitForExistence(timeout: 5),
                      "inferred chart type PIE missing")
        let legendRow = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'anthropic:claud'")).firstMatch
        XCTAssertTrue(legendRow.waitForExistence(timeout: 5), "pie legend row missing")
        attachScreenshot("shot-04-run-result")

        // Chart-type override applies to the current result (inferred type for 1 cat + 1 num <=10 rows is Pie).
        app.buttons.matching(NSPredicate(format: "label IN {'Pie','Bar','Table','Line','Area','Stacked'}")).firstMatch.tap()
        let bar = app.buttons["Bar"]
        XCTAssertTrue(bar.waitForExistence(timeout: 5), "chart menu did not list Bar")
        bar.tap()
        XCTAssertTrue(app.buttons["Bar"].waitForExistence(timeout: 5), "chart override did not apply")
        attachScreenshot("shot-05-chart-bar")

        // Save as a panel; the explorer stores the RAW sql (placeholder kept).
        app.buttons["Save as Panel"].tap()
        let field = app.textFields["Panel title"]
        XCTAssertTrue(field.waitForExistence(timeout: 5), "panel title field missing")
        field.tap()
        field.typeText("Top Model Cost")
        attachScreenshot("shot-06-save-panel-field")
        let check = app.buttons.matching(NSPredicate(format: "identifier == 'checkmark' OR label == 'checkmark'")).firstMatch
        XCTAssertTrue(check.waitForExistence(timeout: 3), "save checkmark missing")
        check.tap()
        backToAnalytics()
        XCTAssertTrue(scrollIntoView(panelCard("Top Model Cost")), "panel card missing after save")
        attachScreenshot("shot-07-panel-saved")
    }

    func testSavedPanelFlows() throws {
        openAnalyticsSheet()
        openExplorer()

        // Seed a dedicated panel so this test does not depend on test order.
        let editor = app.textViews["SQL editor"]
        editor.tap()
        editor.press(forDuration: 1.1)
        let sel = app.menuItems["Select All"]
        if sel.waitForExistence(timeout: 2) { sel.tap() }
        editor.typeText("SELECT agent_id, count(*) AS turns FROM events GROUP BY agent_id ORDER BY turns DESC LIMIT 5;")
        app.buttons["Run Query"].tap()
        let rowLine = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'rows' AND label CONTAINS 'ms'")).firstMatch
        XCTAssertTrue(rowLine.waitForExistence(timeout: 15), "seeding query did not run")
        app.buttons["Save as Panel"].tap()
        let field = app.textFields["Panel title"]
        XCTAssertTrue(field.waitForExistence(timeout: 5), "panel title field missing")
        field.tap()
        field.typeText("Flow Probe")
        let save = app.buttons.matching(NSPredicate(format: "identifier == 'checkmark' OR label == 'checkmark'")).firstMatch
        XCTAssertTrue(save.waitForExistence(timeout: 3), "save checkmark missing")
        save.tap()
        backToAnalytics()

        let card = panelCard("Flow Probe")
        XCTAssertTrue(scrollIntoView(card, maxSwipes: 12), "saved panel not listed")
        attachScreenshot("shot-08-panels-list")

        // Rename.
        card.tap()
        let rename = app.textFields.firstMatch
        XCTAssertTrue(rename.waitForExistence(timeout: 5), "rename field missing")
        rename.tap()
        // Replace the whole value: select all then type over it.
        rename.press(forDuration: 1.1)
        let sel2 = app.menuItems["Select All"]
        if sel2.waitForExistence(timeout: 2) { sel2.tap() }
        rename.typeText("Flow Probe Renamed")
        let check = app.buttons.matching(NSPredicate(format: "identifier == 'checkmark' OR label == 'checkmark'")).firstMatch
        XCTAssertTrue(check.waitForExistence(timeout: 3), "rename checkmark missing")
        check.tap()
        XCTAssertTrue(panelCard("Flow Probe Renamed").waitForExistence(timeout: 10), "rename did not commit")
        attachScreenshot("shot-09-renamed")

        // Chart type persists onto the saved query.
        let chartMenu = app.buttons
            .matching(NSPredicate(format: "label BEGINSWITH 'Chart type' AND label CONTAINS 'Flow Probe Renamed'"))
            .firstMatch
        XCTAssertTrue(chartMenu.waitForExistence(timeout: 5), "panel chart menu missing")
        chartMenu.tap()
        let line = app.buttons["Line"]
        XCTAssertTrue(line.waitForExistence(timeout: 5), "panel chart menu did not list Line")
        line.firstMatch.tap()
        let menuAfter = app.buttons
            .matching(NSPredicate(format: "label BEGINSWITH 'Chart type' AND label CONTAINS 'Flow Probe Renamed'"))
            .firstMatch
        XCTAssertTrue(menuAfter.waitForExistence(timeout: 5) && menuAfter.label.contains("Line"),
                      "panel chart type did not apply")
        attachScreenshot("shot-10-panel-line")

        // Delete asks for confirmation and honors both answers.
        let trash = app.buttons["Delete panel Flow Probe Renamed"].firstMatch
        XCTAssertTrue(trash.waitForExistence(timeout: 5), "panel trash missing")
        trash.tap()
        let dialog = app.buttons["Delete saved query"]
        XCTAssertTrue(dialog.waitForExistence(timeout: 5), "delete confirmation missing")
        // This iOS dialog style renders no Cancel row; dismissing it (tap outside) cancels.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1)).tap()
        XCTAssertTrue(panelCard("Flow Probe Renamed").waitForExistence(timeout: 5), "panel vanished without delete")
        attachScreenshot("shot-11-delete-cancelled")
        trash.tap()
        XCTAssertTrue(app.buttons["Delete saved query"].waitForExistence(timeout: 5))
        app.buttons["Delete saved query"].firstMatch.tap()
        XCTAssertTrue(waitGone(panelCard("Flow Probe Renamed"), timeout: 10), "panel not deleted")
        attachScreenshot("shot-12-deleted")
    }

    func testTimeFilterPlaceholderRuns() throws {
        openAnalyticsSheet()
        openExplorer()

        // A {{time_filter}} query runs substituted against the current range and is stored raw.
        let editor = app.textViews["SQL editor"]
        editor.tap()
        // Select all and replace with the placeholder query.
        editor.press(forDuration: 1.1)
        let sel = app.menuItems["Select All"]
        if sel.waitForExistence(timeout: 2) { sel.tap() }
        editor.typeText("SELECT model, sum(total_cost_usd) AS cost FROM events WHERE {{time_filter}} GROUP BY model ORDER BY cost DESC;")
        let run = app.buttons["Run Query"]
        XCTAssertTrue(run.isEnabled, "run disabled for a non-empty query")
        run.tap()
        let rowLine = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'rows' AND label CONTAINS 'ms'")).firstMatch
        XCTAssertTrue(rowLine.waitForExistence(timeout: 15), "placeholder query did not run")
        report.notes["placeholderRowLine"] = rowLine.label

        // The saved panel keeps the placeholder so it tracks the dashboard range.
        app.buttons["Save as Panel"].tap()
        let field = app.textFields["Panel title"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("Spend by model (range)")
        let check = app.buttons.matching(NSPredicate(format: "identifier == 'checkmark' OR label == 'checkmark'")).firstMatch
        XCTAssertTrue(check.waitForExistence(timeout: 3))
        check.tap()
        backToAnalytics()
        XCTAssertTrue(scrollIntoView(panelCard("Spend by model (range)")), "placeholder panel not saved")
        attachScreenshot("shot-13-placeholder-panel")

        // Edit SQL screen: opening the panel's edit screen prefills the raw (placeholder) SQL.
        let edit = app.buttons["Edit SQL"].firstMatch
        XCTAssertTrue(scrollIntoView(edit), "edit SQL link missing")
        edit.tap()
        XCTAssertTrue(app.buttons["Save"].waitForExistence(timeout: 8), "edit screen did not open")
        attachScreenshot("shot-14-edit-screen")
        app.buttons["Cancel"].tap()
    }
}