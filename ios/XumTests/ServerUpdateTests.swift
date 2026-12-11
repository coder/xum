import Foundation
import Testing
@testable import Xum

/// The server's `update.*` payload hand-decodes into the same states the web About dialog shows
/// (src/browser/features/About/AboutDialog.tsx). An unknown case or malformed payload decodes to
/// nothing instead of crashing the page that shows it.
struct ServerUpdateStatusDecodeTests {
    private func j(_ s: String) -> JSONValue { JSONValue.parse(Data(s.utf8))! }

    @Test func everyServerStatusCaseDecodes() {
        #expect(UpdateStatus.decode(j(#"{"type":"idle"}"#)) == .idle)
        #expect(UpdateStatus.decode(j(#"{"type":"checking"}"#)) == .checking)
        #expect(UpdateStatus.decode(j(#"{"type":"up-to-date"}"#)) == .upToDate)
        #expect(UpdateStatus.decode(j(#"{"type":"available","info":{"version":"1.2.3"}}"#)) == .available(version: "1.2.3"))
        #expect(UpdateStatus.decode(j(#"{"type":"unsupported","reason":"No supervisor"}"#)) == .unsupported(reason: "No supervisor"))
        #expect(UpdateStatus.decode(j(#"{"type":"downloading","percent":null}"#)) == .downloading(percent: nil))
        #expect(UpdateStatus.decode(j(#"{"type":"downloading","percent":42}"#)) == .downloading(percent: 42))
        #expect(UpdateStatus.decode(j(#"{"type":"downloaded","info":{"version":"1.2.3"}}"#)) == .downloaded(version: "1.2.3"))
        #expect(UpdateStatus.decode(j(#"{"type":"restarting","info":{"version":"1.2.3"}}"#)) == .restarting(version: "1.2.3"))
        #expect(UpdateStatus.decode(j(#"{"type":"error","phase":"check","message":"registry down"}"#)) == .error(phase: .check, message: "registry down"))
        #expect(UpdateStatus.decode(j(#"{"type":"error","phase":"download","message":"disk full"}"#)) == .error(phase: .download, message: "disk full"))
        #expect(UpdateStatus.decode(j(#"{"type":"error","phase":"install","message":"swap failed"}"#)) == .error(phase: .install, message: "swap failed"))
    }

    @Test func installBlockedCarriesTheBlockers() {
        let s = UpdateStatus.decode(j(
            #"{"type":"install-blocked","info":{"version":"1.2.3"},"blockers":["# +
            #"{"kind":"active-streams","count":1,"workspaceNames":["Duo Bar UAT"]},"# +
            #"{"kind":"terminals","count":2}]}"#))
        #expect(s == .installBlocked(version: "1.2.3", blockers: [
            RestartBlocker(kind: "active-streams", count: 1, workspaceNames: ["Duo Bar UAT"]),
            RestartBlocker(kind: "terminals", count: 2, workspaceNames: []),
        ]))
    }

    @Test func anUnknownCaseOrMalformedPayloadDecodesToNothing() {
        #expect(UpdateStatus.decode(j(#"{"type":"quantum-sync"}"#)) == nil)
        #expect(UpdateStatus.decode(j(#"{}"#)) == nil)
        #expect(UpdateStatus.decode(j(#"42"#)) == nil)
        // available without its version is unusable on screen, so nothing.
        #expect(UpdateStatus.decode(j(#"{"type":"available"}"#)) == nil)
        #expect(UpdateStatus.decode(j(#"{"type":"available","info":{}}"#)) == nil)
        #expect(UpdateStatus.decode(j(#"{"type":"unsupported"}"#)) == nil)
        #expect(UpdateStatus.decode(j(#"{"type":"error","message":"no phase"}"#)) == nil)
        #expect(UpdateStatus.decode(j(#"{"type":"error","phase":"reboot","message":"x"}"#)) == nil)
    }

    @Test func aBrokenBlockerEntryIsDroppedNotFatal() {
        let s = UpdateStatus.decode(j(
            #"{"type":"install-blocked","info":{"version":"1.2.3"},"blockers":["# +
            #"{"kind":"workflows","count":1},"# +
            #"{"count":9},"# +
            #""mischief"]}"#))
        guard case .installBlocked(_, let blockers) = s else {
            Issue.record("expected install-blocked, got \(String(describing: s))")
            return
        }
        #expect(blockers == [RestartBlocker(kind: "workflows", count: 1, workspaceNames: [])])
    }
}

/// The labels and name list the blocked-install section shows, matching the web dialog
/// (AboutDialog.tsx blockerLabels + formatBlockerWorkspaceNames).
struct ServerUpdateBlockerTextTests {
    @Test func knownKindsUseTheWebLabels() {
        #expect(ServerUpdates.blockerLabel("active-streams") == "Active streams")
        #expect(ServerUpdates.blockerLabel("workspace-lifecycle") == "Workspaces being archived, removed, forked, or staged")
        #expect(ServerUpdates.blockerLabel("background-processes") == "Running background processes")
    }

    @Test func anUnknownKindFallsBackToItsRawName() {
        #expect(ServerUpdates.blockerLabel("zero-g-pool") == "zero-g-pool")
    }

    @Test func workspaceNamesKeepThreeThenCountTheRest() {
        #expect(ServerUpdates.formatBlockerWorkspaceNames(["A", "B"]) == "A, B")
        #expect(ServerUpdates.formatBlockerWorkspaceNames(["A", "B", "C", "D"]) == "A, B, C and 1 more")
        #expect(ServerUpdates.formatBlockerWorkspaceNames([]) == "")
    }
}

/// Server for the store tests: records the update calls and pushes statuses as SSE events.
@MainActor
private final class UpdatesBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [(String, JSONValue?)] = []
    private var streams: [AsyncThrowingStream<Data, Error>.Continuation] = []

    var transport: HTTPTransport {
        HTTPTransport(stream: { req in await self.open(req) }, send: { req in await self.answer(req) })
    }

    func recorded() -> [(String, JSONValue?)] { lock.withLock { calls } }

    /// The onStatus stream opens asynchronously inside the store's follow task; tests wait for
    /// this before pushing so an early push is not dropped.
    private var opened = false
    func awaitOpen() async {
        let end = Date().addingTimeInterval(5)
        while !lock.withLock({ opened }), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }
    func push(_ status: String) {
        lock.withLock { streams.last?.yield(Data("event: message\ndata: \(status)\n\n".utf8)) }
    }

    private func procedure(_ req: URLRequest) -> String { String(req.url!.path.dropFirst("/api/".count)) }

    private func answer(_ req: URLRequest) -> (Data, URLResponse) {
        let p = procedure(req)
        let body: String
        switch p {
        case "update/getChannel": body = #"{"channel":"stable","supportedChannels":["stable","nightly"]}"#
        default:
            lock.withLock { calls.append((p, req.httpBody.flatMap { JSONValue.parse($0) })) }
            body = "{}"
        }
        return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }

    private func open(_ req: URLRequest) -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        let (body, c) = AsyncThrowingStream<Data, Error>.makeStream()
        lock.withLock { streams.append(c); opened = true }
        return (body, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!)
    }
}

@MainActor
struct ServerUpdatesStoreTests {
    private func store(_ backend: UpdatesBackend) -> ServerUpdatesStore {
        ServerUpdatesStore(client: APIClient(baseURL: URL(string: "https://updates.test/")!, credential: .token("t"), transport: backend.transport))
    }

    private func wait(_ until: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !until(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    /// The page loads the channel up front and mirrors the onStatus stream; the stream's first
    /// event replaces the store's initial idle state.
    @Test func followsTheStatusStreamAndLoadsTheChannel() async throws {
        let backend = UpdatesBackend()
        let s = store(backend)
        let task = Task { await s.follow() }
        await backend.awaitOpen()
        await wait { s.channel == .stable }
        #expect(s.supportedChannels == [.stable, .nightly])
        backend.push(#"{"type":"available","info":{"version":"9.9.9"}}"#)
        await wait { s.status == .available(version: "9.9.9") }
        #expect(s.status == .available(version: "9.9.9"))
        task.cancel()
    }

    /// An unknown or malformed event leaves the previous state untouched (self-healing).
    @Test func anUnknownEventKeepsThePreviousStatus() async throws {
        let backend = UpdatesBackend()
        let s = store(backend)
        let task = Task { await s.follow() }
        await backend.awaitOpen()
        backend.push(#"{"type":"up-to-date"}"#)
        await wait { s.status == .upToDate }
        backend.push(#"{"type":"wednesday"}"#)
        backend.push(#"{ not json"#)
        try await Task.sleep(nanoseconds: 100_000_000)
        #expect(s.status == .upToDate)
        task.cancel()
    }

    @Test func checkSendsAManualSourceAndDownloadAndInstallSendTheirBodies() async throws {
        let backend = UpdatesBackend()
        let s = store(backend)
        let task = Task { await s.follow() }
        await backend.awaitOpen()
        await wait { s.channel == .stable }

        await s.checkForUpdates()
        await s.download()
        await s.install()
        await s.install(force: true)
        await s.setChannel(.nightly)
        await wait { backend.recorded().count == 5 }

        let names = backend.recorded().map(\.0)
        #expect(names == ["update/check", "update/download", "update/install", "update/install", "update/setChannel"])
        let bodies = backend.recorded().map(\.1)
        #expect(bodies[0] == ["source": .string("manual")])
        #expect(bodies[1] == nil)
        #expect(bodies[2] == nil)
        #expect(bodies[3] == ["force": true])
        #expect(bodies[4] == ["channel": .string("nightly")])
        #expect(s.channel == .nightly)
        task.cancel()
    }

    /// The pending flag clears after the call lands, whatever the server did (the backend no-ops
    /// a second check silently and emits no event).
    @Test func aNoOpAnswerClearsThePendingAction() async throws {
        let backend = UpdatesBackend()
        let s = store(backend)
        let task = Task { await s.follow() }
        await backend.awaitOpen()
        await wait { s.channel == .stable }
        await s.checkForUpdates()
        #expect(s.pendingAction == nil)
        task.cancel()
    }

    /// The web sets the channel only after the call answers, so a failed call leaves the picker on
    /// the channel the server still has, and clears the in-flight flag.
    @Test func aFailedSetChannelKeepsThePreviousChannel() async throws {
        var calls: [String] = []
        let s = ServerUpdatesStore(
            call: { p, _ in
                calls.append(p)
                if p == "update/setChannel" { throw URLError(.badServerResponse) }
                return JSONValue.parse(#"{"channel":"stable","supportedChannels":["stable"]}"#.data(using: .utf8)!)!
            },
            subscribe: { _, _ in AsyncThrowingStream { $0.finish() } })
        let task = Task { await s.follow() }
        await wait { s.channel == .stable }

        await s.setChannel(.nightly)
        #expect(s.channel == .stable)
        #expect(!s.channelLoading)
        #expect(calls.filter { $0 == "update/setChannel" }.count == 1)
        task.cancel()
    }

    /// A change in flight blocks another one (the picker is disabled; the store guard backs it).
    @Test func aChannelChangeInProgressBlocksAnotherOne() async throws {
        var calls: [String] = []
        let s = ServerUpdatesStore(
            call: { p, _ in
                calls.append(p)
                if p == "update/setChannel" {
                    // Keep the change in flight long enough for the blocked second call to land.
                    try? await Task.sleep(nanoseconds: 300_000_000)
                }
                return JSONValue.parse(#"{"channel":"stable","supportedChannels":["stable"]}"#.data(using: .utf8)!)!
            },
            subscribe: { _, _ in AsyncThrowingStream { $0.finish() } })
        let task = Task { await s.follow() }
        await wait { s.channel == .stable }

        let change = Task { await s.setChannel(.nightly) }
        await wait { s.channelLoading }

        await s.setChannel(.npm)
        #expect(calls.filter { $0 == "update/setChannel" }.count == 1)

        _ = await change.value
        #expect(!s.channelLoading)
        #expect(s.channel == .nightly)
        task.cancel()
    }
}

/// What each status offers on screen: the store exposes the offered actions so the section shows
/// exactly the buttons the web dialog shows per state.
@MainActor
struct ServerUpdateActionOffersTests {
    private func offers(_ status: UpdateStatus) -> ServerUpdatesStore.Offers {
        ServerUpdatesStore.offers(for: status)
    }

    @Test func idleAndUpToDateOfferOnlyACheck() {
        for s in [UpdateStatus.idle, .upToDate] {
            let o = offers(s)
            #expect(o.checks && !o.downloads && !o.installs && !o.forcesInstalls && !o.retriesDownload && !o.retriesInstall && !o.checksAgain)
        }
    }

    /// The web keeps the check button in every state but unsupported, so a stuck download or a
    /// refused channel can always be re-checked.
    @Test func everyStateButUnsupportedOffersACheck() {
        let states: [UpdateStatus] = [
            .idle, .checking, .available(version: "1.0.0"), .upToDate,
            .downloading(percent: nil), .downloading(percent: 42), .downloaded(version: "1.0.0"),
            .installBlocked(version: "1.0.0", blockers: []),
            .restarting(version: "1.0.0"),
            .error(phase: .check, message: "x"),
        ]
        for s in states {
            #expect(offers(s).checks, "\(s)")
        }
    }

    @Test func availableOffersDownload() {
        let o = offers(.available(version: "1.0.0"))
        #expect(o.downloads && !o.installs && !o.checksAgain)
    }

    @Test func downloadedOffersInstall() {
        let o = offers(.downloaded(version: "1.0.0"))
        #expect(o.installs && !o.downloads && !o.forcesInstalls)
    }

    @Test func installBlockedOffersInstallAndForceRestart() {
        let o = offers(.installBlocked(version: "1.0.0", blockers: [.init(kind: "workflows", count: 2, workspaceNames: [])]))
        #expect(o.installs && o.forcesInstalls && !o.downloads)
    }

    @Test func errorPhasesOfferTheirOwnRecovery() {
        // Every error phase keeps both the plain check button and its own retry button; only the
        // retry's label tracks the phase (Try again for a failed check, Check again otherwise).
        for phase in [UpdatePhase.check, .download, .install] {
            let o = offers(.error(phase: phase, message: "x"))
            #expect(o.checks && o.checksAgain)
        }
        #expect(offers(.error(phase: .download, message: "x")).retriesDownload)
        #expect(offers(.error(phase: .install, message: "x")).retriesInstall)
        #expect(!offers(.error(phase: .check, message: "x")).retriesDownload)
        #expect(!offers(.error(phase: .check, message: "x")).retriesInstall)
    }

    @Test func busyStatesOfferOnlyACheck() {
        for s in [UpdateStatus.checking, .restarting(version: "1.0.0")] {
            let o = offers(s)
            #expect(o.checks && !o.downloads && !o.installs && !o.retriesDownload && !o.retriesInstall && !o.checksAgain)
        }
    }

    @Test func unsupportedOffersNothing() {
        let o = offers(.unsupported(reason: "no supervisor"))
        #expect(!o.checks && !o.downloads && !o.installs)
    }
}
