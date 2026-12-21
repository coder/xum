import XCTest

/// The XumUAT scenarios read the mock server from the runner environment
/// (`TEST_RUNNER_XUM_UAT_SERVER_URL` and `TEST_RUNNER_XUM_UAT_TOKEN` on the xcodebuild command line)
/// and hand it to the app's DEBUG launch hook (`ios/Xum/App/UATLaunch.swift`).
enum UATEnv {
    static let env = ProcessInfo.processInfo.environment
    static var serverURL: String? { env["XUM_UAT_SERVER_URL"].flatMap { $0.isEmpty ? nil : $0 } }
    static var token: String { env["XUM_UAT_TOKEN"] ?? "devtoken" }
    static let serverName = "UAT mock"
}

struct UATFrame: Codable, Equatable {
    var x, y, w, h: Double
    init(_ r: CGRect) { x = r.minX; y = r.minY; w = r.width; h = r.height }
    var rect: CGRect { CGRect(x: x, y: y, width: w, height: h) }
    /// Layout reports sub-point float noise (63.0 vs 63.00000000000004) after a sheet closes.
    func moved(from o: UATFrame) -> Bool {
        [x - o.x, y - o.y, w - o.w, h - o.h].contains { abs($0) >= 0.5 }
    }
}

/// One scenario's evidence, attached as `uat-<test>.json` and merged by `ios/scripts/uat-device.sh`.
struct UATReport: Codable {
    struct Event: Codable { var t: Double; var name: String }
    struct Sample: Codable { var t: Double; var step: String; var frames: [String: UATFrame]; var labels: [String]? }
    struct Finding: Codable { var kind: String; var detail: String }
    var test: String
    var device: String
    var screen: UATFrame
    var scale: Double
    var events: [Event] = []
    var samples: [Sample] = []
    var findings: [Finding] = []
    var notes: [String: String] = [:]
    /// Screen regions (points) the video analysis checks for stability, per scroll window.
    var stableRegions: [String: UATFrame] = [:]
}

@MainActor
class UATCase: XCTestCase {
    var app: XCUIApplication!
    var report: UATReport!

    override func setUp() async throws {
        continueAfterFailure = true
        guard UATEnv.serverURL != nil else { throw XCTSkip("TEST_RUNNER_XUM_UAT_SERVER_URL is not set") }
        report = UATReport(test: name, device: UIDevice.current.name + " " + UIDevice.current.model,
                           screen: UATFrame(CGRect(origin: .zero, size: screenSize)), scale: Double(XCUIScreen.main.screenshot().image.scale))
        XCUIDevice.shared.orientation = .portrait
        addUIInterruptionMonitor(withDescription: "system alerts") { alert in
            for label in ["Allow", "OK", "Allow While Using App"] where alert.buttons[label].exists {
                alert.buttons[label].tap()
                return true
            }
            return false
        }
    }

    override func tearDown() async throws {
        guard let report else { return }
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        let a = XCTAttachment(data: try enc.encode(report), uniformTypeIdentifier: "public.json")
        a.name = "uat-" + Self.slug(name) + ".json"
        a.lifetime = .keepAlways
        add(a)
        if let app, app.state == .runningForeground {
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.name = "end-" + Self.slug(name)
            shot.lifetime = .keepAlways
            add(shot)
        }
        XCUIDevice.shared.orientation = .portrait
    }

    static func slug(_ s: String) -> String {
        s.replacingOccurrences(of: "-[", with: "").replacingOccurrences(of: "]", with: "")
            .replacingOccurrences(of: " ", with: ".")
    }

    var screenSize: CGSize {
        XCUIApplication(bundleIdentifier: "com.apple.springboard").windows.firstMatch.frame.size
    }

    // MARK: Launch

    func launch(reset: Bool = true) {
        app = XCUIApplication()
        app.launchEnvironment["XUM_UAT_SERVER_URL"] = UATEnv.serverURL
        app.launchEnvironment["XUM_UAT_TOKEN"] = UATEnv.token
        app.launchEnvironment["XUM_UAT_SERVER_NAME"] = UATEnv.serverName
        app.launchEnvironment["XUM_UAT_RESET"] = reset ? "1" : "0"
        event("launch")
        app.launch()
        dismissSystemAlerts()
        XCTAssertTrue(app.tabBars.firstMatch.waitForExistence(timeout: 20) || app.navigationBars.firstMatch.waitForExistence(timeout: 5),
                      "the app did not reach its main screen")
        report.screen = UATFrame(app.windows.firstMatch.frame)
    }

    /// Local network and notification prompts belong to SpringBoard; accept them so a fresh
    /// install does not stall the run.
    func dismissSystemAlerts() {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for _ in 0..<3 {
            let alert = springboard.alerts.firstMatch
            guard alert.waitForExistence(timeout: 1.5) else { return }
            for label in ["Allow", "OK", "Allow While Using App"] where alert.buttons[label].exists {
                alert.buttons[label].tap()
                break
            }
        }
    }

    // MARK: Evidence

    func event(_ name: String) {
        report?.events.append(.init(t: Date().timeIntervalSince1970, name: name))
        XCTContext.runActivity(named: "uat: \(name)") { _ in }
    }

    /// FINDING failures are app problems; any other failure is the harness.
    func finding(_ kind: String, _ detail: String, file: StaticString = #filePath, line: UInt = #line) {
        report.findings.append(.init(kind: kind, detail: detail))
        XCTFail("FINDING[\(kind)]: \(detail)", file: file, line: line)
    }

    func snap() -> XCUIElementSnapshot? { try? app.snapshot() }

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

    @discardableResult
    func sample(_ step: String, _ pick: [String: (XCUIElementSnapshot) -> Bool], labelsIn band: CGRect? = nil) -> UATReport.Sample {
        let t = Date().timeIntervalSince1970
        var frames: [String: UATFrame] = [:]
        var labels: [String]?
        if let root = snap() {
            // Toolbar controls are looked up inside the navigation bar so a content row with the
            // same label (the Settings server card) cannot stand in for them.
            let nav = root.first(where: Chrome.anyNavBar)
            for (key, match) in pick {
                let scope = Chrome.navScoped.contains(key) ? nav : root
                if let s = scope?.first(where: match) { frames[key] = UATFrame(s.frame) }
            }
            if let band {
                labels = root.all { $0.elementType == .staticText && band.intersects($0.frame) && !$0.label.isEmpty }.map(\.label)
            }
        }
        let s = UATReport.Sample(t: t, step: step, frames: frames, labels: labels)
        report.samples.append(s)
        return s
    }

    func attachScreenshot(_ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    func attachTree(_ name: String) {
        let a = XCTAttachment(string: app.debugDescription)
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    // MARK: Gestures

    /// A drag of `points` with the finger held at the end, so the list stops exactly there.
    func drag(points: Double, from start: CGVector = CGVector(dx: 0.5, dy: 0.75), velocity: XCUIGestureVelocity = 600, hold: TimeInterval = 0.2) {
        let a = app.coordinate(withNormalizedOffset: start)
        let b = a.withOffset(CGVector(dx: 0, dy: -points))
        a.press(forDuration: 0.05, thenDragTo: b, withVelocity: velocity, thenHoldForDuration: hold)
    }

    func pullToRefresh() {
        let a = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        a.press(forDuration: 0.05, thenDragTo: a.withOffset(CGVector(dx: 0, dy: 320)), withVelocity: 500, thenHoldForDuration: 0.4)
    }

    func waitGone(_ e: XCUIElement, timeout: TimeInterval) -> Bool {
        let exp = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: e)
        return XCTWaiter.wait(for: [exp], timeout: timeout) == .completed
    }

    // MARK: Navigation

    enum ToolbarReach { case bar, overflow, missing }

    /// A toolbar button, also when the bar moved it into its overflow ("More") menu.
    @discardableResult
    func tapToolbar(_ label: String) -> ToolbarReach {
        let direct = app.navigationBars.buttons[label]
        if direct.exists && direct.isHittable { direct.tap(); return .bar }
        let overflow = app.navigationBars.buttons["TopOverflowBarButtonItem"]
        guard overflow.waitForExistence(timeout: 2) else { attachTree("missing-\(label)"); return .missing }
        let before = buttonLabels()
        overflow.tap()
        usleep(600_000)
        let shown = visibleMenuLabels(excluding: before)
        attachTree("overflow-\(label)")
        attachScreenshot("overflow-\(label)")
        report.notes["overflow.\(label)"] = "only in the toolbar overflow menu, which lists: " + shown.joined(separator: " | ")
        // The overflow names an item after its SF Symbol when it has no title ("filter").
        let firstWord = label.split(separator: " ").first.map(String.init)?.lowercased() ?? label
        let item = app.buttons.matching(NSPredicate(format: "label == %@ OR label ==[c] %@", label, firstWord)).firstMatch
        if item.exists { item.tap(); return .overflow }
        dismissMenu()
        return .missing
    }

    /// A tap on the empty end of the large title closes a menu without choosing anything (a tap
    /// lower down can land on the tab bar or a row).
    /// Closes a workspace actions menu (row context menu or the chat's More menu) and checks it
    /// closed. Fixed taps inside the menu picked items: a status bar tap never reached the menu, so
    /// the next row tap hit "Archive workspace", and a centre tap on the Duo picked "Delete workspace".
    /// Both menus keep the left edge free.
    func closeMenu() {
        let item = app.buttons["Archive workspace"]
        for dx in [0.03, 0.97] where item.exists {
            app.coordinate(withNormalizedOffset: CGVector(dx: dx, dy: 0.5)).tap()
            _ = waitGone(item, timeout: 1.5)
        }
        XCTAssertFalse(item.exists, "the actions menu did not close")
    }

    func dismissMenu() {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.19)).tap()
        usleep(500_000)
    }

    /// The chat's own More menu (not the system toolbar overflow, which has the same label).
    var chatMore: XCUIElement {
        app.navigationBars.buttons.matching(NSPredicate(format: "label == 'More' AND identifier != 'TopOverflowBarButtonItem'")).firstMatch
    }

    func openTab(_ label: String) {
        let b = app.tabBars.buttons[label]
        // .tabBarMinimizeBehavior(.onScrollDown) collapses the bar to the selected tab after a
        // scroll; tapping that tab expands it again.
        if !b.waitForExistence(timeout: 2) {
            let collapsed = app.tabBars.buttons.matching(NSPredicate(format: "value == 'Collapsed'")).firstMatch
            if collapsed.exists { collapsed.tap(); usleep(600_000) }
        }
        if b.waitForExistence(timeout: 5) { b.tap() } else { app.buttons[label].firstMatch.tap() }
        event("tab \(label)")
    }

    func cell(named title: String) -> XCUIElement {
        app.cells.containing(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
    }

    /// The Workspaces list. In a split view the screen centre is the chat pane, so swipes must
    /// go to the list itself: the leftmost collection view (the only one on a compact screen).
    var workspaceList: XCUIElement {
        let lists = app.collectionViews.allElementsBoundByIndex.filter { $0.exists && !$0.frame.isEmpty }
        return lists.min { $0.frame.minX < $1.frame.minX } ?? app
    }

    /// Scrolls the list until the row is on screen and hittable.
    func revealCell(_ title: String, maxSwipes: Int = 12) -> XCUIElement {
        let c = cell(named: title)
        var n = 0
        while !(c.exists && c.isHittable) && n < maxSwipes {
            listDrag(dy: -0.4)
            n += 1
        }
        // A row scrolled under the floating filter bar still counts as hittable, but a tap at its
        // center lands on the bar: drag it down below the chrome first.
        let filter = app.buttons["All"].firstMatch
        let chromeBottom = max(app.navigationBars.firstMatch.frame.maxY, filter.exists ? filter.frame.maxY : 0)
        if c.exists, c.frame.minY < chromeBottom + 4 {
            let start = listPoint(0.5)
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: chromeBottom - c.frame.minY + 60)))
            usleep(600_000)
        }
        return c
    }

    /// A point in the workspace list's column at a fraction of the window height. On a split view
    /// (unfolded Duo, iPad) the list is the left column, so a drag at the window center would scroll
    /// the detail pane instead.
    func listPoint(_ y: CGFloat) -> XCUICoordinate {
        let win = app.windows.firstMatch.frame
        let anyCell = app.cells.firstMatch
        let x = anyCell.exists && anyCell.frame.width > 0 ? anyCell.frame.midX : win.midX
        return app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: win.minY + win.height * y))
    }

    func listDrag(dy: CGFloat) {
        let start = listPoint(dy < 0 ? 0.7 : 0.3)
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: app.windows.firstMatch.frame.height * dy)),
                    withVelocity: .slow, thenHoldForDuration: 0.1)
    }

    /// Labels of the menu, context menu or swipe actions on screen now.
    func visibleMenuLabels(excluding before: Set<String>) -> [String] {
        guard let root = snap() else { return [] }
        return root.all { ($0.elementType == .button || $0.elementType == .menuItem) && !$0.label.isEmpty && !before.contains($0.label) }
            .map(\.label)
    }

    func buttonLabels() -> Set<String> {
        guard let root = snap() else { return [] }
        return Set(root.all { ($0.elementType == .button || $0.elementType == .menuItem) && !$0.label.isEmpty }.map(\.label))
    }
}

extension XCUIElementSnapshot {
    func first(where match: (XCUIElementSnapshot) -> Bool) -> XCUIElementSnapshot? {
        if match(self) { return self }
        for c in children { if let f = c.first(where: match) { return f } }
        return nil
    }

    func all(_ match: (XCUIElementSnapshot) -> Bool) -> [XCUIElementSnapshot] {
        var out: [XCUIElementSnapshot] = []
        func walk(_ s: XCUIElementSnapshot) {
            if match(s) { out.append(s) }
            s.children.forEach(walk)
        }
        walk(self)
        return out
    }
}

/// Matchers for the top chrome the redesign must keep pinned.
@MainActor
enum Chrome {
    static func navBar(_ title: String? = nil) -> (XCUIElementSnapshot) -> Bool {
        { $0.elementType == .navigationBar && (title == nil || $0.identifier == title) }
    }
    static let anyNavBar: (XCUIElementSnapshot) -> Bool = { $0.elementType == .navigationBar }
    static let navScoped: Set<String> = ["serverPill", "newChat", "overflow", "title", "info", "more"]
    /// The Workspaces filter (W1): a segmented control in a bar under the navigation bar.
    static let filter: (XCUIElementSnapshot) -> Bool = { $0.elementType == .segmentedControl }
    static let stopLabel = "Stop the agent"
    static let tabBar: (XCUIElementSnapshot) -> Bool = { $0.elementType == .tabBar }
    static func button(_ label: String) -> (XCUIElementSnapshot) -> Bool {
        { $0.elementType == .button && $0.label == label }
    }
    static func buttonContaining(_ text: String) -> (XCUIElementSnapshot) -> Bool {
        { $0.elementType == .button && $0.label.contains(text) }
    }
    static func text(_ label: String) -> (XCUIElementSnapshot) -> Bool {
        { $0.elementType == .staticText && $0.label == label }
    }
    static let serverPill = buttonContaining(UATEnv.serverName)
    static let overflow: (XCUIElementSnapshot) -> Bool = { $0.elementType == .button && $0.identifier == "TopOverflowBarButtonItem" }
}

/// Frame analysis over a run of samples: a pinned element must keep its frame.
enum ChromeCheck {
    struct Drift { var key: String; var maxDy: Double; var maxDh: Double; var missingSteps: [String] }

    static func drift(_ samples: [UATReport.Sample], key: String) -> Drift {
        let present = samples.compactMap { $0.frames[key] }
        let missing = samples.filter { $0.frames[key] == nil }.map(\.step)
        guard let first = present.first else { return Drift(key: key, maxDy: 0, maxDh: 0, missingSteps: missing) }
        let dy = present.map { abs($0.y - first.y) }.max() ?? 0
        let dh = present.map { abs($0.h - first.h) }.max() ?? 0
        return Drift(key: key, maxDy: dy, maxDh: dh, missingSteps: missing)
    }
}

/// Mirrors `WorkspaceInfoView.sectionPickerID`; the UI test target cannot import the app.
enum InfoSectionIDs {
    static let picker = "info-section-picker"
}

extension XCUIApplication {
    /// Opens Workspace Info's section menu in the header and picks `name`.
    @discardableResult
    func pickInfoSection(_ name: String, timeout: TimeInterval = 8) -> Bool {
        let picker = buttons[InfoSectionIDs.picker]
        guard picker.waitForExistence(timeout: timeout) else { return false }
        if picker.value as? String == name { return true }
        picker.tap()
        let item = buttons[name].firstMatch
        guard item.waitForExistence(timeout: 5) else { return false }
        item.tap()
        return true
    }
}
