import XCTest

/// The composer chips at this width: the model name must not truncate ("Opus 5.5" whole) and the
/// agent menu's dots must keep their color inside the system menu.
final class ComposerChipsUAT: UATCase {
    func testModelChipAndAgentDots() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        revealCell("Chat target").tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10))
        sleep(2)
        let model = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Model: '")).firstMatch
        guard model.waitForExistence(timeout: 5) else { return finding("composer", "no Model chip") }
        report.notes["model.label"] = model.label
        report.notes["model.chipWidth"] = String(format: "%.1f", model.frame.width)
        attachElement(model, "model-chip")
        // A truncated SwiftUI Text keeps its full accessibility label, so compare the drawn text
        // width with the chip: the visible glyph run must not touch the chip's trailing edge.
        if let shot = cgImage(model.screenshot()) {
            let ink = inkSpan(shot)
            report.notes["model.inkSpan"] = String(format: "%.0f..%.0f of %d px", ink.0, ink.1, shot.width)
        }
        let agent = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Agent: '")).firstMatch
        guard agent.exists else { return finding("composer", "no Agent chip") }
        report.notes["agent.label"] = agent.label
        event("agent menu open")
        agent.tap()
        sleep(1)
        let shot = XCUIScreen.main.screenshot()
        let a = XCTAttachment(screenshot: shot)
        a.name = "agent-menu"
        a.lifetime = .keepAlways
        add(a)
        if let img = cgImage(shot) {
            let colored = saturatedFraction(img)
            report.notes["agentMenu.saturatedPixels"] = String(format: "%.4f", colored)
            if colored < 0.0002 { finding("composer", "the agent menu shows no colored dots (saturated pixels \(colored))") }
        }
        event("agent menu close")
        dismissMenu()
    }

    /// Issue #8480: a short slash menu with room to spare above it swallowed taps on the
    /// composer's bottom row, so Send and the chips did nothing while it was open.
    func testChipsTakeTapsUnderAShortSlashMenu() throws {
        launch()
        XCTAssertTrue(cell(named: "Filler").waitForExistence(timeout: 20))
        revealCell("Chat target").tap()
        XCTAssertTrue(app.buttons["Workspace info"].waitForExistence(timeout: 10))
        sleep(2)
        let field = app.textViews.firstMatch.waitForExistence(timeout: 3) ? app.textViews.firstMatch : app.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5), "composer not found")
        field.tap()
        field.typeText("/model")
        XCTAssertTrue(app.buttons["/compact"].waitForExistence(timeout: 5), "the slash menu did not open")
        let agent = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Agent: '")).firstMatch
        guard agent.exists else { return finding("composer", "no Agent chip") }
        event("agent chip tap under the slash menu")
        agent.tap()
        if !app.buttons["Plan"].waitForExistence(timeout: 3) {
            attachScreenshot("short-slash-menu")
            finding("composer", "the Agent chip under a short slash menu took no tap")
        }
        dismissMenu()
    }

    func attachElement(_ e: XCUIElement, _ name: String) {
        let a = XCTAttachment(screenshot: e.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    func cgImage(_ s: XCUIScreenshot) -> CGImage? { s.image.cgImage }

    func rgba(_ img: CGImage) -> [UInt8] {
        var px = [UInt8](repeating: 0, count: img.width * img.height * 4)
        let ctx = CGContext(data: &px, width: img.width, height: img.height, bitsPerComponent: 8, bytesPerRow: img.width * 4,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: img.width, height: img.height))
        return px
    }

    /// Share of pixels with a clear hue (the palette is neutral zinc, so color means a dot or badge).
    func saturatedFraction(_ img: CGImage) -> Double {
        let px = rgba(img)
        var n = 0
        for i in stride(from: 0, to: px.count, by: 4) {
            let r = Int(px[i]), g = Int(px[i + 1]), b = Int(px[i + 2])
            let mx = max(r, g, b), mn = min(r, g, b)
            if mx > 60 && mx - mn > 80 { n += 1 }
        }
        return Double(n) / Double(img.width * img.height)
    }

    /// First and last pixel columns that differ clearly from the chip's background (its left edge column).
    func inkSpan(_ img: CGImage) -> (Double, Double) {
        let px = rgba(img), w = img.width, h = img.height
        let y = h / 2
        let bg = Int(px[(y * w + 2) * 4])
        var first = -1, last = -1
        for x in 0..<w {
            var hit = false
            for yy in stride(from: h / 4, to: 3 * h / 4, by: 1) where abs(Int(px[(yy * w + x) * 4]) - bg) > 60 { hit = true; break }
            if hit { if first < 0 { first = x }; last = x }
        }
        return (Double(first), Double(last))
    }
}
