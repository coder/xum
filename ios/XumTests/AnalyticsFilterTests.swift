import SwiftUI
import Testing
import UIKit
@testable import Xum

/// The web analytics dashboard's persisted filters are the server's `ui.analytics*` user
/// preferences (AnalyticsDashboard.tsx:88-93), shared between the phone and every web client.
struct AnalyticsPreferencesTests {
    private let config: JSONValue = [
        "userPreferences": [
            "ui": ["analyticsTimeRange": "90d", "analyticsTimeZoneMode": "utc", "analyticsTimingMetric": "tps"],
        ]
    ]

    @Test func readsTheSharedKeys() {
        #expect(AnalyticsPreferences.timeRange(config) == .days90)
        #expect(AnalyticsPreferences.utcTimeMode(config) == true)
        #expect(AnalyticsPreferences.timingMetric(config) == .tps)
        // Anything the server has not stored falls back to the web's defaults.
        #expect(AnalyticsPreferences.timeRange(nil) == .days30)
        #expect(AnalyticsPreferences.utcTimeMode(nil) == false)
        #expect(AnalyticsPreferences.timingMetric(nil) == .duration)
        #expect(AnalyticsPreferences.timeRange(["userPreferences": ["ui": ["analyticsTimeRange": "bogus"]]]) == .days30)
        #expect(AnalyticsPreferences.utcTimeMode(["userPreferences": ["ui": ["analyticsTimeZoneMode": "local"]]]) == false)
    }
}

/// A backend that saves preference patches into its config, records them, and refuses nothing.
nonisolated private final class AnalyticsConfigBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var patches: [JSONValue?] = []

    func answer(_ req: URLRequest) -> (Int, String) {
        if req.url?.path == "/api/config/updateUserPreferences" {
            let patch = req.httpBody.flatMap { JSONValue.parse($0) }?["patches"]?.array?.first
            lock.withLock { patches.append(patch) }
            return (200, "null")
        }
        return switch req.url?.path {
        case "/api/config/getConfig": (200, #"{"userPreferences":{"ui":{"analyticsTimeRange":"90d","analyticsTimeZoneMode":"utc"}}}"#)
        default: (404, "{}")
        }
    }

    func recorded() -> [JSONValue?] { lock.withLock { patches } }
}

/// The analytics sheet's writes reach the server's shared preferences even when Settings never
/// opened on it (AppModel.serverConfig ignores a snapshot whose loadedServerID does not match).
@MainActor
private func analyticsModel(_ answer: @escaping @Sendable (URLRequest) -> (Int, String)) -> AppModel {
    let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
    try? Data(#"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000}]"#.utf8).write(to: file)
    let secrets = MemorySecrets()
    secrets.items["a"] = "token"
    let net = HTTPTransport { req in
        let (code, body) = answer(req)
        return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
    }
    let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                            transport: net, routeClients: true)
    store.currentID = "a"
    return AppModel(servers: store)
}

@MainActor
struct AppModelAnalyticsPreferenceTests {
    @Test func aFilterWriteTakesEffectBeforeSettingsOpened() async {
        let backend = AnalyticsConfigBackend()
        let m = analyticsModel(backend.answer)
        #expect(m.serverSettings.loadedServerID != m.servers.currentID)

        await m.setAnalyticsPreference("analyticsTimeRange", .string("90d"))
        let patch = backend.recorded().compactMap { $0 }.last
        #expect(patch?["ui"]?["analyticsTimeRange"] == .string("90d"))
        #expect(AnalyticsPreferences.timeRange(m.serverConfig) == .days90,
                "the write lands in the config the sheet reads, with no Settings round-trip")
        #expect(m.serverSettings.loadedServerID == m.servers.currentID)
    }
}

/// A server that cannot save preferences: the sheet is not a Settings page, so a failed filter
/// write must not surface as one's error, and the optimistic value reverts to the server's.
nonisolated private final class RefusingAnalyticsBackend: @unchecked Sendable {
    func answer(_ req: URLRequest) -> (Int, String) {
        switch req.url?.path {
        case "/api/config/updateUserPreferences": (500, #"{"error":"simulated failure"}"#)
        case "/api/config/getConfig": (200, #"{"userPreferences":{}}"#)
        default: (404, "{}")
        }
    }
}

@MainActor
private func refusingAnalyticsModel() -> AppModel {
    let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
    try? Data(#"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000}]"#.utf8).write(to: file)
    let secrets = MemorySecrets()
    secrets.items["a"] = "token"
    let net = HTTPTransport { req in
        let (code, body) = RefusingAnalyticsBackend().answer(req)
        return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
    }
    let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                            transport: net, routeClients: true)
    store.currentID = "a"
    return AppModel(servers: store)
}

extension AppModelAnalyticsPreferenceTests {
    @Test func aFailedFilterWriteStaysOffTheSettingsPages() async {
        let m = analyticsModel(RefusingAnalyticsBackend().answer)

        await m.setAnalyticsPreference("analyticsTimeZoneMode", .string("utc"))
        #expect(m.serverSettings.saveError == nil)
        #expect(AnalyticsPreferences.utcTimeMode(m.serverConfig) == false, "the optimistic value reverted to the server's")
    }
}

/// The dashboard as mounted: every analytics route fires with the server's shared preferences,
/// and a fresh mount carries no project filter (the web's `useState(null)` per mount).
nonisolated private final class AnalyticsSheetBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [(String, JSONValue?)] = []

    func recorded() -> [(String, JSONValue?)] { lock.withLock { calls } }

    func answer(_ req: URLRequest) -> (Int, String) {
        let p = String(req.url!.path.dropFirst("/api/".count))
        lock.withLock { calls.append((p, req.httpBody.flatMap { JSONValue.parse($0) })) }
        return switch p {
        case "analytics/getSummary":
            (200, #"{"totalSpendUsd":12.5,"todaySpendUsd":1.25,"avgDailySpendUsd":0.4,"cacheHitRatio":0.87,"totalTokens":1234,"totalResponses":56}"#)
        case "analytics/getSpendOverTime": (200, #"{"bucket":"2026-02-23","costUsd":1.5,"model":"gpt"}"#)
        case "analytics/getSpendByProject": (200, #"[{"projectName":"Duo","projectPath":"/a/duo","costUsd":3.2,"tokenCount":900}]"#)
        case "analytics/getSpendByModel": (200, #"[{"model":"gpt","costUsd":3.2,"tokenCount":900,"responseCount":7}]"#)
        case "analytics/getTokensByModel":
            (200, #"[{"model":"gpt","inputTokens":10,"cachedTokens":20,"cacheCreateTokens":30,"outputTokens":40,"reasoningTokens":50,"totalTokens":150,"requestCount":3}]"#)
        case "analytics/getTimingDistribution": (200, #"{"p50":120,"p90":450,"p99":900,"histogram":[{"bucket":100,"count":4}]}"#)
        case "analytics/getAgentCostBreakdown": (200, #"[{"agentId":"main","costUsd":0.4,"tokenCount":120,"responseCount":2}]"#)
        case "analytics/getCacheHitRatioByProvider": (200, #"[{"provider":"anthropic","cacheHitRatio":0.5,"responseCount":9}]"#)
        case "analytics/getDelegationSummary": (200, #"{"totalChildren":3,"totalTokensConsumed":1000,"totalReportTokens":100,"compressionRatio":0.1,"totalCostDelegated":0.2,"byAgentType":[]}"#)
        case "projects/list": (200, #"[["/a/duo",{"projectKind":"user"}]]"#)
        case "config/getConfig":
            (200, #"{"userPreferences":{"ui":{"analyticsTimeRange":"90d","analyticsTimeZoneMode":"utc"}}}"#)
        default: (200, "{}")
        }
    }
}

@MainActor
struct AnalyticsViewMountTests {
    private func wait(_ until: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !until(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    /// Opening the dashboard reads the server's shared `ui.analytics*` preferences and starts
    /// with no project filter: one server's picked project cannot filter another server's data
    /// (the persisted filter Codex flagged on #8618), and a 90d range computes in UTC.
    @Test func aFreshMountReadsTheSharedPreferencesAndStartsUnfiltered() async throws {
        let backend = AnalyticsSheetBackend()
        let m = analyticsModel(backend.answer)
        await m.serverSettings.load(serverID: "a")

        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: AnalyticsView().environment(m))
        window.isHidden = false
        defer { window.isHidden = true }
        await wait { backend.recorded().contains { $0.0 == "analytics/getSummary" } }

        let byName = Dictionary(backend.recorded().compactMap { call in call.1.map { (call.0, $0) } },
                                uniquingKeysWith: { first, _ in first })
        #expect(byName["analytics/getSummary"]?["projectPath"] == .null, "a fresh mount starts at All projects")
        let spend = byName["analytics/getSpendOverTime"]
        #expect(spend?["granularity"] == .string("week"), "the server's stored 90d range drives the payloads")
        #expect(spend?["timeZone"] == .string("UTC"))
        #expect(spend?["filterTimeZone"] == .string("UTC"))
        #expect(byName["analytics/getTimingDistribution"]?["metric"] == .string("duration"))
    }
}