import Foundation
import Observation

/// One durable workflow run (`WorkflowRunRecordSchema`), with the fields the Workflows tab shows
/// and its controls depend on. Events stay raw: the projection and the retry rules read them.
struct WorkflowRun: Identifiable, Sendable {
    enum Status: String, Sendable {
        case pending, running, backgrounded, interrupted, completed, failed

        var label: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
        /// isActiveWorkflowRunStatus.
        var isActive: Bool { self == .pending || self == .running || self == .backgrounded }
        var isTerminal: Bool { self == .completed || self == .failed || self == .interrupted }
    }

    struct Step: Hashable, Sendable {
        var stepId: String
        var inputHash: String
        var status: String
        var taskId: String?
        var startedAt: String
        var completedAt: String?
        var error: String?
        var title: String?
        var evaluationAttempt: Int?
        var hasStructuredOutput: Bool
    }

    struct DeclaredPhase: Hashable, Sendable {
        var name: String
        var label: String?
        var description: String?
    }

    var id: String
    var name: String
    var status: Status
    var createdAt: String
    var updatedAt: String
    var args: JSONValue
    var events: [JSONValue]
    var steps: [Step]
    var manifest: (inferred: Bool, phases: [DeclaredPhase])?
    var sourceKind: String?
    var scriptPaths: [String?]

    init?(json j: JSONValue) {
        guard let id = j["id"]?.string, let status = j["status"]?.string.flatMap(Status.init(rawValue:)) else { return nil }
        let w = j["workflow"]
        self.id = id
        self.status = status
        name = w?["name"]?.string ?? id
        createdAt = j["createdAt"]?.string ?? ""
        updatedAt = j["updatedAt"]?.string ?? createdAt
        args = j["args"] ?? .null
        events = j["events"]?.array ?? []
        steps = (j["steps"]?.array ?? []).compactMap { s in
            guard let stepId = s["stepId"]?.string else { return nil }
            let output = s["result"]?["structuredOutput"]
            return Step(stepId: stepId, inputHash: s["inputHash"]?.string ?? "", status: s["status"]?.string ?? "started",
                        taskId: s["taskId"]?.string, startedAt: s["startedAt"]?.string ?? "",
                        completedAt: s["completedAt"]?.string, error: s["error"]?.string, title: s["result"]?["title"]?.string,
                        evaluationAttempt: s["evaluation"]?["attempt"]?.int, hasStructuredOutput: output != nil && output?.isNull == false)
        }
        if let m = w?["phaseManifest"], let phases = m["phases"]?.array {
            manifest = (m["provenance"]?.string == "inferred", phases.compactMap { p in
                p["name"]?.string.map { DeclaredPhase(name: $0, label: p["label"]?.string, description: p["description"]?.string) }
            })
        }
        sourceKind = w?["sourceKind"]?.string
        scriptPaths = [w?["canonicalScriptPath"]?.string, w?["sourcePath"]?.string, w?["requestedScriptPath"]?.string]
    }

    var isLive: Bool { status == .running || status == .backgrounded }

    // MARK: - Controls (WorkflowRunHeader)

    enum Action: String, CaseIterable, Sendable {
        case interrupt, resume, retry, rerun

        var title: String {
            switch self {
            case .interrupt: "Interrupt"
            case .resume: "Resume"
            case .retry: "Retry from checkpoint"
            case .rerun: "Re-run"
            }
        }
        var icon: String {
            switch self {
            case .interrupt: "stop.fill"
            case .resume, .retry: "play.fill"
            case .rerun: "arrow.counterclockwise"
            }
        }
        var isPrimary: Bool { self == .resume || self == .retry }
    }

    /// The header's buttons: Interrupt while live; Resume (and Re-run) once interrupted;
    /// otherwise Retry from checkpoint when the failure allows it, and Re-run.
    var actions: [Action] {
        if isLive { return [.interrupt] }
        let rerun: [Action] = rerunScriptPath == nil ? [] : [.rerun]
        if status == .interrupted { return [.resume] + rerun }
        return (status == .failed && canRetryFromCheckpoint ? [.retry] : []) + rerun
    }

    /// getWorkflowRunRerunScriptPath: inline runs store no path workflows.start accepts.
    var rerunScriptPath: String? {
        guard sourceKind != "inline", let path = scriptPaths.lazy.compactMap({ $0 }).first,
              !path.hasPrefix("inline://") else { return nil }
        return path
    }

    static let checkpointRetryErrorMessage = "Execution interrupted"
    static let evaluationStepErrorName = "WorkflowEvaluationStepError"
    static let evaluationMaxAttempts = 3

    /// canRetryWorkflowFromCheckpoint (workflowRetryEligibility.ts).
    var canRetryFromCheckpoint: Bool {
        guard status == .failed else { return false }
        let latestError = events.last { $0["type"]?.string == "error" }?["message"]?.string
        let failedEvaluation = latestError.flatMap { message in
            steps.first { s in
                s.status == "failed" && s.evaluationAttempt != nil && s.error.map { message == $0 || message == "\(Self.evaluationStepErrorName): \($0)" } == true
            }
        }
        if latestError != Self.checkpointRetryErrorMessage && failedEvaluation == nil { return false }
        if let attempt = failedEvaluation?.evaluationAttempt, attempt >= Self.evaluationMaxAttempts { return false }
        var latestPatch: [String: JSONValue] = [:]
        var order: [String] = []
        for e in events where e["type"]?.string == "patch" {
            let key = "\(e["stepId"]?.string ?? "")\u{0}\(e["sourceTaskId"]?.string ?? "")"
            if latestPatch[key] == nil { order.append(key) }
            latestPatch[key] = e
        }
        for key in order {
            guard let e = latestPatch[key] else { continue }
            let status = e["status"]?.string
            if status == "started" || status == "failed" { return false }
            let completed = steps.contains { s in
                s.stepId == e["stepId"]?.string && s.taskId == e["sourceTaskId"]?.string && s.status == "completed" && s.hasStructuredOutput
            }
            if !completed { return false }
        }
        return true
    }

    /// The procedure and input of each control.
    func request(_ action: Action, workspaceId: String) -> (procedure: String, body: JSONValue)? {
        let ids: JSONValue = ["workspaceId": .string(workspaceId), "runId": .string(id)]
        switch action {
        case .interrupt: return ("workflows/interrupt", ids)
        case .resume: return ("workflows/resume", ids)
        case .retry: return ("workflows/retryFromCheckpoint", ids)
        case .rerun:
            guard let rerunScriptPath else { return nil }
            // Backgrounded, so the call returns at once and the new run streams in.
            return ("workflows/start", ["workspaceId": .string(workspaceId), "scriptPath": .string(rerunScriptPath),
                                        "args": args, "runInBackground": true])
        }
    }

    /// selectPrimaryWorkflowRun: the newest active run, else the newest run.
    static func primary(_ runs: [WorkflowRun]) -> WorkflowRun? {
        let active = runs.filter(\.status.isActive)
        return (active.isEmpty ? runs : active).max { Workspace.ms($0.updatedAt) < Workspace.ms($1.updatedAt) }
    }
}

// MARK: - Projection (projectWorkflowRun.ts)

struct WorkflowRunView: Sendable {
    enum StepStatus: String, Sendable { case running, completed, failed, interrupted }

    enum Lifecycle: String, Sendable {
        case pending, running, completed, failed, interrupted, skipped, notReached, notVisited

        /// LIFECYCLE_HINT (WorkflowPhaseFlow.tsx).
        var label: String {
            switch self {
            case .notReached: "Not reached"
            case .notVisited: "Not visited"
            default: rawValue.prefix(1).uppercased() + rawValue.dropFirst()
            }
        }
    }

    struct Step: Identifiable, Sendable {
        var id: String
        var title: String
        var status: StepStatus
        var durationMs: Double?
        var error: String?
    }

    struct Phase: Identifiable, Sendable {
        /// "" for the bucket of steps that ran before any phase was announced.
        var name: String
        var id: String { name }
        var label: String
        var detail: String?
        var steps: [Step]
        var lifecycle: Lifecycle
        var done: Int { steps.filter { $0.status == .completed }.count }
    }

    var phases: [Phase]
    var done: Int
    var total: Int
    var elapsedMs: Double
    var errorMessage: String?
    var resultMarkdown: String?

    init(_ run: WorkflowRun) {
        let events = run.events
        var phaseOrder: [String] = []
        var phaseDetail: [String: String] = [:]
        var phaseChanges: [(sequence: Int, name: String)] = []
        for e in events where e["type"]?.string == "phase" {
            guard let name = e["name"]?.string else { continue }
            if !phaseOrder.contains(name) {
                phaseOrder.append(name)
                if let d = Self.detail(e["details"]) { phaseDetail[name] = d }
            }
            phaseChanges.append((e["sequence"]?.int ?? 0, name))
        }
        func phase(at sequence: Int) -> String? { phaseChanges.last { $0.sequence <= sequence }?.name }

        let stepTypes: Set<String> = ["agent-step", "task", "workflow", "patch", "action", "validation", "evaluation"]
        var firstSequence: [String: Int] = [:]
        var titles: [String: String] = [:]
        for e in events {
            guard let type = e["type"]?.string, stepTypes.contains(type), let stepId = e["stepId"]?.string else { continue }
            if firstSequence[stepId] == nil { firstSequence[stepId] = e["sequence"]?.int ?? 0 }
            if titles[stepId] == nil {
                if ["agent-step", "task", "evaluation"].contains(type), let t = e["title"]?.string, !t.isEmpty { titles[stepId] = t }
                else if type == "workflow", let n = e["name"]?.string { titles[stepId] = n }
            }
        }

        var steps: [(phase: String?, step: Step)] = run.steps.enumerated().map { i, s in
            let duration = s.completedAt.map { max(0, Workspace.ms($0) - Workspace.ms(s.startedAt)) }
            let status = StepStatus(rawValue: s.status == "started" ? "running" : s.status) ?? .running
            return (firstSequence[s.stepId].flatMap(phase(at:)),
                    Step(id: "\(s.stepId)#\(i)", title: titles[s.stepId] ?? s.title ?? s.stepId, status: status, durationMs: duration, error: s.error))
        }
        // An agent step reserved but not yet recorded is already running (or failed to start).
        let recorded = Set(run.steps.map { "\($0.stepId)\u{0}\($0.inputHash)" })
        var reservations: [String: (first: JSONValue, latest: JSONValue)] = [:]
        var reservationOrder: [String] = []
        for e in events where e["type"]?.string == "agent-step" {
            let key = "\(e["stepId"]?.string ?? "")\u{0}\(e["inputHash"]?.string ?? "")"
            guard !recorded.contains(key) else { continue }
            if let r = reservations[key] { reservations[key] = (r.first, e) } else { reservations[key] = (e, e); reservationOrder.append(key) }
        }
        for key in reservationOrder {
            guard let (first, latest) = reservations[key], let stepId = first["stepId"]?.string else { continue }
            let failed = latest["status"]?.string == "failed"
            let duration = failed ? max(0, Workspace.ms(latest["at"]?.string) - Workspace.ms(first["at"]?.string)) : nil
            steps.append((phase(at: first["sequence"]?.int ?? 0),
                          Step(id: "\(key)#r", title: first["title"]?.string ?? stepId, status: failed ? .failed : .running,
                               durationMs: duration, error: latest["details"]?["error"]?.string)))
        }

        var transitions: [String] = []
        for change in phaseChanges where transitions.last != change.name { transitions.append(change.name) }
        let visited = Set(transitions)
        let latestVisited = transitions.last
        let declared = Dictionary(run.manifest?.phases.map { ($0.name, $0) } ?? [], uniquingKeysWith: { a, _ in a })
        let ordered = run.manifest.map { Self.mergeOrder($0.phases.map(\.name), transitions) } ?? phaseOrder

        phases = ordered.map { name in
            let own = steps.filter { $0.phase == name }.map(\.step)
            let lifecycle = Self.lifecycle(name: name, visited: visited, latest: latestVisited, status: run.status,
                                           failedStep: own.contains { $0.status == .failed }, inferred: run.manifest?.inferred == true)
            return Phase(name: name, label: declared[name]?.label ?? name, detail: phaseDetail[name] ?? declared[name]?.description,
                         steps: own, lifecycle: lifecycle)
        }
        let ungrouped = steps.filter { $0.phase == nil }.map(\.step)
        if !ungrouped.isEmpty {
            let lifecycle: Lifecycle = ungrouped.contains { $0.status == .failed } ? .failed
                : ungrouped.contains { $0.status == .running } ? .running : .completed
            phases.insert(Phase(name: "", label: ordered.isEmpty ? "Steps" : "Other steps", steps: ungrouped, lifecycle: lifecycle), at: 0)
        }

        let all = steps.map(\.step)
        done = all.filter { $0.status == .completed }.count
        total = all.count
        elapsedMs = max(0, Workspace.ms(run.updatedAt) - Workspace.ms(run.createdAt))
        for e in events {
            if e["type"]?.string == "result" { resultMarkdown = e["result"]?["reportMarkdown"]?.string }
            if e["type"]?.string == "error" { errorMessage = e["message"]?.string }
        }
    }

    private static func detail(_ details: JSONValue?) -> String? {
        if let s = details?.string { return s.isEmpty ? nil : s }
        for key in ["detail", "description", "summary"] {
            if let s = details?[key]?.string, !s.isEmpty { return s }
        }
        return nil
    }

    /// mergeManifestPhaseOrder: declared phases keep manifest order; an undeclared phase follows
    /// the declared phase seen before its latest visit.
    static func mergeOrder(_ declared: [String], _ transitions: [String]) -> [String] {
        let names = Set(declared)
        var anchors: [(name: String, anchor: String?)] = []
        var anchor: String?
        for name in transitions {
            if names.contains(name) { anchor = name; continue }
            anchors.removeAll { $0.name == name }
            anchors.append((name, anchor))
        }
        var order = anchors.filter { $0.anchor == nil }.map(\.name)
        for name in declared {
            order.append(name)
            order += anchors.filter { $0.anchor == name }.map(\.name)
        }
        return order
    }

    /// derivePhaseLifecycle.
    static func lifecycle(name: String, visited: Set<String>, latest: String?, status: WorkflowRun.Status,
                          failedStep: Bool, inferred: Bool) -> Lifecycle {
        let isLatest = name == latest
        if visited.contains(name) {
            if failedStep || (isLatest && status == .failed) { return .failed }
            if isLatest && status == .interrupted { return .interrupted }
            if isLatest && !status.isTerminal { return .running }
            return .completed
        }
        if status.isActive { return .pending }
        if inferred { return .notVisited }
        return status == .completed ? .skipped : .notReached
    }
}

// MARK: - Live feed (useWorkflowRuns)

/// The workspace's top-level workflow runs, kept live by `workflows.subscribe` (a snapshot, then
/// a full record per change) while the Workflows tab is visible.
@Observable
final class WorkflowRunsStore {
    let workspaceId: String
    private let client: APIClient

    private(set) var runsById: [String: WorkflowRun] = [:]
    private(set) var loaded = false
    private(set) var error: String?
    private(set) var busy = false
    /// The last control's failure, for the run it was pressed on.
    private(set) var actionError: (runId: String, message: String)?

    init(workspaceId: String, client: APIClient) {
        self.workspaceId = workspaceId
        self.client = client
    }

    /// Most recently updated first.
    var runs: [WorkflowRun] { runsById.values.sorted { Workspace.ms($0.updatedAt) > Workspace.ms($1.updatedAt) } }

    func apply(_ event: JSONValue) {
        switch event["type"]?.string {
        case "snapshot":
            runsById = Dictionary((event["runs"]?.array ?? []).compactMap(WorkflowRun.init(json:)).map { ($0.id, $0) },
                                  uniquingKeysWith: { _, b in b })
            loaded = true
            error = nil
        case "run-changed":
            if let run = event["run"].flatMap(WorkflowRun.init(json:)) { runsById[run.id] = run }
        default: break
        }
    }

    /// Follows the feed until the calling task is cancelled, reconnecting with backoff; the runs
    /// stay on screen until the next snapshot replaces them.
    func follow() async {
        var backoff: UInt64 = 1
        while !Task.isCancelled {
            do {
                for try await event in client.subscribe("workflows/subscribe", ["workspaceId": .string(workspaceId)]) {
                    backoff = 1
                    apply(event)
                }
            } catch {
                if !loaded, !Task.isCancelled { self.error = error.localizedDescription }
            }
            try? await Task.sleep(nanoseconds: backoff * 1_000_000_000)
            backoff = min(backoff * 2, 15)
        }
    }

    /// Runs one control; true when the server accepted it. One at a time, like the web header.
    @discardableResult
    func perform(_ action: WorkflowRun.Action, on run: WorkflowRun) async -> Bool {
        guard !busy, let request = run.request(action, workspaceId: workspaceId) else { return false }
        busy = true
        actionError = nil
        defer { busy = false }
        do {
            let result = try await client.call(request.procedure, request.body)
            // interrupt answers the updated record; the feed brings it too, but may lag.
            if action == .interrupt, let updated = WorkflowRun(json: result), updated.id == run.id { runsById[updated.id] = updated }
            return true
        } catch {
            actionError = (run.id, error.localizedDescription)
            return false
        }
    }
}
