import Testing
import Foundation
@testable import Xum

/// The workspace PR badge ports the web's PRLinkBadge/PRStatusStore (issue #8605): the same
/// probe order (`gh pr view` for the branch, then the tracked merge ref, then the commit SHA),
/// the same state colors and labels, and the same refresh rules.
struct PRBadgeDetectionTests {
    @Test func decodesAGhPrViewAnswer() {
        let json = """
        {"url":"https://github.com/coder/xum/pull/8605","state":"OPEN","mergeable":"MERGEABLE",
         "mergeStateStatus":"CLEAN","title":"Add a badge","isDraft":false,
         "headRefName":"mike/ios-pr-badge","baseRefName":"main","statusCheckRollup":
         [{"status":"COMPLETED","conclusion":"SUCCESS"},{"status":"IN_PROGRESS","conclusion":null}]}
        """
        guard case .pr(let entry) = PRBadge.parsePRView(json) else {
            Issue.record("not a PR: \(json)")
            return
        }
        #expect(entry.url == "https://github.com/coder/xum/pull/8605")
        #expect(entry.owner == "coder")
        #expect(entry.repo == "xum")
        #expect(entry.number == 8605)
        #expect(entry.error == nil)
        let s = entry.status
        #expect(s?.state == .open)
        #expect(s?.mergeable == .mergeable)
        #expect(s?.mergeStateStatus == "CLEAN")
        #expect(s?.title == "Add a badge")
        #expect(s?.isDraft == false)
        #expect(s?.headRefName == "mike/ios-pr-badge")
        #expect(s?.baseRefName == "main")
        #expect(s?.hasPendingChecks == true)
        #expect(s?.hasFailedChecks == false)
        #expect(s?.mergeQueue == nil)
    }

    @Test func missingFieldsFallBackLikeTheWeb() {
        let json = #"{"url":"https://github.com/coder/xum/pull/9","statusCheckRollup":"junk"}"#
        guard case .pr(let entry) = PRBadge.parsePRView(json) else {
            Issue.record("not a PR")
            return
        }
        let s = entry.status
        #expect(s?.state == .open)
        #expect(s?.mergeable == .unknown)
        #expect(s?.mergeStateStatus == "UNKNOWN")
        #expect(s?.title == "")
        #expect(s?.hasPendingChecks == false)
        #expect(s?.hasFailedChecks == false)
    }

    @Test func noPRAnswerMeansNoBadge() {
        guard case .noPR = PRBadge.parsePRView(#"{"no_pr":true}"#) else {
            Issue.record("expected no_pr")
            return
        }
    }

    @Test func malformedOutputIsNotAPR() {
        // gh missing prints an error line, not JSON; so does any other noise.
        for out in ["gh: command not found", "", "{", "[1,2]"] {
            guard case .malformed = PRBadge.parsePRView(out) else {
                Issue.record("expected malformed for \(out)")
                return
            }
        }
    }

    @Test func aNonGitHubURLIsInvalid() {
        for url in ["https://gitlab.com/a/b/-/merge_requests/3", "not a url", "https://github.com/coder/xum/tree/main"] {
            guard case .invalidURL = PRBadge.parsePRView(#"{"url":"\#(url)"}"#) else {
                Issue.record("expected invalidURL for \(url)")
                return
            }
        }
    }

    @Test func theRollupCountsPendingAndFailedChecks() {
        var rollup = PRBadge.CheckRollup(pending: false, failed: false)
        rollup = PRBadge.summarizeCheckRollup([
            ["status": "IN_PROGRESS"],                            // running, no conclusion
            ["status": "COMPLETED", "conclusion": .null],         // completed without a conclusion
        ])
        #expect(rollup.pending)
        #expect(!rollup.failed)

        rollup = PRBadge.summarizeCheckRollup([
            ["status": "COMPLETED", "conclusion": "FAILURE"],
            ["status": "COMPLETED", "conclusion": "success"],
            ["status": "COMPLETED", "conclusion": "TIMED_OUT"],
        ])
        #expect(!rollup.pending)
        #expect(rollup.failed)

        rollup = PRBadge.summarizeCheckRollup([["status": "COMPLETED", "conclusion": "SUCCESS"]])
        #expect(!rollup.pending)
        #expect(!rollup.failed)

        // Not an array (older gh versions omit the rollup): like the web, no checks known.
        rollup = PRBadge.summarizeCheckRollup("junk")
        #expect(!rollup.pending)
        #expect(!rollup.failed)
    }

    @Test func aNullConclusionAloneIsAPendingCheck() {
        // One completed check whose conclusion is null: the web's `conclusion == null` counts
        // it pending (many check APIs leave the conclusion null while a check runs).
        let rollup = PRBadge.summarizeCheckRollup([["status": "COMPLETED", "conclusion": .null]])
        #expect(rollup.pending)
        #expect(!rollup.failed)
    }

    @Test func aNullNoStackMarkerIsNotANoStackAnswer() {
        // The web answers no_stack only on the literal `no_stack === true`; a null marker with
        // a valid body still parses as a stack.
        let stack = PRBadge.parseStackView(#"""
        {"no_stack":null,"trunk":"main","branches":[
          {"name":"mike/a","isCurrent":true,"isMerged":false,"isQueued":false,"needsRebase":false,
           "pr":{"number":8500,"state":"OPEN"}},
          {"name":"mike/b","isCurrent":false,"isMerged":false,"isQueued":false,"needsRebase":false,
           "pr":{"number":8501,"state":"OPEN"}}]}
        """#)
        #expect(stack?.trunk == "main")
        #expect(stack?.branches.count == 2)
    }

    @Test func mergeQueueParsingKeepsTheWebRules() {
        let ok = PRBadge.parseMergeQueue(
            #"{"data":{"repository":{"pullRequest":{"mergeQueueEntry":{"state":"AWAITING_CHECKS","position":2}}}}}"#
        )
        #expect(ok?.state == "AWAITING_CHECKS")
        #expect(ok?.position == 2)

        // A non-integer position drops to nil, and a non-string state defaults to QUEUED.
        let odd = PRBadge.parseMergeQueue(
            #"{"data":{"repository":{"pullRequest":{"mergeQueueEntry":{"state":7,"position":1.5}}}}}"#
        )
        #expect(odd?.state == "QUEUED")
        #expect(odd?.position == nil)

        // A negative position is not a position.
        let negative = PRBadge.parseMergeQueue(
            #"{"data":{"repository":{"pullRequest":{"mergeQueueEntry":{"state":"QUEUED","position":-1}}}}}"#
        )
        #expect(negative?.position == nil)

        #expect(PRBadge.parseMergeQueue(#"{"errors":[...]}"#) == nil)
        #expect(PRBadge.parseMergeQueue("not json") == nil)
        // A PR outside the queue answers null: that is no queue, not a default QUEUED entry.
        #expect(PRBadge.parseMergeQueue(
            #"{"data":{"repository":{"pullRequest":{"mergeQueueEntry":null}}}}"#
        ) == nil)
    }

    /// The enrichment query must pass the PR numbers it enriches (and the repository), and an empty
/// list enriches nothing. The full command strings stay untested: re-asserting a constant would
/// fail on rewording without a behavior change.
@Test func theStackEnrichmentPassesItsPRNumbersAndRepository() {
        let enrich = PRBadge.stackEnrichScript(owner: "coder", repo: "xum", numbers: [8605, 8610])
        #expect(enrich?.contains("p8605:pullRequest(number:8605){number title state isDraft}") == true)
        #expect(enrich?.contains("p8610:pullRequest(number:8610){number title state isDraft}") == true)
        #expect(enrich?.contains("-f owner='coder'") == true)
        #expect(enrich?.contains("-f name='xum'") == true)
        #expect(PRBadge.stackEnrichScript(owner: "coder", repo: "xum", numbers: []) == nil)
    }

    @Test func stackViewParsingKeepsTheWebRules() {
        let stack = PRBadge.parseStackView(#"""
        {"trunk":"main","branches":[
          {"name":"mike/a","isCurrent":true,"isMerged":false,"isQueued":false,"needsRebase":false,
           "pr":{"number":8500,"url":"https://github.com/coder/xum/pull/8500","state":"OPEN","title":"A","isDraft":false}},
          {"name":"mike/b","isCurrent":false,"isMerged":false,"isQueued":false,"needsRebase":true,
           "pr":{"number":8501,"state":"OPEN"}}]}
        """#)
        #expect(stack?.trunk == "main")
        #expect(stack?.branches.count == 2)
        #expect(stack?.branches[0].branch == "mike/a")
        #expect(stack?.branches[0].pr?.number == 8500)
        #expect(stack?.branches[0].pr?.url == "https://github.com/coder/xum/pull/8500")
        #expect(stack?.branches[0].pr?.state == .open)
        #expect(stack?.branches[1].needsRebase == true)
        #expect(stack?.branches[1].pr?.url == nil)

        // isMerged/isQueued override the PR's own state.
        let overridden = PRBadge.parseStackView(#"""
        {"trunk":"main","branches":[
          {"name":"a","isCurrent":false,"isMerged":true,"isQueued":false,"needsRebase":false,
           "pr":{"number":1,"state":"OPEN"}},
          {"name":"b","isCurrent":false,"isMerged":false,"isQueued":true,"needsRebase":false,
           "pr":{"number":2,"state":"OPEN"}}]}
        """#)
        #expect(overridden?.branches[0].pr?.state == .merged)
        #expect(overridden?.branches[1].pr?.state == .queued)

        // No stack, one branch, or a malformed branch is no stack badge.
        #expect(PRBadge.parseStackView(#"{"no_stack":true}"#) == nil)
        #expect(PRBadge.parseStackView(#"{"trunk":"main","branches":[{"name":"a","isCurrent":true,"isMerged":false,"isQueued":false,"needsRebase":false}]}"#) == nil)
        #expect(PRBadge.parseStackView(#"{"trunk":"main","branches":[{"name":"a"},{"name":"b"}]}"#) == nil)
        #expect(PRBadge.parseStackView("gh: no stack") == nil)

        // An explicit "pr": null is an unpublished branch, not a malformed stack: the branch
        // stays (with no PR row) instead of dropping the whole badge.
        let unpublished = PRBadge.parseStackView(#"""
        {"trunk":"main","branches":[
          {"name":"mike/a","isCurrent":true,"isMerged":false,"isQueued":false,"needsRebase":false,
           "pr":{"number":8500,"state":"OPEN"}},
          {"name":"mike/b","isCurrent":false,"isMerged":false,"isQueued":false,"needsRebase":false,
           "pr":null}]}
        """#)
        #expect(unpublished?.branches.count == 2)
        #expect(unpublished?.branches[0].pr?.number == 8500)
        #expect(unpublished?.branches[1].pr == nil)
    }

    @Test func stackMetadataMergeFollowsTheWebEnrichment() {
        let stack = PRBadge.parseStackView(#"""
        {"trunk":"main","branches":[
          {"name":"a","isCurrent":true,"isMerged":false,"isQueued":false,"needsRebase":false,
           "pr":{"number":8500,"state":"QUEUED"}},
          {"name":"b","isCurrent":false,"isMerged":false,"isQueued":false,"needsRebase":false,
           "pr":{"number":8501,"state":"OPEN"}}]}
        """#)!
        let merged = PRBadge.mergeStackMetadata(stack, #"""
        {"data":{"repository":{"p8500":{"number":8500,"state":"OPEN","title":"Queued PR","isDraft":false},
                                 "p8501":{"number":8501,"state":"MERGED","title":"Landed","isDraft":false}}}}
        """#)
        // A queued PR that graphql still calls OPEN stays queued; the landed one follows graphql.
        #expect(merged.branches[0].pr?.state == .queued)
        #expect(merged.branches[0].pr?.title == "Queued PR")
        #expect(merged.branches[0].pr?.isDraft == false)
        #expect(merged.branches[1].pr?.state == .merged)
        #expect(merged.branches[1].pr?.title == "Landed")

        // A graphql answer without the PRs changes nothing.
        let unchanged = PRBadge.mergeStackMetadata(stack, #"{"data":{"repository":{}}}"#)
        #expect(unchanged == stack)
        #expect(PRBadge.mergeStackMetadata(stack, "not json") == stack)
    }
}

/// getStatusColorClass, StatusIcon and getTooltipContent (PRLinkBadge.tsx), mapped to iOS theme
/// colors and SF Symbols.
struct PRBadgeAppearanceTests {
    private func status(_ over: [String: JSONValue] = [:]) -> PRBadgeStatus {
        var s = PRBadgeStatus(state: .open, mergeable: .mergeable, mergeStateStatus: "UNKNOWN",
                              title: "T", isDraft: false, headRefName: "a", baseRefName: "b",
                              hasPendingChecks: false, hasFailedChecks: false, mergeQueue: nil)
        if let state = over["state"]?.string { s.state = PRBadgeStatus.State(rawValue: state)! }
        if let mergeable = over["mergeable"]?.string { s.mergeable = PRBadgeStatus.Mergeable(rawValue: mergeable)! }
        if let mss = over["mergeStateStatus"]?.string { s.mergeStateStatus = mss }
        if let draft = over["isDraft"]?.bool { s.isDraft = draft }
        if let pending = over["hasPendingChecks"]?.bool { s.hasPendingChecks = pending }
        if let failed = over["hasFailedChecks"]?.bool { s.hasFailedChecks = failed }
        s.mergeQueue = over["queue"]?.object.map { PRBadgeStatus.MergeQueue(state: $0["state"]?.string ?? "QUEUED", position: $0["position"]?.int) }
        return s
    }

    @Test func colorsFollowTheWebMap() {
        #expect(PRBadge.color(for: status(["state": "MERGED"])) == .merged)
        #expect(PRBadge.color(for: status(["state": "CLOSED"])) == .danger)
        #expect(PRBadge.color(for: status(["isDraft": true])) == .muted)
        #expect(PRBadge.color(for: status(["mergeStateStatus": "DRAFT"])) == .muted)
        #expect(PRBadge.color(for: status(["queue": ["state": "QUEUED", "position": 0]])) == .warning)
        #expect(PRBadge.color(for: status(["mergeable": "CONFLICTING"])) == .danger)
        #expect(PRBadge.color(for: status(["mergeStateStatus": "DIRTY"])) == .danger)
        #expect(PRBadge.color(for: status(["mergeStateStatus": "CLEAN"])) == .success)
        #expect(PRBadge.color(for: status(["mergeStateStatus": "BEHIND"])) == .warning)
        #expect(PRBadge.color(for: status(["hasFailedChecks": true])) == .danger)
        #expect(PRBadge.color(for: status(["hasPendingChecks": true])) == .warning)
        // The rollup wins over UNSTABLE, which GitHub also marks for pending states.
        #expect(PRBadge.color(for: status(["mergeStateStatus": "UNSTABLE"])) == .danger)
        #expect(PRBadge.color(for: status(["mergeStateStatus": "UNSTABLE", "hasPendingChecks": true])) == .warning)
        #expect(PRBadge.color(for: status(["mergeStateStatus": "BLOCKED"])) == .warning)
        #expect(PRBadge.color(for: status(["mergeStateStatus": "HAS_HOOKS"])) == .warning)
        #expect(PRBadge.color(for: status()) == .muted)
    }

    @Test func symbolsFollowTheWebMap() {
        #expect(PRBadge.symbol(for: status(["state": "MERGED"])) == "checkmark")
        #expect(PRBadge.symbol(for: status(["state": "CLOSED"])) == "xmark")
        #expect(PRBadge.symbol(for: status(["isDraft": true])) == "arrow.triangle.pull")
        #expect(PRBadge.symbol(for: status(["queue": ["state": "QUEUED", "position": 0]])) == "rocket")
        #expect(PRBadge.symbol(for: status(["mergeable": "CONFLICTING"])) == "xmark")
        #expect(PRBadge.symbol(for: status(["mergeStateStatus": "DIRTY"])) == "xmark")
        #expect(PRBadge.symbol(for: status(["mergeStateStatus": "CLEAN"])) == "checkmark")
        #expect(PRBadge.symbol(for: status(["hasFailedChecks": true])) == "xmark")
        #expect(PRBadge.symbol(for: status(["hasPendingChecks": true])) == "circle.inset.filled")
        #expect(PRBadge.symbol(for: status(["mergeStateStatus": "BLOCKED"])) == "circle.inset.filled")
        #expect(PRBadge.symbol(for: status(["mergeStateStatus": "UNSTABLE"])) == "xmark")
        #expect(PRBadge.symbol(for: status()) == "arrow.triangle.pull")
    }

    @Test func anErroredProbeShowsTheAlertInDanger() {
        let entry = PRBadgeEntry(url: "https://github.com/coder/xum/pull/9", owner: "coder", repo: "xum",
                                 number: 9, status: nil, loading: false, error: "Failed to run gh CLI")
        #expect(PRBadge.appearance(for: entry).color == .danger)
        #expect(PRBadge.appearance(for: entry).glyph == "exclamationmark.circle")

        // The error also overrides a cached status (getStatusColorClass/StatusIcon): a PR that
        // looks healthy while its refresh failed would hide the failure.
        var stale = entry
        stale.status = status(["mergeStateStatus": "CLEAN"])
        #expect(PRBadge.appearance(for: stale).color == .danger)
        #expect(PRBadge.appearance(for: stale).glyph == "exclamationmark.circle")
        #expect(PRBadge.appearance(for: stale).description == "Error: Failed to run gh CLI")

        // Without an error the cached status shows as usual.
        stale.error = nil
        #expect(PRBadge.appearance(for: stale).color == .success)
    }

    @Test func theDescriptionLinesFollowTheWebTooltip() {
        func describe(_ over: [String: JSONValue] = [:]) -> String {
            var entry = PRBadgeEntry(url: "https://github.com/coder/xum/pull/9", owner: "coder", repo: "xum",
                                     number: 9, status: nil, loading: false, error: nil)
            entry.status = status(over)
            return PRBadge.description(for: entry)
        }
        #expect(describe(["mergeStateStatus": "CLEAN"]) == "T\nReady to merge\na → b")
        #expect(describe(["isDraft": true]) == "T\nDraft PR\na → b")
        #expect(describe(["state": "MERGED"]) == "T\nMerged\na → b")
        #expect(describe(["state": "CLOSED"]) == "T\nClosed\na → b")
        #expect(describe(["mergeable": "CONFLICTING"]) == "T\nHas merge conflicts\na → b")
        #expect(describe(["mergeStateStatus": "BEHIND"]) == "T\nBehind base branch\na → b")
        #expect(describe(["hasFailedChecks": true]) == "T\nChecks failing\na → b")
        #expect(describe(["hasPendingChecks": true]) == "T\nChecks pending\na → b")
        #expect(describe(["mergeStateStatus": "BLOCKED"]) == "T\nMerge blocked\na → b")
        #expect(describe(["queue": ["state": "QUEUED", "position": 1]]) == "T\nIn merge queue (position 2)\na → b")
        #expect(describe(["queue": ["state": "QUEUED"]]) == "T\nIn merge queue\na → b")
        #expect(describe() == "T\nOpen\na → b")

        // An error on a cached PR says what failed; without a status, the number stands alone.
        let errored = PRBadgeEntry(url: "https://github.com/coder/xum/pull/9", owner: "coder", repo: "xum",
                                   number: 9, status: nil, loading: false, error: "Failed to run gh CLI")
        #expect(PRBadge.description(for: errored) == "Error: Failed to run gh CLI")
        let bare = PRBadgeEntry(url: "https://github.com/coder/xum/pull/9", owner: "coder", repo: "xum",
                                number: 9, status: nil, loading: false, error: nil)
        #expect(PRBadge.description(for: bare) == "PR #9")
    }

    @Test func stackRowsFollowTheWebMap() {
        func branch(_ over: [String: JSONValue] = [:]) -> PRStackBranch {
            var pr: PRStackBranch.PR? = PRStackBranch.PR(number: 5, url: nil, state: .open, title: "T", isDraft: false)
            if over["noPR"]?.bool == true { pr = nil }
            if let state = over["state"]?.string { pr?.state = PRStackBranch.PR.State(rawValue: state)! }
            if let draft = over["isDraft"]?.bool { pr?.isDraft = draft }
            return PRStackBranch(branch: "mike/a", isCurrent: over["isCurrent"]?.bool ?? false,
                                 needsRebase: over["needsRebase"]?.bool ?? false, pr: pr)
        }
        #expect(PRBadge.stackRow(for: branch(["noPR": true])) == (PRBadge.Color.muted, "arrow.triangle.branch", "No pull request"))
        #expect(PRBadge.stackRow(for: branch(["state": "MERGED"])) == (PRBadge.Color.merged, "checkmark", "Merged"))
        #expect(PRBadge.stackRow(for: branch(["state": "CLOSED"])) == (PRBadge.Color.danger, "xmark", "Closed"))
        #expect(PRBadge.stackRow(for: branch(["isDraft": true])) == (PRBadge.Color.muted, "arrow.triangle.pull", "Draft"))
        #expect(PRBadge.stackRow(for: branch(["state": "QUEUED"])) == (PRBadge.Color.warning, "rocket", "Queued"))
        #expect(PRBadge.stackRow(for: branch(["needsRebase": true])) == (PRBadge.Color.warning, "exclamationmark.circle", "Needs rebase"))
        #expect(PRBadge.stackRow(for: branch()) == (PRBadge.Color.success, "arrow.triangle.pull", "Open"))
    }
}

@MainActor
struct PRBadgeStoreTests {
    /// One executeBash answer per probe, in call order.
    private final class Calls {
        var scripts: [String] = []
        var options: [JSONValue?] = []
        var answers: [String] = []   // output per call, "" = run failed (success false)
        var fail: Bool = false       // throw at the transport layer (gh missing)
        var runtimeFail = false     // throw at the transport layer (status route down)
        var runtimeStatus: String?   // workspace/getRuntimeStatuses answer (nil = unprobed)
        var runtimeProbes = 0
        var holdNext = false         // park the next executeBash call until `release()`
        private var held: CheckedContinuation<Void, Never>?

        func hold() async { await withCheckedContinuation { held = $0 } }
        var isHolding: Bool { held != nil }
        func release() { held?.resume(); held = nil }

        func reply(_ out: String) -> JSONValue {
            ["success": true, "data": ["success": true, "output": .string(out)]]
        }
        func refused() -> JSONValue { ["success": false, "data": ["success": false, "output": "", "error": "exit 1"]] }
    }

    private func store(_ calls: Calls, now: @escaping () -> Date = { Date() }) -> PRBadgeStore {
        let s = PRBadgeStore(workspaceId: "ws", call: { proc, body in
            if proc == "workspace/getRuntimeStatuses" {
                calls.runtimeProbes += 1
                if calls.runtimeFail { throw APIError.rejected("route down") }
                let status = calls.runtimeStatus.map { JSONValue.string($0) } ?? .null
                return ["ws": status]
            }
            calls.scripts.append(body?["script"]?.string ?? "")
            calls.options.append(body?["options"])
            if calls.holdNext { calls.holdNext = false; await calls.hold() }
            if calls.fail { throw APIError.rejected("gh: command not found") }
            let out = calls.answers.isEmpty ? "" : calls.answers.removeFirst()
            return out.isEmpty ? calls.refused() : calls.reply(out)
        })
        s.now = now
        return s
    }

    private let prJSON = """
    {"url":"https://github.com/coder/xum/pull/8605","state":"OPEN","mergeable":"MERGEABLE",
     "mergeStateStatus":"BLOCKED","title":"Add a badge","isDraft":false,
     "headRefName":"mike/ios-pr-badge","baseRefName":"main"}
    """
    private let queueJSON = #"{"data":{"repository":{"pullRequest":{"mergeQueueEntry":{"state":"QUEUED","position":0}}}}}"#

    @Test func aRefreshProbesThePRAndTheStackOnceInWebOrder() async {
        let calls = Calls()
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#]
        let s = store(calls)
        await s.refresh()
        // The PR probe first (with its merge-queue follow-up), the stack probe beside it.
        #expect(calls.scripts.count == 3)
        #expect(calls.scripts[0] == PRBadge.detectScript)
        #expect(calls.scripts[1] == PRBadge.mergeQueueScript(owner: "coder", repo: "xum", number: 8605))
        #expect(calls.scripts[2] == PRBadge.stackScript)
        // gh needs the repo root and a generous timeout, like the web's repoRootBashOptions.
        #expect(calls.options[0]?["cwdMode"]?.string == "repo-root")
        #expect(calls.options[0]?["timeout_secs"]?.int == 30)
        #expect(calls.options[2]?["timeout_secs"]?.int == 20)
        #expect(calls.options[1]?["timeout_secs"]?.int == 10)

        #expect(s.pr?.number == 8605)
        #expect(s.pr?.status?.mergeQueue?.state == "QUEUED")
        #expect(s.pr?.status?.mergeQueue?.position == 0)
        #expect(s.stack == nil)
    }

    @Test func ttlRulesKeepTheProbesQuiet() async {
        var t = Date(timeIntervalSince1970: 0)
        let calls = Calls()
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#, prJSON, queueJSON, prJSON, queueJSON, #"{"no_stack":true}"#]
        let s = store(calls) { t }

        await s.refresh()
        #expect(calls.scripts.count == 3)
        // A refresh right away re-probes nothing (PR TTL 5s, stack TTL 60s).
        t = t.addingTimeInterval(3)
        await s.refresh()
        #expect(calls.scripts.count == 3)
        // After the PR TTL the PR re-probes (with its merge-queue follow-up); the stack not yet.
        t = t.addingTimeInterval(3)
        await s.refresh()
        #expect(calls.scripts.count == 5)
        // After the stack's 60s both re-probe.
        t = t.addingTimeInterval(61)
        await s.refresh()
        #expect(calls.scripts.count == 8)
    }

    @Test func aFailedRunSetsAnErrorAndRetriesAfterTheWebDelay() async {
        var t = Date(timeIntervalSince1970: 0)
        let calls = Calls()
        calls.answers = ["", "", prJSON, queueJSON]
        let s = store(calls) { t }

        await s.refresh()
        #expect(s.pr == nil)
        #expect(s.stack == nil)
        #expect(s.lastError == "Failed to run gh CLI")
        // An errored PR probe skips the merge-queue follow-up; both probes ran once.
        #expect(calls.scripts == [PRBadge.detectScript, PRBadge.stackScript])

        // The error retry delay is 5s: within it a refresh probes nothing.
        t = t.addingTimeInterval(3)
        await s.refresh()
        #expect(calls.scripts.count == 2)

        // After it, the PR re-probes and wins.
        t = t.addingTimeInterval(3)
        await s.refresh()
        #expect(calls.scripts == [PRBadge.detectScript, PRBadge.stackScript, PRBadge.detectScript,
                                  PRBadge.mergeQueueScript(owner: "coder", repo: "xum", number: 8605)])
        #expect(s.pr?.number == 8605)
        #expect(s.lastError == nil)
    }

    @Test func aMissingGhThrowsAtTheTransportLayer() async {
        let calls = Calls()
        calls.fail = true
        let s = store(calls)
        await s.refresh()
        #expect(s.pr == nil)
        #expect(s.stack == nil)
        #expect(s.lastError == "Failed to run gh CLI")
    }

    @Test func malformedProbeOutputIsAnErrorNotACrash() async {
        let calls = Calls()
        calls.answers = ["gh: command not found", #"{"no_stack":true}"#]
        let s = store(calls)
        await s.refresh()
        #expect(s.pr == nil)
        #expect(s.lastError != nil)
    }

    @Test func aMergeQueueFailureKeepsTheStatus() async {
        let calls = Calls()
        calls.answers = [prJSON, "", #"{"no_stack":true}"#]
        let s = store(calls)
        await s.refresh()
        #expect(s.pr?.number == 8605)
        #expect(s.pr?.status?.mergeQueue == nil)
    }

    @Test func theStackBadgeGetsItsBranchesAndEnrichment() async {
        let stackJSON = #"""
        {"trunk":"main","branches":[
          {"name":"mike/a","isCurrent":true,"isMerged":false,"isQueued":false,"needsRebase":false,
           "pr":{"number":8500,"url":"https://github.com/coder/xum/pull/8500","state":"OPEN"}},
          {"name":"mike/b","isCurrent":false,"isMerged":false,"isQueued":false,"needsRebase":true,
           "pr":{"number":8501,"state":"OPEN"}}]}
        """#
        let enrichJSON = #"{"data":{"repository":{"p8501":{"number":8501,"state":"MERGED","title":"Landed","isDraft":false}}}}"#
        let calls = Calls()
        calls.answers = [#"{"no_pr":true}"#, stackJSON, enrichJSON]
        let s = store(calls)
        await s.refresh()
        #expect(s.pr == nil)
        #expect(s.stack?.branches.count == 2)
        #expect(s.stack?.branches[1].pr?.title == "Landed")
        #expect(s.stack?.branches[1].pr?.state == .merged)
        #expect(calls.scripts[1] == PRBadge.stackScript)
        #expect(calls.scripts[2].contains("p8500"))
        #expect(calls.scripts[2].contains("p8501"))

        // The stack TTL is 60s: a refresh inside it probes nothing.
        calls.answers = []
        await s.refresh()
        #expect(calls.scripts.count == 3)
    }

    @Test func aWarningBeforeEachAnswerHidesNothing() async {
        let stackJSON = #"""
        {"trunk":"main","branches":[
          {"name":"mike/a","isCurrent":true,"isMerged":false,"isQueued":false,"needsRebase":false,
           "pr":{"number":8500,"url":"https://github.com/coder/xum/pull/8500","state":"OPEN"}},
          {"name":"mike/b","isCurrent":false,"isMerged":false,"isQueued":false,"needsRebase":false,"pr":null}]}
        """#
        let calls = Calls()
        // A project's .xum/tool_env runs before every command and can print to its output.
        calls.answers = [prJSON, queueJSON, #"{"data":{"p0":{"pullRequest":{"title":"One","state":"MERGED"}}}}"#, stackJSON,
                         #"{"data":{"repository":{"p8500":{"number":8500,"state":"OPEN","title":"Bottom","isDraft":false}}}}"#]
            .map { "warning: bun is not the pinned version\n" + $0 }
        let s = store(calls)
        s.setLinked([linkA])
        await s.refresh()
        #expect(s.pr?.number == 8605)
        #expect(s.pr?.status?.mergeQueue?.position == 0)
        #expect(s.linked.first?.status?.title == "One")
        #expect(s.stack?.branches.first?.pr?.title == "Bottom")
    }

    @Test func overlappingRefreshesRunOneProbeRound() async {
        let calls = Calls()
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#]
        let s = store(calls)
        async let a: Bool = s.refresh()
        async let b: Bool = s.refresh()
        _ = await (a, b)
        #expect(calls.scripts.count == 3)
    }

    /// The workspace record's projected status-refresh inputs (the web's statusRefreshInputs.ts).
    private let inputs: [JSONValue?] = [
        .string("mike/a"), .string("/p/mux"), .string("mux"), .string("/p/mux/ws"), .null,
        ["type": "local"], .null, .null, .null, .null, .null, .null, .null,
    ]

    @Test func aCheckoutInputChangeReprobesDespiteTheTTL() async {
        var t = Date(timeIntervalSince1970: 0)
        let calls = Calls()
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#, prJSON, queueJSON, #"{"no_stack":true}"#]
        let s = store(calls) { t }

        await s.refresh()
        #expect(calls.scripts.count == 3)
        // Inside every TTL a plain refresh re-probes nothing.
        t = t.addingTimeInterval(3)
        await s.refresh()
        #expect(calls.scripts.count == 3)

        // A checkout change (here the workspace name) bypasses both TTLs in one round.
        await s.refreshIfNeeded(inputs: inputs)
        #expect(calls.scripts.count == 6)
        #expect(calls.scripts[3] == PRBadge.detectScript)
        #expect(calls.scripts[5] == PRBadge.stackScript)
        #expect(s.pr?.number == 8605)
    }

    @Test func anUnrelatedMetadataChangeProbesNothing() async {
        var t = Date(timeIntervalSince1970: 0)
        let calls = Calls()
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#]
        let s = store(calls) { t }

        // The first sync is a change and probes; it settles on success.
        await s.refreshIfNeeded(inputs: inputs)
        #expect(calls.scripts.count == 3)

        // The same projection afterwards — which is what a title, pin or model change produces —
        // probes nothing even inside every TTL.
        t = t.addingTimeInterval(1)
        await s.refreshIfNeeded(inputs: inputs)
        #expect(calls.scripts.count == 3)
    }

    @Test func aFailedCheckoutChangeRoundRetriesAtMostThreeTimes() async {
        let calls = Calls()
        calls.fail = true
        let s = store(calls)

        await s.refreshIfNeeded(inputs: inputs)
        // Three rounds, each probing the PR and the stack, then the mark clears.
        #expect(calls.scripts.filter { $0 == PRBadge.detectScript }.count == 3)
        #expect(calls.scripts.filter { $0 == PRBadge.stackScript }.count == 3)

        // No unrelated event retries the probe afterwards (the PR error retry delay holds).
        await s.refresh()
        #expect(calls.scripts.count == 6)
    }

    /// #8639: a checkout change (the workspace finishing its init) while the chat's round is in
    /// flight joins that round; the round settles nothing for the newer change, and the change
    /// must run its own round instead of spinning the main actor on the finished one.
    @Test(.timeLimit(.minutes(1))) func aCheckoutChangeDuringARoundRunsItsOwnRound() async {
        let calls = Calls()
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#, prJSON, queueJSON, #"{"no_stack":true}"#]
        calls.holdNext = true
        let s = store(calls)
        async let first: Bool = s.refresh()
        while !calls.isHolding { await Task.yield() }
        async let change: Void = s.refreshIfNeeded(inputs: inputs)
        for _ in 0..<10 { await Task.yield() }
        calls.release()
        _ = await (first, change)
        #expect(calls.scripts.filter { $0 == PRBadge.detectScript }.count == 2)
        #expect(calls.scripts.filter { $0 == PRBadge.stackScript }.count == 2)
        // The change settled: the same inputs again probe nothing.
        await s.refreshIfNeeded(inputs: inputs)
        #expect(calls.scripts.count == 6)
    }

    /// The web's canRunPassiveRuntimeCommand gate (PRStatusStore.refreshAll): a devcontainer whose
    /// runtime is not running gets no probe, because executeBash calls runtime.ensureReady() and
    /// would wake it; getRuntimeStatuses itself never wakes anything.
    @Test func aStoppedDevcontainerDefersItsProbesUntilTheRuntimeRuns() async {
        let calls = Calls()
        calls.runtimeStatus = "stopped"
        let s = store(calls)
        s.runtimeKind = .devcontainer

        await s.refresh()
        // One safe runtime probe, no executeBash, no badge fabricated.
        #expect(calls.runtimeProbes == 1)
        #expect(calls.scripts.isEmpty)
        #expect(s.pr == nil)
        #expect(s.stack == nil)

        // A checkout change defers too: no retry spin, no command.
        await s.refreshIfNeeded(inputs: inputs)
        #expect(calls.scripts.isEmpty)
        #expect(calls.runtimeProbes == 2)

        // The runtime started (the taskStatus trigger): the deferred round probes everything.
        calls.runtimeStatus = "running"
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#]
        await s.runtimeStatusMayHaveChanged()
        #expect(calls.scripts.count == 3)
        #expect(calls.scripts[0] == PRBadge.detectScript)
        #expect(s.pr?.number == 8605)
    }

    @Test func aFreshCacheSurvivesTheRuntimeTrigger() async {
        var t = Date(timeIntervalSince1970: 0)
        let calls = Calls()
        calls.runtimeStatus = "running"
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#]
        let s = store(calls) { t }
        s.runtimeKind = .devcontainer

        await s.refresh()
        #expect(calls.scripts.count == 3)
        // The trigger with a fresh cache (all TTLs alive) re-probes nothing.
        t = t.addingTimeInterval(1)
        await s.runtimeStatusMayHaveChanged()
        #expect(calls.scripts.count == 3)
        // With the PR TTL expired it re-probes the PR round (and the queue), not the stack.
        t = t.addingTimeInterval(5)
        calls.answers = [prJSON, queueJSON]
        await s.runtimeStatusMayHaveChanged()
        #expect(calls.scripts.count == 5)
    }

    @Test func nonDevcontainerRuntimesProbeWithoutARuntimeCheck() async {
        let calls = Calls()
        calls.runtimeStatus = "stopped"
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#]
        let s = store(calls)

        await s.refresh()
        // canRunPassiveRuntimeCommand returns true for every non-devcontainer runtime, so no
        // getRuntimeStatuses is needed and the probe runs.
        #expect(calls.runtimeProbes == 0)
        #expect(calls.scripts.count == 3)
        #expect(s.pr?.number == 8605)
    }

    /// A cached PR whose next probe answers noise keeps its status but shows the error (the web's
    /// detectWorkspacePR catch: error set, loading cleared), so the badge never looks healthy
    /// while its status could not be refreshed.
    @Test func aMalformedRefreshErrorLandsOnTheCachedPR() async {
        var t = Date(timeIntervalSince1970: 0)
        let cleanPRJSON = """
        {"url":"https://github.com/coder/xum/pull/8605","state":"OPEN","mergeable":"MERGEABLE",
         "mergeStateStatus":"CLEAN","title":"Add a badge","isDraft":false,
         "headRefName":"mike/ios-pr-badge","baseRefName":"main"}
        """
        let calls = Calls()
        calls.answers = [cleanPRJSON, queueJSON, #"{"no_stack":true}"#, "not json"]
        let s = store(calls) { t }

        await s.refresh()
        #expect(s.pr?.number == 8605)
        #expect(s.pr?.status?.mergeStateStatus == "CLEAN")
        // CLEAN in the merge queue is a warning (color(for:)); the error then overrides it.
        #expect(PRBadge.appearance(for: s.pr!).color == .warning)

        t = t.addingTimeInterval(6)   // past the PR TTL (5s); the stack TTL still holds
        await s.refresh()
        #expect(s.pr?.number == 8605)
        #expect(s.pr?.status?.mergeStateStatus == "CLEAN")
        #expect(s.pr?.loading == false)
        #expect(s.pr?.error == "Failed to parse gh CLI output")
        #expect(s.lastError == "Failed to parse gh CLI output")
        let look = PRBadge.appearance(for: s.pr!)
        #expect(look.color == .danger)
        #expect(look.glyph == "exclamationmark.circle")
        #expect(look.description == "Error: Failed to parse gh CLI output")
    }

    @Test func anInvalidURLClearsTheCachedPRAndReportsTheError() async {
        var t = Date(timeIntervalSince1970: 0)
        let cleanPRJSON = """
        {"url":"https://github.com/coder/xum/pull/8605","state":"OPEN","mergeable":"MERGEABLE",
         "mergeStateStatus":"CLEAN","title":"Add a badge","isDraft":false,
         "headRefName":"mike/ios-pr-badge","baseRefName":"main"}
        """
        let calls = Calls()
        calls.answers = [cleanPRJSON, queueJSON, #"{"no_stack":true}"#,
                         #"{"url":"https://gitlab.com/a/b/-/merge_requests/3"}"#]
        let s = store(calls) { t }

        await s.refresh()
        #expect(s.pr?.number == 8605)

        t = t.addingTimeInterval(6)
        await s.refresh()
        // The web drops the entry (prLink: null, status with it) and keeps the retry delay.
        #expect(s.pr == nil)
        #expect(s.lastError == "Invalid PR URL from gh CLI")
    }

    /// The runtime gate fails closed: when the status route throws, the cached "running" must
    /// not authorize executeBash on a container that may have stopped meanwhile; the round
    /// defers exactly as it does for a stopped runtime.
    @Test func aFailedRuntimeStatusCheckGatesARunningDevcontainer() async {
        var t = Date(timeIntervalSince1970: 0)
        let calls = Calls()
        calls.runtimeStatus = "running"
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#, prJSON, queueJSON]
        let s = store(calls) { t }
        s.runtimeKind = .devcontainer

        await s.refresh()
        #expect(calls.scripts.count == 3)
        #expect(s.pr?.number == 8605)

        // The status route goes down while the PR TTL has expired: no command runs.
        t = t.addingTimeInterval(6)
        calls.runtimeFail = true
        await s.refresh()
        #expect(calls.runtimeProbes == 2)
        #expect(calls.scripts.count == 3)
        #expect(s.pr?.number == 8605)   // cached badge stays as it is

        // The route recovers: the next round probes again (no poisoned state).
        calls.runtimeFail = false
        await s.refresh()
        #expect(calls.runtimeProbes == 3)
        #expect(calls.scripts.count == 5)
        #expect(s.pr?.number == 8605)
    }

    @Test func aNullRuntimeStatusClearsARunningGate() async {
        var t = Date(timeIntervalSince1970: 0)
        let calls = Calls()
        calls.runtimeStatus = "running"
        calls.answers = [prJSON, queueJSON, #"{"no_stack":true}"#]
        let s = store(calls) { t }
        s.runtimeKind = .devcontainer

        await s.refresh()
        #expect(calls.scripts.count == 3)

        // The route answers null for this workspace while the PR TTL has expired: a null entry
        // (the web's `?? "unknown"`) is not-running, and the cached stale "running" must not
        // authorize the probes.
        t = t.addingTimeInterval(6)
        calls.runtimeStatus = nil
        calls.answers = [prJSON, queueJSON]
        await s.refresh()
        #expect(calls.runtimeProbes == 2)
        #expect(calls.scripts.count == 3)

        // A real answer re-opens the gate.
        calls.runtimeStatus = "running"
        await s.refresh()
        #expect(calls.runtimeProbes == 3)
        #expect(calls.scripts.count == 5)
    }

    // MARK: - Pull requests the agent linked

    private let linkA = "https://github.com/coder/xum/pull/1"
    private let linkB = "https://github.com/coder/xum/pull/2"

    @Test func aLinkShowsWithItsStatusWhenTheBranchHasNoPR() async {
        let calls = Calls()
        calls.answers = [#"{"no_pr":true}"#, #"{"data":{"p0":{"pullRequest":{"title":"One","state":"MERGED"}},"p1":{"pullRequest":null}}}"#,
                         #"{"no_stack":true}"#]
        let s = store(calls)
        s.setLinked([linkA, "https://example.com/not-a-pr", linkB])
        // Listed at once, before gh answers.
        #expect(s.all.map(\.number) == [1, 2])

        await s.refresh()
        #expect(s.all[0].status?.state == .merged)
        #expect(s.all[0].status?.title == "One")
        // One gh cannot read fails alone.
        #expect(s.all[0].error == nil)
        #expect(s.all[1].error != nil)
    }

    @Test func aFailedRefreshKeepsTheLinkedStatus() async {
        var t = Date(timeIntervalSince1970: 0)
        let calls = Calls()
        calls.answers = [#"{"no_pr":true}"#, #"{"data":{"p0":{"pullRequest":{"title":"One","state":"OPEN"}}}}"#,
                         #"{"no_stack":true}"#, #"{"no_pr":true}"#, ""]
        let s = store(calls) { t }
        s.setLinked([linkA])
        await s.refresh()
        t = t.addingTimeInterval(6)
        await s.refresh()
        #expect(s.all.first?.status?.title == "One")
        #expect(s.all.first?.error != nil)
    }

    @Test func aLinkThatArrivesDuringARoundGetsItsStatus() async {
        let calls = Calls()
        calls.answers = [#"{"no_pr":true}"#, #"{"data":{"p0":{"pullRequest":{"title":"One","state":"OPEN"}}}}"#,
                         #"{"no_stack":true}"#,
                         #"{"data":{"p0":{"pullRequest":{"title":"One","state":"OPEN"}},"p1":{"pullRequest":{"title":"Two","state":"OPEN"}}}}"#]
        let s = store(calls)
        s.setLinked([linkA])
        calls.holdNext = true
        let round = Task { await s.refresh() }
        while !calls.isHolding { await Task.yield() }
        calls.holdNext = false
        let first = calls.scripts.count
        calls.release()
        // The PR probe is done once the link probe starts, with only the first link.
        while calls.scripts.count == first { await Task.yield() }
        s.setLinked([linkA, linkB])
        await s.refresh()
        await round.value
        #expect(s.all.map { $0.status?.title } == ["One", "Two"])
    }

    @Test func theBranchPRComesFirstAndOnce() async {
        let calls = Calls()
        calls.answers = [prJSON, queueJSON, #"{"data":{}}"#, #"{"no_stack":true}"#]
        let s = store(calls)
        s.setLinked([linkA])
        await s.refresh()
        #expect(s.all.map(\.number) == [8605, 1])
        s.setLinked([linkA, "https://github.com/Coder/xum/pull/8605"])
        #expect(s.all.map(\.number) == [1, 8605])
        // The link to the branch's own PR keeps the status already shown.
        #expect(s.all[1].status != nil)
        s.setLinked([])
        #expect(s.all.map(\.number) == [8605])
    }
}

struct PRBadgeFoldTests {
    @Test func aWideBarKeepsTheStackBesideTheControls() {
        let fold = ChatTopBarFolding.fold(forRoom: 330, hasStackBadge: true)
        #expect(fold.showsStackBadge)
        #expect(fold.showsBell && fold.showsInfo && fold.showsTitle)
    }

    @Test(arguments: [266, 213])
    func onTheDuoCoverTheStackFoldsBeforeControls(room: CGFloat) {
        let fold = ChatTopBarFolding.fold(forRoom: room, hasStackBadge: true)
        #expect(!fold.showsStackBadge)
        #expect(fold == ChatTopBarFolding.fold(forRoom: room))
    }
}

/// Which workspace metadata changes re-probe the badge (the web's statusRefreshInputs.ts): a
/// checkout-affecting field is an input; a title, pin or model choice must not be.
struct PRBadgeStatusRefreshInputTests {
    private func workspace(_ json: String) -> Workspace {
        let parsed = JSONValue.parse(Data(json.utf8))!
        return Workspace(json: parsed)!
    }

    private let base = #"{"id":"ws","name":"mike/a","projectName":"mux","projectPath":"/p/mux","runtimeConfig":{"type":"local"},"namedWorkspacePath":"/p/mux/ws"}"#

    @Test func checkoutFieldChangesAreInputs() {
        let w = workspace(base)
        // The name (and any path the checkout resolves from) is an input.
        #expect(w.statusRefreshInputs != workspace(#"{"id":"ws","name":"mike/b","projectName":"mux","projectPath":"/p/mux","runtimeConfig":{"type":"local"},"namedWorkspacePath":"/p/mux/ws"}"#).statusRefreshInputs)
        // The runtime record as a whole is an input: a location change re-probes.
        #expect(w.statusRefreshInputs != workspace(#"{"id":"ws","name":"mike/a","projectName":"mux","projectPath":"/p/mux","runtimeConfig":{"type":"local","url":"https://coder.example"},"namedWorkspacePath":"/p/mux/ws"}"#).statusRefreshInputs)
        // Lifecycle states gate whether a probe can run at all, so they are inputs.
        #expect(w.statusRefreshInputs != workspace(#"{"id":"ws","name":"mike/a","projectName":"mux","projectPath":"/p/mux","runtimeConfig":{"type":"local"},"namedWorkspacePath":"/p/mux/ws","isInitializing":true}"#).statusRefreshInputs)
        #expect(w.statusRefreshInputs != workspace(#"{"id":"ws","name":"mike/a","projectName":"mux","projectPath":"/p/mux","runtimeConfig":{"type":"local"},"namedWorkspacePath":"/p/mux/ws","archivedAt":"2026-01-01T00:00:00Z"}"#).statusRefreshInputs)
    }

    @Test func unrelatedMetadataIsNotAnInput() {
        let w = workspace(base)
        #expect(w.statusRefreshInputs == workspace(#"{"id":"ws","name":"mike/a","title":"A chat","projectName":"mux","projectPath":"/p/mux","runtimeConfig":{"type":"local"},"namedWorkspacePath":"/p/mux/ws"}"#).statusRefreshInputs)
        #expect(w.statusRefreshInputs == workspace(#"{"id":"ws","name":"mike/a","projectName":"mux","projectPath":"/p/mux","runtimeConfig":{"type":"local"},"namedWorkspacePath":"/p/mux/ws","pinnedAt":"2026-01-01T00:00:00Z","lastModel":"opus"}"#).statusRefreshInputs)
    }
}