import Foundation
import SwiftUI
import Testing
import UIKit
@testable import Xum

private func ws(_ id: String, parent: String?, _ extra: [String: JSONValue] = [:]) -> Workspace {
    var o: [String: JSONValue] = ["id": .string(id), "name": .string(id)]
    if let parent { o["parentWorkspaceId"] = .string(parent) }
    for (k, v) in extra { o[k] = v }
    return Workspace(json: .object(o))!
}

private func activity(_ fields: [String: JSONValue]) -> WorkspaceActivity { WorkspaceActivity(json: .object(fields)) }

private func proc(_ id: String, status: String = "running", script: String = "npm test", _ extra: [String: JSONValue] = [:]) -> BackgroundProcess {
    var o: [String: JSONValue] = ["id": .string(id), "pid": 42, "script": .string(script), "startTime": 0, "status": .string(status)]
    for (k, v) in extra { o[k] = v }
    return BackgroundProcess(json: .object(o))!
}

struct TodoLineTests {
    let done = [TodoItem(content: "a", status: "completed")]
    let open = [TodoItem(content: "a", status: "completed"), TodoItem(content: "b", status: "pending")]

    @Test func aFinishedListLeavesOnceTheUserSpeaksAgain() {
        #expect(TodoLine.shown(done, userSpokeSince: false) == done)
        #expect(TodoLine.shown(done, userSpokeSince: true).isEmpty)
        #expect(TodoLine.shown(open, userSpokeSince: true) == open)
    }

    @Test func theCurrentStepIsTheRunningOneElseTheFirstPending() {
        let list = [TodoItem(content: "p", status: "pending"), TodoItem(content: "r", status: "in_progress")]
        #expect(TodoLine.current(list)?.content == "r")
        #expect(TodoLine.current(open)?.content == "b")
        #expect(TodoLine.current(done) == nil)
    }
}

struct SubAgentTrayTests {
    @Test func aCreatedWorkspaceAndItsSubAgentsJoinTheCreatorsTray() {
        let all = [
            ws("C", parent: nil, ["creatorWorkspaceId": "P"]),
            ws("CS", parent: "C", ["creatorWorkspaceId": "C", "taskStatus": "running"]),
            ws("U", parent: nil),
        ]
        let tray = SubAgentTray(workspaces: all, parentId: "P", activity: ["C": activity(["streaming": true])])
        #expect(tray.subAgents.map(\.workspace.id) == ["C", "CS"])
        // It has no task status: its live turn reads as running, an idle one as inactive.
        #expect(tray.status(all[0]) == .running)
        let idle = SubAgentTray(workspaces: all, parentId: "P", activity: [:])
        #expect(idle.status(all[0]) == .inactive)
    }

    @Test func descendantsSplitIntoSubAgentsAndWorkflowRuns() {
        let all = [
            ws("A", parent: "P", ["taskStatus": "running"]),
            ws("B", parent: "P", ["workflowTask": ["runId": "r1", "workflowName": "ci"]]),
            ws("C", parent: "A"),
            ws("D", parent: "B"),
            ws("E", parent: "P", ["archivedAt": "2026-01-01T00:00:00.000Z"]),
            ws("S", parent: nil, ["sideChatParentWorkspaceId": "P"]),
            ws("X", parent: "other"),
        ]
        let tray = SubAgentTray(workspaces: all, parentId: "P", activity: ["P": activity(["activeWorkflowRunIds": ["r2"]])])
        #expect(tray.subAgents.map(\.id) == ["A", "C"])
        #expect(tray.subAgents.map(\.depth) == [1, 2])
        // A task a worker spawns stays in its run; a live run with no worker yet keeps a header.
        #expect(tray.workflowGroups.map(\.runId) == ["r1", "r2"])
        #expect(tray.workflowGroups[0].workers.map(\.id) == ["B", "D"])
        #expect(tray.workflowGroups[0].workflowName == "ci")
        #expect(tray.workflowGroups[1].workers.isEmpty)
        #expect(tray.count == 2)
        #expect(tray.activeCount == 1)
        #expect(!tray.namesWorkflows)
    }

    @Test func aRunBetweenStepsIsLiveAndCountsAsTheChip() {
        let tray = SubAgentTray(workspaces: [], parentId: "P", activity: ["P": activity(["activeWorkflowRunIds": ["r9"]])])
        #expect(tray.namesWorkflows)
        #expect(tray.count == 1)
        #expect(tray.isLive)
        #expect(tray.workflowSummary?.hasSuffix("running") == true)
    }

    @Test func settledWorkersOfALingeringRunAreNotLive() {
        let tray = SubAgentTray(workspaces: [ws("B", parent: "P", ["workflowTask": ["runId": "r1"], "taskStatus": "interrupted"])],
                                parentId: "P", activity: [:])
        #expect(!tray.isLive)
        #expect(tray.workflowSummary?.hasSuffix("1 agent") == true)
    }

    @Test func queuedWorkCountsAsActive() {
        let tray = SubAgentTray(workspaces: [ws("A", parent: "P", ["taskStatus": "queued"])], parentId: "P", activity: [:])
        #expect(tray.activeCount == 1)
    }

    @Test func aReportedAgentWithAnArmedMonitorStaysActiveAndShowsMonitoring() {
        let a = ws("A", parent: "P", ["taskStatus": "reported"])
        let monitored = SubAgentTray(workspaces: [a], parentId: "P", activity: ["A": activity(["activeBashMonitorCount": 1])])
        #expect(monitored.activeCount == 1)
        #expect(monitored.status(a) == .monitoring)
        let settled = SubAgentTray(workspaces: [a], parentId: "P", activity: [:])
        #expect(settled.activeCount == 0)
        #expect(settled.status(a) == .completed)
    }

    @Test func executionStatusWinsAndOnlySettledRowsBecomeMonitoring() {
        #expect(SubAgentStatus(ws("A", parent: "P", ["taskExecutionStatus": "error", "taskStatus": "running"]), monitoring: true) == .failed)
        #expect(SubAgentStatus(ws("A", parent: "P", ["taskExecutionStatus": "running"]), monitoring: true) == .running)
        #expect(SubAgentStatus(ws("A", parent: "P", ["taskStatus": "awaiting_report"]), monitoring: false) == .finishing)
        #expect(SubAgentStatus(ws("A", parent: "P"), monitoring: true) == .monitoring)
        #expect(SubAgentStatus(ws("A", parent: "P"), monitoring: false) == .inactive)
    }
}

struct BackgroundBashTests {
    @Test func exitedRowsStayOnlyWhileTheirWakeIsPending() {
        let rows = [proc("run"), proc("gone", status: "exited"),
                    proc("waking", status: "exited", ["monitor": ["filter": "OK", "totalMatches": 1, "stopped": false, "pendingWakeKind": "match"]])]
        let visible = BackgroundBashes.visible(rows)
        #expect(visible.map(\.id) == ["run", "waking"])
        #expect(BackgroundBashes.panelMeta(visible) == "1 running · 1 waking the agent")
        #expect(BackgroundBashes.panelMeta([proc("a"), proc("b")]) == "2 running")
    }

    @Test func aRowLeadsWithItsCommandAndNamesItOnlyWhenDifferent() {
        let p = proc("p1", script: "\n  \n  make ci \nsleep 1", ["displayName": "CI", "pid": 0])
        #expect(p.title == "make ci")
        #expect(p.detail == "CI")
        let blank = proc("p2", script: " \n", ["displayName": "watcher"])
        #expect(blank.title == "watcher")
        #expect(!blank.detail.contains("watcher"))
        #expect(blank.detail.contains("pid 42"))
    }

    @Test func elapsedGrowsUnits() {
        #expect(BackgroundBashes.elapsed(ms: 59_999) == "59s")
        #expect(BackgroundBashes.elapsed(ms: 187_000) == "3m 07s")
        #expect(BackgroundBashes.elapsed(ms: 7_500_000) == "2h 05m")
        #expect(BackgroundBashes.elapsed(ms: -5) == "0s")
    }

    @Test func outputReadsATailThenFollowsTheOffsetUntilTheProcessEnds() {
        var b = BashOutputBuffer()
        #expect(b.request["tailBytes"] != nil && b.request["fromOffset"] == nil)
        b.apply(["output": "abc", "nextOffset": 70_000, "status": "running", "truncatedStart": true])
        #expect(b.truncatedStart && !b.isDone)
        #expect(b.request["fromOffset"]?.double == 70_000)
        b.apply(["output": "def", "nextOffset": 70_003, "status": "exited", "truncatedStart": false])
        #expect(b.text == "abcdef")
        #expect(b.truncatedStart)
        #expect(b.isDone)
    }

    @Test func outputKeepsTheNewestMegabyteOnWholeCharacters() {
        var b = BashOutputBuffer()
        b.apply(["output": .string("é" + String(repeating: "x", count: BashOutputBuffer.maxBytes)), "nextOffset": 1, "status": "running"])
        #expect(b.capped)
        #expect(b.text.utf8.count <= BashOutputBuffer.maxBytes)
        #expect(b.text.allSatisfy { $0 == "x" })
    }
}

private func watcher(_ name: String, _ extra: [String: JSONValue] = [:]) -> Watcher {
    var o: [String: JSONValue] = ["name": .string(name), "running": false, "failures": 0]
    for (k, v) in extra { o[k] = v }
    return Watcher(json: .object(o))!
}

struct WatcherTests {
    /// A WatcherListItem as the server sends it: optional keys absent, ISO times with or without
    /// fractional seconds.
    @Test func aServerRowDecodes() throws {
        let row: JSONValue = [
            "name": "ci", "taskId": "watch:ci", "processId": "ci", "createdAt": "2026-12-08T09:00:00.000Z",
            "running": true, "failures": 2, "nextRunAt": "2026-12-09T10:10:00.000Z", "expiresAt": "2026-12-09T09:56:00Z",
        ]
        let w = try #require(Watcher(json: row))
        #expect(w.name == "ci" && w.running && w.failures == 2)
        #expect(w.nextRunAt == (try Date("2026-12-09T10:10:00Z", strategy: .iso8601)))
        #expect(w.expiresAt == (try Date("2026-12-09T09:56:00Z", strategy: .iso8601)))
        let kept = try #require(Watcher(json: ["name": "k", "running": false, "failures": 0]))
        #expect(kept.nextRunAt == nil && kept.expiresAt == nil)
        #expect(Watcher(json: ["running": true]) == nil)
    }

    @Test func aRunOutranksPastFailures() {
        #expect(watcher("a", ["failures": 1, "running": true]).badge == .running)
        #expect(watcher("a", ["failures": 1]).badge == .backoff)
        #expect(watcher("a").badge == .waiting)
    }

    @Test func pendingCleanupOutranksALiveRunAndItsOldSchedule() {
        let live = watcher("ci", ["running": true, "stopping": true])
        let exited = watcher("ci", ["stopping": true, "failures": 1, "nextRunAt": "2026-12-09T10:10:00Z"])
        #expect(live.badge == .stopping)
        #expect(exited.badge == .stopping)
        let now = Date(timeIntervalSince1970: 1_000_000)
        #expect(exited.detail(now: now) == live.detail(now: now))
    }

    @Test func theDetailShowsTheNextRunOnlyBetweenRuns() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let iso = { (s: Double) in JSONValue.string(XumTimestamp.string(now.addingTimeInterval(s))) }
        let waiting = watcher("s", ["nextRunAt": iso(240), "failures": 2, "expiresAt": iso(6 * 3600)])
        #expect(waiting.detail(now: now) == "next run in 4m · failed 2 times · expires in 6h")
        let running = watcher("s", ["nextRunAt": iso(240), "failures": 2, "running": true])
        #expect(running.detail(now: now) == "failed 2 times · no expiry")
        // An expiry already past reads as zero rather than negative.
        #expect(watcher("k", ["expiresAt": iso(-10)]).detail(now: now) == "expires in 0ms")
    }

    @Test func anOverdueRunIsDueNowAndALongExpiryReadsInDays() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let iso = { (s: Double) in JSONValue.string(XumTimestamp.string(now.addingTimeInterval(s))) }
        let overdue = watcher("s", ["nextRunAt": iso(-1), "failures": 1, "expiresAt": iso(168 * 3600)])
        #expect(overdue.detail(now: now) == "next run due now · failed 1 time · expires in 7d")
        #expect(watcher("k", ["expiresAt": iso(47 * 3600)]).detail(now: now) == "expires in 47h")
        #expect(watcher("k", ["expiresAt": iso(168 * 3600 - 60)]).detail(now: now) == "expires in 6d")
    }
}

struct ChatInstructionsAndOverflowTests {
    @Test func onlyEnabledNonBlankInstructionsShow() {
        #expect(ChatInstructions(content: "Be terse", enabled: true).isActive)
        #expect(!ChatInstructions(content: "Be terse", enabled: false).isActive)
        #expect(!ChatInstructions(content: " \n ", enabled: true).isActive)
        #expect(ChatInstructions(content: "\n  First \nSecond", enabled: true).firstLine == "First")
    }

    @Test func overflowFoldsBorderedChipsFromTheEndAndKeepsTheTodoChip() {
        let c = ActivityOverflow.candidates([.todo, .subAgents, .bashes])
        #expect(c.map(\.shown) == [[.todo, .subAgents, .bashes], [.todo, .subAgents], [.todo]])
        #expect(c.map(\.hidden) == [[], [.bashes], [.subAgents, .bashes]])
    }
}

@MainActor
struct ActivityLineStoreTests {
    private final class Calls {
        var made: [(String, JSONValue?)] = []
        var fail: Set<String> = []
        var replies: [String: JSONValue] = [:]
    }

    private func store(_ calls: Calls) -> ActivityLineStore {
        ActivityLineStore(workspaceId: "ws", call: { proc, body in
            calls.made.append((proc, body))
            if calls.fail.contains(proc) { throw APIError.rejected("nope") }
            return calls.replies[proc] ?? ["success": true]
        }, subscribe: { _, _ in AsyncThrowingStream { $0.finish() } })
    }

    @Test func terminateRunsOncePerRunningProcessAndEndsWhenItLeaves() async {
        let calls = Calls()
        let s = store(calls)
        s.apply(["processes": [["id": "p1", "pid": 1, "script": "x", "startTime": 0, "status": "running"],
                               ["id": "p2", "pid": 2, "script": "y", "startTime": 0, "status": "exited"]], "foregroundToolCallIds": []])
        await s.terminate("p1")
        await s.terminate("p1")
        await s.terminate("p2")
        #expect(calls.made.map(\.0) == ["workspace/backgroundBashes/terminate"])
        #expect(calls.made.first?.1?["processId"]?.string == "p1")
        #expect(s.terminating == ["p1"])
        s.apply(["processes": [["id": "p1", "pid": 1, "script": "x", "startTime": 0, "status": "killed"]], "foregroundToolCallIds": []])
        #expect(s.terminating.isEmpty)
    }

    @Test func stoppingAWatcherDimsItUntilTheListDropsIt() async {
        let calls = Calls()
        let s = store(calls)
        s.applyWatchers(["watchers": [["name": "ci"], ["name": "logs"]]])
        await s.stopWatcher("ci")
        await s.stopWatcher("ci")
        await s.stopWatcher("gone")
        #expect(calls.made.map(\.0) == ["workspace/watchers/stop"])
        #expect(calls.made.first?.1 == ["workspaceId": "ws", "name": "ci"])
        // A list sent before the stop landed keeps the row dimmed.
        s.applyWatchers(["watchers": [["name": "ci"], ["name": "logs"]]])
        #expect(s.stoppingWatchers == ["ci"])
        s.applyWatchers(["watchers": [["name": "logs"]]])
        #expect(s.watchers.map(\.name) == ["logs"] && s.stoppingWatchers.isEmpty)
    }

    @Test func aRefusedStopShowsTheServersReasonAndFreesTheRow() async {
        let calls = Calls()
        calls.fail = ["workspace/watchers/stop"]
        let s = store(calls)
        s.applyWatchers(["watchers": [["name": "ci", "running": true, "stopping": true]]])
        await s.stopWatcher("ci")
        #expect(s.stoppingWatchers.isEmpty)
        #expect(s.watcherErrors["ci"]?.contains("nope") == true)
        #expect(s.lastError == nil)
        calls.fail = []
        await s.stopWatcher("ci")
        #expect(calls.made.count == 2)
        #expect(s.watcherErrors.isEmpty)
    }

    @Test func aRefusedTerminateLetsTheRowTryAgain() async {
        let calls = Calls()
        calls.fail = ["workspace/backgroundBashes/terminate"]
        let s = store(calls)
        s.apply(["processes": [["id": "p1", "pid": 1, "script": "x", "startTime": 0, "status": "running"]]])
        await s.terminate("p1")
        #expect(s.terminating.isEmpty)
        #expect(s.lastError != nil)
    }

    @Test func instructionsShowWhatTheServerSettled() async throws {
        let calls = Calls()
        calls.replies["workspace/getAdditionalSystemContext"] = ["content": "a", "enabled": true]
        calls.replies["workspace/setAdditionalSystemContext"] = ["content": "b", "enabled": false]
        let s = store(calls)
        await s.loadInstructions()
        #expect(s.instructions == ChatInstructions(content: "a", enabled: true))
        await s.queueInstructions(ChatInstructions(content: "b ", enabled: false))
        #expect(s.instructions == ChatInstructions(content: "b", enabled: false))
        await s.queueInstructions(ChatInstructions(content: "b", enabled: false))
        #expect(calls.made.filter { $0.0 == "workspace/setAdditionalSystemContext" }.count == 1)
    }

    /// Typing while a write is in flight sends only the newest text next, never an older one after it.
    @Test func editsMadeDuringAWriteCoalesceIntoTheNext() async {
        var sent: [String] = []
        var release: CheckedContinuation<Void, Never>?
        let s = ActivityLineStore(workspaceId: "ws", call: { _, body in
            let content = body?["content"]?.string ?? ""
            sent.append(content)
            if sent.count == 1 { await withCheckedContinuation { release = $0 } }
            return ["content": .string(content), "enabled": true]
        }, subscribe: { _, _ in AsyncThrowingStream { $0.finish() } })
        let first = Task { await s.queueInstructions(ChatInstructions(content: "a", enabled: true)) }
        while release == nil { await Task.yield() }
        await s.queueInstructions(ChatInstructions(content: "ab", enabled: true))
        await s.queueInstructions(ChatInstructions(content: "abc", enabled: true))
        #expect(s.savingInstructions)
        release?.resume()
        await first.value
        #expect(sent == ["a", "abc"])
        #expect(s.instructions?.content == "abc")
        #expect(!s.savingInstructions && s.pendingInstructions == nil)
    }

    /// An editor reopened while a write is in flight shows that edit, not the older text a read
    /// returns meanwhile, so it never writes the old text back after it.
    @Test func aReadDuringAWriteDoesNotUndoTheEdit() async {
        var sent: [String] = []
        var release: CheckedContinuation<Void, Never>?
        let s = ActivityLineStore(workspaceId: "ws", call: { proc, body in
            if proc == "workspace/getAdditionalSystemContext" { return ["content": "old", "enabled": true] }
            let content = body?["content"]?.string ?? ""
            sent.append(content)
            if sent.count == 1 { await withCheckedContinuation { release = $0 } }
            return ["content": .string(content), "enabled": true]
        }, subscribe: { _, _ in AsyncThrowingStream { $0.finish() } })
        await s.loadInstructions()
        let write = Task { await s.queueInstructions(ChatInstructions(content: "new", enabled: true)) }
        while release == nil { await Task.yield() }
        await s.loadInstructions()
        #expect(s.editorInstructions?.content == "new")
        release?.resume()
        await write.value
        #expect(sent == ["new"])
        #expect(s.editorInstructions?.content == "new")
    }

    @Test func anExclusionMonitorKeepsItsMode() throws {
        let p = try #require(BackgroundProcess(json: ["id": "p1", "status": "running",
                                                      "monitor": ["filter": "OK", "filter_exclude": true, "totalMatches": 0, "stopped": false]]))
        #expect(p.monitor?.exclude == true)
        #expect(BackgroundProcess(json: ["id": "p2", "monitor": ["filter": "OK", "totalMatches": 0]])?.monitor?.exclude == false)
    }

    @Test func outputReadsUnwrapTheResult() async throws {
        let calls = Calls()
        calls.replies["workspace/backgroundBashes/getOutput"] = ["success": true, "data": ["output": "hi", "nextOffset": 2, "status": "running", "truncatedStart": false]]
        let s = store(calls)
        let v = try await s.readOutput("p1", after: BashOutputBuffer())
        #expect(v["output"]?.string == "hi")
        #expect(calls.made.first?.1?["tailBytes"]?.double == Double(BashOutputBuffer.firstTailBytes))
    }
}

@MainActor
struct ActivityLineLayoutTests {
    /// The stack's spacing is then the whole gap between the chips and the composer, the same
    /// gap the composer keeps above the keyboard (#8249).
    @Test func theLineIsAsTallAsItsChips() {
        let pr = PRBadgeEntry(url: "https://github.com/coder/xum/pull/123456", owner: "coder", repo: "xum",
                              number: 123456, status: nil, loading: false, error: nil)
        var other = pr
        other.url = "https://github.com/coder/xum/pull/123457"
        other.number = 123457
        var state = ActivityLineState(todos: [], tray: SubAgentTray(workspaces: [], parentId: "P", activity: [:]),
                                      bashes: [], watchers: [], instructions: nil)
        let width: CGFloat = 351
        func size(_ prs: [PRBadgeEntry], type: DynamicTypeSize = .large) -> CGSize {
            let line = ActivityLine(state: state, open: .constant(nil), prs: prs)
                .environment(\.dynamicTypeSize, type)
                .environment(\.horizontalSizeClass, .compact)
            return UIHostingController(rootView: line).sizeThatFits(in: CGSize(width: width, height: .infinity))
        }
        #expect(size([]).height == 0)
        #expect(size([pr]).height == ComposerMetrics.chipHeight)
        #expect(size([pr, other]).height == ComposerMetrics.chipHeight)
        state.todos = [TodoItem(content: String(repeating: "A long step ", count: 20), status: "in_progress")]
        state.tray = SubAgentTray(workspaces: [ws("A", parent: "P", ["taskStatus": "running"])], parentId: "P", activity: [:])
        state.bashes = [proc("p1")]
        state.watchers = [watcher("ci")]
        state.instructions = ChatInstructions(content: "Keep it brief", enabled: true)
        #expect(size([]).height == ComposerMetrics.chipHeight)
        #expect(size([pr]).height == ComposerMetrics.chipHeight)
        #expect(size([pr, other]).height == ComposerMetrics.chipHeight)
        for prs in [[pr], [pr, other]] {
            #expect(size(prs).width <= width)
            #expect(size(prs, type: .accessibility5).width <= width)
        }
    }

    /// IPAD-06: on regular width the TODO chip hugs its text instead of stretching into the pane;
    /// compact keeps the phone's stretch-and-truncate fit.
    @Test func theTodoChipHugsItsTextOnRegularWidth() {
        let done = (0..<3).map { TodoItem(content: "Step \($0)", status: "completed") }
        func chipWidth(sizeClass: UserInterfaceSizeClass, todos: [TodoItem]) -> CGFloat {
            let chip = TodoChipLabel(todos: todos, isPresented: false)
                .environment(\.dynamicTypeSize, .large)
                .environment(\.horizontalSizeClass, sizeClass)
            return UIHostingController(rootView: chip)
                .sizeThatFits(in: CGSize(width: XumMetrics.readableWidth, height: .infinity)).width
        }
        #expect(chipWidth(sizeClass: .regular, todos: done) < 160)
        let long = TodoItem(content: String(repeating: "Review changes ", count: 30), status: "in_progress")
        #expect(chipWidth(sizeClass: .regular, todos: [long]) == 320)
        #expect(chipWidth(sizeClass: .compact, todos: done) == XumMetrics.readableWidth)
    }

    @Test func theWatchersChipFollowsTheBashesAndShowsOnlyWithWatchers() {
        let tray = SubAgentTray(workspaces: [], parentId: "P", activity: [:])
        let on = ChatInstructions(content: "x", enabled: true)
        #expect(ActivityLineState(todos: [], tray: tray, bashes: [proc("p1")], watchers: [watcher("ci")], instructions: on).chips == [.bashes, .watchers, .instructions])
        #expect(ActivityLineState(todos: [], tray: tray, bashes: [], watchers: [], instructions: on).chips == [.instructions])
    }
}
