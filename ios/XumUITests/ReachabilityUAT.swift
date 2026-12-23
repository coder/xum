import Synchronization
import XCTest

/// Proves the phone reaches the mock server: once from the test runner process on the device and
/// once through the app's own client.
final class ReachabilityUAT: UATCase {
    func testMockServerReachableFromDevice() throws {
        let url = URL(string: UATEnv.serverURL!)!.appending(path: "version")
        let done = expectation(description: "version")
        let status = Mutex("no answer")
        let started = Date()
        URLSession.shared.dataTask(with: url) { data, response, error in
            if let r = response as? HTTPURLResponse { status.withLock { $0 = "HTTP \(r.statusCode), \(data?.count ?? 0) bytes" } }
            else if let error { status.withLock { $0 = "error: \(error.localizedDescription)" } }
            done.fulfill()
        }.resume()
        // On a device the first LAN request asks for Local Network access for the runner itself.
        let deadline0 = Date().addingTimeInterval(15)
        while XCTWaiter.wait(for: [done], timeout: 1) != .completed && Date() < deadline0 { dismissSystemAlerts() }
        report.notes["runner./version"] = status.withLock { $0 } + String(format: " in %.2fs", Date().timeIntervalSince(started))
        launch()
        let row = cell(named: "Filler")
        let error = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH \"Can't reach\"")).firstMatch
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline && !row.exists && !error.exists { usleep(250_000) }
        report.notes["app.firstRowAfter"] = row.exists ? String(format: "%.1fs", Date().timeIntervalSince(started)) : "never"
        if !row.exists {
            let why = app.staticTexts.allElementsBoundByIndex.map(\.label).filter { !$0.isEmpty }.prefix(6).joined(separator: " / ")
            XCTFail("the app did not load the mock server's workspaces: \(why)")
        }
    }
}
