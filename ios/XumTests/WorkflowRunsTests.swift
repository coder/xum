import Foundation
import Testing
@testable import Xum

/// A `workflows/subscribe` stream the test writes to, and the unary calls the client sent.
@MainActor
private final class WorkflowServer {
    private var streams: [AsyncThrowingStream<Data, Error>.Continuation] = []
    private(set) var calls: [(procedure: String, body: JSONValue?)] = []
    var reply: (String) -> (Int, String) = { _ in (200, "{}") }
    var opened: Int { streams.count }

    var transport: HTTPTransport {
        HTTPTransport(stream: { req in await self.open(req) }, send: { req in await self.answer(req) })
    }

    private func open(_ req: URLRequest) -> (AsyncThrowingStream<Data, Error>, URLResponse) {
        let (body, c) = AsyncThrowingStream<Data, Error>.makeStream()
        streams.append(c)
        return (body, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!)
    }

    private func answer(_ req: URLRequest) -> (Data, URLResponse) {
        let procedure = (req.url?.path() ?? "").replacingOccurrences(of: "/api/", with: "")
        calls.append((procedure, req.httpBody.flatMap(JSONValue.parse)))
        let (code, body) = reply(procedure)
        return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
    }

    func send(_ event: JSONValue) {
        let json = String(decoding: (try? JSONEncoder().encode(event)) ?? Data(), as: UTF8.self)
        streams.last?.yield(Data("event: message\ndata: \(json)\n\n".utf8))
    }
}

@MainActor
struct WorkflowRunsTests {
    private func event(_ seq: Int, _ type: String, _ fields: [String: JSONValue] = [:]) -> JSONValue {
        var o = fields
        o["sequence"] = .number(Double(seq))
        o["type"] = .string(type)
        o["at"] = "2026-12-09T10:00:00.000Z"
        return .object(o)
    }

    private func step(_ id: String, _ status: String, task: String? = nil, error: String? = nil, attempt: Int? = nil,
                      structured: Bool = false) -> JSONValue {
        var o: [String: JSONValue] = ["stepId": .string(id), "inputHash": "h", "status": .string(status), "startedAt": "2026-12-09T10:00:00.000Z"]
        if status != "started" { o["completedAt"] = "2026-12-09T10:00:04.000Z" }
        if let task { o["taskId"] = .string(task) }
        if let error { o["error"] = .string(error) }
        if let attempt { o["evaluation"] = ["attempt": .number(Double(attempt))] }
        if structured { o["result"] = ["reportMarkdown": "ok", "structuredOutput": ["applied": true]] }
        return .object(o)
    }

    private func runJSON(_ id: String = "wfr_a", status: String, events: [JSONValue] = [], steps: [JSONValue] = [],
                         workflow: [String: JSONValue] = ["sourceKind": "workspace-file", "canonicalScriptPath": "./workflows/demo.js"],
                         updatedAt: String = "2026-12-09T10:00:10.000Z") -> JSONValue {
        var w = workflow
        w["name"] = "demo"
        return ["id": .string(id), "workspaceId": "ws", "workflow": .object(w), "status": .string(status), "args": ["topic": "x"],
                "createdAt": "2026-12-09T10:00:00.000Z", "updatedAt": .string(updatedAt), "events": .array(events), "steps": .array(steps)]
    }

    private func run(status: String, events: [JSONValue] = [], steps: [JSONValue] = [],
                     workflow: [String: JSONValue] = ["sourceKind": "workspace-file", "canonicalScriptPath": "./workflows/demo.js"]) throws -> WorkflowRun {
        try #require(WorkflowRun(json: runJSON(status: status, events: events, steps: steps, workflow: workflow)))
    }

    private let inline: [String: JSONValue] = ["sourceKind": "inline", "requestedScriptPath": "inline://abc"]

    // MARK: - Controls

    @Test func liveRunsOfferOnlyInterrupt() throws {
        #expect(try run(status: "running").actions == [.interrupt])
        #expect(try run(status: "backgrounded").actions == [.interrupt])
    }

    @Test func interruptedRunsOfferResumeAndRerunWhenAPathIsStored() throws {
        #expect(try run(status: "interrupted").actions == [.resume, .rerun])
        #expect(try run(status: "interrupted", workflow: inline).actions == [.resume])
        #expect(try run(status: "completed").actions == [.rerun])
        #expect(try run(status: "pending", workflow: inline).actions == [])
    }

    @Test func retryFromCheckpointOnlyForAnInterruptedExecutionOrARetryableEvaluation() throws {
        let crashed = [event(1, "error", ["message": "Execution interrupted"])]
        #expect(try run(status: "failed", events: crashed, workflow: inline).actions == [.retry])
        #expect(try run(status: "failed", events: crashed).actions == [.retry, .rerun])
        // A script's own error: rerunning the same script would fail the same way.
        #expect(try run(status: "failed", events: [event(1, "error", ["message": "boom"])], workflow: inline).actions == [])

        let evalError = [event(1, "error", ["message": "WorkflowEvaluationStepError: provider down"])]
        #expect(try run(status: "failed", events: evalError, steps: [step("e", "failed", error: "provider down", attempt: 1)]).canRetryFromCheckpoint)
        // The evaluation used its last attempt.
        #expect(try !run(status: "failed", events: evalError, steps: [step("e", "failed", error: "provider down", attempt: 3)]).canRetryFromCheckpoint)
        // An author error that merely embeds the text does not count.
        let embedded = [event(1, "error", ["message": "wrapped: provider down"])]
        #expect(try !run(status: "failed", events: embedded, steps: [step("e", "failed", error: "provider down", attempt: 1)]).canRetryFromCheckpoint)
    }

    @Test func unfinishedPatchStepsBlockRetry() throws {
        let started = [event(1, "patch", ["stepId": "p", "sourceTaskId": "t", "status": "started"]),
                       event(2, "error", ["message": "Execution interrupted"])]
        #expect(try !run(status: "failed", events: started).canRetryFromCheckpoint)
        let applied = [event(1, "patch", ["stepId": "p", "sourceTaskId": "t", "status": "started"]),
                       event(2, "patch", ["stepId": "p", "sourceTaskId": "t", "status": "applied"]),
                       event(3, "error", ["message": "Execution interrupted"])]
        #expect(try !run(status: "failed", events: applied).canRetryFromCheckpoint)
        #expect(try run(status: "failed", events: applied, steps: [step("p", "completed", task: "t", structured: true)]).canRetryFromCheckpoint)
    }

    // MARK: - Phases

    @Test func phasesFollowTheManifestAndTheRunsProgress() throws {
        let manifest: JSONValue = ["provenance": "declared", "phases": [["name": "scope", "label": "Scope"], ["name": "review"], ["name": "ship"]]]
        let events = [event(1, "task", ["stepId": "early", "taskId": "t0", "status": "running", "title": "Warm up"]),
                      event(2, "phase", ["name": "scope", "details": ["summary": "Pick lanes"]]),
                      event(3, "task", ["stepId": "a", "taskId": "t1", "status": "running", "title": "Lane A"]),
                      event(4, "phase", ["name": "detour"]),
                      event(5, "phase", ["name": "review"]),
                      event(6, "agent-step", ["stepId": "b", "inputHash": "hb", "status": "reserving", "title": "Reviewer"])]
        let r = try run(status: "running", events: events, steps: [step("early", "completed"), step("a", "completed")],
                        workflow: ["sourceKind": "workspace-file", "phaseManifest": manifest])
        let view = WorkflowRunView(r)
        #expect(view.phases.map(\.name) == ["", "scope", "detour", "review", "ship"])
        #expect(view.phases.map(\.label) == ["Other steps", "Scope", "detour", "review", "ship"])
        #expect(view.phases.map(\.lifecycle) == [.completed, .completed, .completed, .running, .pending])
        #expect(view.phases[1].detail == "Pick lanes")
        #expect(view.phases[1].steps.map(\.title) == ["Lane A"])
        // A reserved agent step shows as running before its record exists.
        #expect(view.phases[3].steps.map(\.title) == ["Reviewer"])
        #expect(view.phases[3].steps.first?.status == .running)
        #expect((view.done, view.total) == (2, 3))
        #expect(view.elapsedMs == 10_000)
    }

    @Test func settledRunsMarkUnvisitedPhases() throws {
        let manifest: JSONValue = ["provenance": "declared", "phases": [["name": "scope"], ["name": "ship"]]]
        let events = [event(1, "phase", ["name": "scope"]), event(2, "error", ["message": "boom"])]
        let failed = WorkflowRunView(try run(status: "failed", events: events, workflow: ["phaseManifest": manifest]))
        #expect(failed.phases.map(\.lifecycle) == [.failed, .notReached])
        #expect(failed.errorMessage == "boom")
        let done = WorkflowRunView(try run(status: "completed", events: [event(1, "phase", ["name": "scope"])], workflow: ["phaseManifest": manifest]))
        #expect(done.phases.map(\.lifecycle) == [.completed, .skipped])
        let noManifest = WorkflowRunView(try run(status: "running", steps: [step("x", "started")]))
        #expect(noManifest.phases.map(\.label) == ["Steps"])
        #expect(noManifest.phases.first?.lifecycle == .running)
    }

    @Test func primaryRunIsTheNewestActiveRun() throws {
        let old = try #require(WorkflowRun(json: runJSON("wfr_old", status: "running", updatedAt: "2026-12-09T09:00:00.000Z")))
        let newer = try #require(WorkflowRun(json: runJSON("wfr_new", status: "completed", updatedAt: "2026-12-09T11:00:00.000Z")))
        #expect(WorkflowRun.primary([newer, old])?.id == "wfr_old")
        #expect(WorkflowRun.primary([newer])?.id == "wfr_new")
    }

    // MARK: - Store

    private func until(_ done: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !done(), Date() < end { try? await Task.sleep(nanoseconds: 5_000_000) }
    }

    @Test func theFeedKeepsRunsLiveAndControlsCallTheirRoutes() async throws {
        let server = WorkflowServer()
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:1/")!, credential: nil, transport: server.transport)
        let store = WorkflowRunsStore(workspaceId: "ws", client: client)
        let follow = Task { await store.follow() }
        defer { follow.cancel() }
        await until { server.opened == 1 }
        server.send(["type": "snapshot", "runs": [runJSON(status: "running")]])
        await until { store.loaded }
        #expect(store.runs.map(\.status) == [.running])

        server.send(["type": "run-changed", "run": runJSON(status: "running", events: [event(1, "phase", ["name": "scope"])])])
        await until { store.runs.first.map { WorkflowRunView($0).phases.count } == 1 }
        #expect(store.runs.first.map { WorkflowRunView($0).phases.map(\.lifecycle) } == [.running])

        server.reply = { _ in (200, String(decoding: try! JSONEncoder().encode(self.runJSON(status: "interrupted")), as: UTF8.self)) }
        let run = try #require(store.runs.first)
        #expect(await store.perform(.interrupt, on: run))
        #expect(server.calls.last?.procedure == "workflows/interrupt")
        #expect(server.calls.last?.body == ["workspaceId": "ws", "runId": "wfr_a"])
        #expect(store.runs.first?.status == .interrupted)

        let interrupted = try #require(store.runs.first)
        server.reply = { _ in (500, #"{"message":"Run is locked"}"#) }
        #expect(await !store.perform(.resume, on: interrupted))
        #expect(server.calls.last?.procedure == "workflows/resume")
        #expect(store.actionError?.runId == "wfr_a")

        server.reply = { _ in (200, #"{"runId":"wfr_b","status":"backgrounded"}"#) }
        #expect(await store.perform(.rerun, on: interrupted))
        #expect(server.calls.last?.procedure == "workflows/start")
        #expect(server.calls.last?.body?["scriptPath"]?.string == "./workflows/demo.js")
        #expect(server.calls.last?.body?["args"] == ["topic": "x"])
        #expect(server.calls.last?.body?["runInBackground"]?.bool == true)
        #expect(store.actionError == nil)
    }
}
