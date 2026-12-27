import Foundation
import Observation

/// The workspace PR badge (issue #8605), ported from the web's PRStatusStore.ts and
/// PRLinkBadge.tsx: one `workspace/executeBash` probe per workspace detects the branch's PR
/// (`gh pr view` for the branch, then the tracked merge ref, then the commit SHA), a second one
/// its `gh stack`, and the same refresh rules (TTLs, error retries, merge-queue enrichment)
/// apply. The badge lives only in an open chat's top bar, so probes run when that chat is
/// shown, never as a loop over the workspace list.
nonisolated enum PRBadge {
    /// What a `gh pr view` answer decodes to.
    enum Detection: Equatable {
        case noPR
        case pr(PRBadgeEntry)
        /// A URL that is not a GitHub PR URL (the web's "Invalid PR URL from gh CLI").
        case invalidURL
        /// Output that is not JSON at all (gh missing, or any other noise).
        case malformed
    }

    struct CheckRollup: Equatable {
        var pending: Bool
        var failed: Bool
    }

    /// The probe order the web pins in DETECT_PR_SCRIPT, kept verbatim.
    static let detectScript = """
    fields='number,url,state,mergeable,mergeStateStatus,title,isDraft,headRefName,baseRefName,statusCheckRollup'
    if out=$(gh pr view --json "$fields" 2>/dev/null); then printf '%s\\n' "$out"; exit 0; fi
    branch=$(git branch --show-current 2>/dev/null)
    merge_ref=$(git config "branch.$branch.merge" 2>/dev/null)
    merge_ref=${merge_ref#refs/heads/}
    # The tracked merge ref covers local branches tracking a differently named remote branch.
    if [ -n "$merge_ref" ] && [ "$merge_ref" != "$branch" ]; then
      if out=$(gh pr view "$merge_ref" --json "$fields" 2>/dev/null); then printf '%s\\n' "$out"; exit 0; fi
    fi
    sha=$(git rev-parse HEAD 2>/dev/null)
    if [ -n "$sha" ]; then
      # The SHA lookup is the only fallback with zero local hints after a differently named refspec push.
      # Open-only avoids matching the merged PR that introduced an ancestor of a fresh workspace HEAD.
      num=$(gh api "repos/{owner}/{repo}/commits/$sha/pulls" --jq '[.[] | select(.state == "open")][0].number' 2>/dev/null)
      if [ -n "$num" ] && [ "$num" != "null" ]; then
        if out=$(gh pr view "$num" --json "$fields" 2>/dev/null); then printf '%s\\n' "$out"; exit 0; fi
      fi
    fi
    echo '{"no_pr":true}'
    """

    static let stackScript = #"gh stack view --json 2>/dev/null || echo '{"no_stack":true}'"#

    /// The merge queue query is not in `gh pr view --json` (PRStatusStore.ts MERGE_QUEUE_QUERY).
    private static let mergeQueueQuery =
        "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){mergeQueueEntry{state position}}}}"

    static func mergeQueueScript(owner: String, repo: String, number: Int) -> String {
        ["gh api graphql", "-f query='\(mergeQueueQuery)'", "-f owner='\(owner)'", "-f repo='\(repo)'",
         "-F number=\(number)", "2>/dev/null"].joined(separator: " ")
    }

    /// The stack enrichment asks every stack PR's title/state/draft in one graphql call.
    static func stackEnrichScript(owner: String, repo: String, numbers: [Int]) -> String? {
        let unique = Array(Set(numbers)).sorted()
        guard !unique.isEmpty else { return nil }
        let fields = unique.map { "p\($0):pullRequest(number:\($0)){number title state isDraft}" }.joined(separator: " ")
        let query = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){\(fields)}}"
        return ["gh api graphql", "-f query='\(query)'", "-f owner='\(owner)'", "-f name='\(repo)'",
                "2>/dev/null"].joined(separator: " ")
    }

    /// parseGitHubPRUrl.
    static func parseGitHubPRURL(_ url: String) -> (owner: String, repo: String, number: Int)? {
        guard let m = url.firstMatch(of: /^https?:\/\/github\.com\/([^\/]+)\/([^\/]+)\/pull\/(\d+)/) else { return nil }
        guard let n = Int(m.3) else { return nil }
        return (String(m.1), String(m.2), n)
    }

    /// parseCommandJson: the JSON object a workspace command printed. The output can start with
    /// other text, such as a warning from the project's `.xum/tool_env`.
    private static func commandJSON(_ output: String) -> JSONValue? {
        guard let start = output.firstMatch(of: /^\{/.anchorsMatchLineEndings())?.range.lowerBound else { return nil }
        return JSONValue.parse(Data(output[start...].utf8))
    }

    static func parsePRView(_ output: String) -> Detection {
        guard let json = commandJSON(output) else { return .malformed }
        if json["no_pr"] != nil { return .noPR }
        guard let url = json["url"]?.string else { return .malformed }
        guard let base = parseGitHubPRURL(url) else { return .invalidURL }
        let rollup = summarizeCheckRollup(json["statusCheckRollup"])
        let status = PRBadgeStatus(
            state: json["state"]?.string.flatMap(PRBadgeStatus.State.init(rawValue:)) ?? .open,
            mergeable: json["mergeable"]?.string.flatMap(PRBadgeStatus.Mergeable.init(rawValue:)) ?? .unknown,
            mergeStateStatus: json["mergeStateStatus"]?.string ?? "UNKNOWN",
            title: json["title"]?.string ?? "",
            isDraft: json["isDraft"]?.bool ?? false,
            headRefName: json["headRefName"]?.string ?? "",
            baseRefName: json["baseRefName"]?.string ?? "",
            hasPendingChecks: rollup.pending,
            hasFailedChecks: rollup.failed,
            mergeQueue: nil
        )
        return .pr(PRBadgeEntry(url: url, owner: base.owner, repo: base.repo, number: base.number,
                                status: status, loading: false, error: nil))
    }

    /// summarizeStatusCheckRollup.
    static func summarizeCheckRollup(_ raw: JSONValue?) -> CheckRollup {
        var rollup = CheckRollup(pending: false, failed: false)
        guard let items = raw?.array else { return rollup }
        for item in items {
            if let status = item["status"]?.string, status != "COMPLETED" {
                rollup.pending = true
            }
            // A null conclusion is a pending check, exactly like a missing one
            // (the web's `conclusion == null`).
            guard let conclusion = item["conclusion"], !conclusion.isNull else {
                rollup.pending = true
                continue
            }
            if let conclusion = conclusion.string {
                switch conclusion.uppercased() {
                case "FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE":
                    rollup.failed = true
                default: break
                }
            }
        }
        return rollup
    }

    /// parseMergeQueueEntry. A PR outside the queue answers `"mergeQueueEntry": null`; only a real
    /// object carries queue state, so null (a missing entry, JSONValue.null) is no queue.
    static func parseMergeQueue(_ output: String) -> PRBadgeStatus.MergeQueue? {
        guard let json = commandJSON(output),
              let entry = json["data"]?["repository"]?["pullRequest"]?["mergeQueueEntry"],
              entry.object != nil else { return nil }
        let position = entry["position"]?.double.flatMap { $0.rounded() == $0 && $0 >= 0 ? Int($0) : nil }
        return PRBadgeStatus.MergeQueue(state: entry["state"]?.string ?? "QUEUED", position: position)
    }

    /// parseStackViewOutput. The web only answers no_stack on the literal `no_stack === true`;
    /// anything else (missing, null, false) parses as a stack, gated by trunk/branches.
    static func parseStackView(_ output: String) -> PRStackInfo? {
        guard let json = commandJSON(output),
              json["no_stack"]?.bool != true,
              let trunk = json["trunk"]?.string,
              let rawBranches = json["branches"]?.array, rawBranches.count >= 2 else { return nil }
        var branches: [PRStackBranch] = []
        for raw in rawBranches {
            guard let name = raw["name"]?.string,
                  let isCurrent = raw["isCurrent"]?.bool,
                  let isMerged = raw["isMerged"]?.bool,
                  let isQueued = raw["isQueued"]?.bool,
                  let needsRebase = raw["needsRebase"]?.bool else { return nil }
            var pr: PRStackBranch.PR?
            // An explicit `"pr": null` marks an unpublished branch (branchRecord.pr != null on the
            // web): the branch stays in the stack, without a PR row.
            if let rawPR = raw["pr"], rawPR.object != nil {
                guard let number = rawPR["number"]?.int, number > 0,
                      let rawState = rawPR["state"]?.string.flatMap(PRStackBranch.PR.State.init(rawValue:)) else { return nil }
                let state: PRStackBranch.PR.State = isMerged ? .merged : isQueued ? .queued : rawState
                pr = PRStackBranch.PR(number: number, url: rawPR["url"]?.string, state: state,
                                      title: nil, isDraft: nil)
            }
            branches.append(PRStackBranch(branch: name, isCurrent: isCurrent, needsRebase: needsRebase, pr: pr))
        }
        return PRStackInfo(trunk: trunk, branches: branches)
    }

    /// mergeStackPullRequestMetadata over a graphql enrichment answer.
    static func mergeStackMetadata(_ stack: PRStackInfo, _ output: String) -> PRStackInfo {
        guard let json = commandJSON(output),
              let repository = json["data"]?["repository"]?.object else { return stack }
        var branches = stack.branches
        for i in branches.indices {
            guard let pr = branches[i].pr,
                  let raw = repository["p\(pr.number)"],
                  raw["number"]?.int == pr.number else { continue }
            let graphqlState = raw["state"]?.string
            let state: PRStackBranch.PR.State
            if pr.state == .queued, graphqlState == "OPEN" {
                state = .queued
            } else if let graphqlState, let parsed = PRStackBranch.PR.State(rawValue: graphqlState) {
                state = parsed
            } else {
                state = pr.state
            }
            branches[i].pr = PRStackBranch.PR(
                number: pr.number, url: pr.url, state: state,
                title: raw["title"]?.string ?? pr.title,
                isDraft: raw["isDraft"]?.bool ?? pr.isDraft
            )
        }
        return PRStackInfo(trunk: stack.trunk, branches: branches)
    }

    // MARK: - Pull requests the agent linked to the chat (linkedPullRequests.ts)

    private static let linkedFields = "title state isDraft mergeable mergeStateStatus headRefName baseRefName "
        + "mergeQueueEntry{state position} commits(last:1){nodes{commit{statusCheckRollup{state}}}}"

    /// linkedPRsFromUrls: keeps the known status of the links that stay.
    static func linkedEntries(_ urls: [String], known: [PRBadgeEntry]) -> [PRBadgeEntry] {
        urls.compactMap { url in
            if let existing = known.first(where: { $0.url == url }) { return existing }
            guard let ref = parseGitHubPRURL(url) else { return nil }
            return PRBadgeEntry(url: url, owner: ref.owner, repo: ref.repo, number: ref.number,
                                status: nil, loading: true, error: nil)
        }
    }

    /// One request for every link. gh exits nonzero when any pull request is missing but still
    /// prints the others, hence `|| true`.
    static func linkedStatusScript(_ links: [PRBadgeEntry]) -> String {
        let fields = links.enumerated().map { i, link in
            "p\(i):repository(owner:\"\(link.owner)\",name:\"\(link.repo)\"){pullRequest(number:\(link.number)){\(linkedFields)}}"
        }
        return "gh api graphql -f query='query{\(fields.joined(separator: " "))}' 2>/dev/null || true"
    }

    /// parseLinkedPRsAnswer: nil unless GitHub answered (gh can also print an error).
    static func parseLinkedAnswer(_ output: String?) -> JSONValue? {
        let data = output.flatMap(commandJSON)?["data"]
        return data?.object == nil ? nil : data
    }

    /// withFetchedStatuses: without an answer each link keeps its last known status and reports
    /// the failure.
    static func linkedEntries(_ links: [PRBadgeEntry], answer data: JSONValue?) -> [PRBadgeEntry] {
        links.enumerated().map { i, link in
            var link = link
            link.loading = false
            guard let data else {
                link.error = "Failed to run gh CLI"
                return link
            }
            guard let raw = data["p\(i)"]?["pullRequest"], raw.object != nil else {
                link.error = "Pull request not found, or gh has no access to it"
                return link
            }
            let checks = raw["commits"]?["nodes"]?.array?.first?["commit"]?["statusCheckRollup"]?["state"]?.string
            let queue = raw["mergeQueueEntry"].flatMap { $0.object == nil ? nil : $0 }
            link.error = nil
            link.status = PRBadgeStatus(
                state: raw["state"]?.string.flatMap(PRBadgeStatus.State.init(rawValue:)) ?? .open,
                mergeable: raw["mergeable"]?.string.flatMap(PRBadgeStatus.Mergeable.init(rawValue:)) ?? .unknown,
                mergeStateStatus: raw["mergeStateStatus"]?.string ?? "UNKNOWN",
                title: raw["title"]?.string ?? "",
                isDraft: raw["isDraft"]?.bool ?? false,
                headRefName: raw["headRefName"]?.string ?? "",
                baseRefName: raw["baseRefName"]?.string ?? "",
                hasPendingChecks: checks == "PENDING" || checks == "EXPECTED",
                hasFailedChecks: checks == "FAILURE" || checks == "ERROR",
                mergeQueue: queue.map { .init(state: $0["state"]?.string ?? "QUEUED", position: $0["position"]?.int) }
            )
            return link
        }
    }

    // MARK: - Appearance (PRLinkBadge's getStatusColorClass, StatusIcon, getTooltipContent)

    /// The color vocabulary of a PR state, mapped to theme colors in the badge views.
    enum Color: Equatable, Sendable {
        /// The web's purple-500 (a merged PR), `gitMergedBright` here.
        case merged
        case danger
        case muted
        case success
        case warning
    }

    /// getStatusColorClass. The rollup wins over UNSTABLE, which GitHub also marks for pending
    /// states; a queued PR is a warning until it leaves the queue.
    static func color(for status: PRBadgeStatus) -> Color {
        if status.state == .merged { return .merged }
        if status.state == .closed { return .danger }
        if status.isDraft || status.mergeStateStatus == "DRAFT" { return .muted }
        if status.mergeQueue != nil { return .warning }
        if status.mergeable == .conflicting || status.mergeStateStatus == "DIRTY" { return .danger }
        if status.mergeStateStatus == "CLEAN" { return .success }
        if status.mergeStateStatus == "BEHIND" { return .warning }
        if status.hasFailedChecks { return .danger }
        if status.hasPendingChecks { return .warning }
        if status.mergeStateStatus == "UNSTABLE" { return .danger }
        if status.mergeStateStatus == "BLOCKED" || status.mergeStateStatus == "HAS_HOOKS" { return .warning }
        return .muted
    }

    /// StatusIcon, as SF Symbol names.
    static func symbol(for status: PRBadgeStatus) -> String {
        switch status.state {
        case .merged: return "checkmark"
        case .closed: return "xmark"
        case .open: break
        }
        if status.isDraft || status.mergeStateStatus == "DRAFT" { return "arrow.triangle.pull" }
        if status.mergeQueue != nil { return "rocket" }
        if status.mergeable == .conflicting || status.mergeStateStatus == "DIRTY" { return "xmark" }
        if status.mergeStateStatus == "CLEAN" { return "checkmark" }
        if status.hasFailedChecks { return "xmark" }
        if status.hasPendingChecks || status.mergeStateStatus == "BLOCKED" { return "circle.inset.filled" }
        if status.mergeStateStatus == "UNSTABLE" { return "xmark" }
        return "arrow.triangle.pull"
    }

    /// getBranchStatusDisplay (PRStackBadge.tsx) for a stack menu row.
    static func stackRow(for branch: PRStackBranch) -> (color: Color, symbol: String, label: String) {
        guard let pr = branch.pr else { return (.muted, "arrow.triangle.branch", "No pull request") }
        switch pr.state {
        case .merged: return (.merged, "checkmark", "Merged")
        case .closed: return (.danger, "xmark", "Closed")
        case .open, .queued:
            if pr.isDraft == true { return (.muted, "arrow.triangle.pull", "Draft") }
            if pr.state == .queued { return (.warning, "rocket", "Queued") }
            if branch.needsRebase { return (.warning, "exclamationmark.circle", "Needs rebase") }
            return (.success, "arrow.triangle.pull", "Open")
        }
    }

    /// getTooltipContent: the lines the web shows in the tooltip, joined for accessibility.
    static func description(for entry: PRBadgeEntry) -> String {
        if entry.loading && entry.status == nil { return "Loading PR status..." }
        if let error = entry.error { return "Error: \(error)" }
        guard let status = entry.status else { return "PR #\(entry.number)" }
        return [status.title.isEmpty ? "PR #\(entry.number)" : status.title, statusLabel(for: status),
                "\(status.headRefName) → \(status.baseRefName)"].joined(separator: "\n")
    }

    /// getStatusLabel: the state in words.
    static func statusLabel(for status: PRBadgeStatus) -> String {
        if status.isDraft { return "Draft PR" }
        if let queue = status.mergeQueue {
            return queue.position.map { "In merge queue (position \($0 + 1))" } ?? "In merge queue"
        }
        switch status.state {
        case .merged: return "Merged"
        case .closed: return "Closed"
        case .open: break
        }
        if status.mergeable == .conflicting || status.mergeStateStatus == "DIRTY" { return "Has merge conflicts" }
        if status.mergeStateStatus == "BEHIND" { return "Behind base branch" }
        if status.mergeStateStatus == "CLEAN" { return "Ready to merge" }
        if status.hasFailedChecks { return "Checks failing" }
        if status.hasPendingChecks { return "Checks pending" }
        if status.mergeStateStatus == "UNSTABLE" { return "Checks failing" }
        if status.mergeStateStatus == "BLOCKED" || status.mergeStateStatus == "HAS_HOOKS" { return "Merge blocked" }
        return "Open"
    }

    /// The badge's look for a detected PR: the state color, glyph and description. A refresh error
    /// overrides the cached status's color and glyph (PRLinkBadge's getStatusColorClass/StatusIcon):
    /// an apparently healthy PR whose status could not be refreshed would hide the failure.
    static func appearance(for entry: PRBadgeEntry) -> (color: Color, glyph: String, description: String) {
        if let error = entry.error {
            return (.danger, "exclamationmark.circle", "Error: \(error)")
        }
        guard let status = entry.status else { return (.muted, "arrow.triangle.pull", "PR #\(entry.number)") }
        return (color(for: status), symbol(for: status), description(for: entry))
    }
}

/// One PR of the workspace branch, as the web's GitHubPRLinkWithStatus carries it.
nonisolated struct PRBadgeEntry: Equatable, Sendable {
    var url: String
    var owner: String
    var repo: String
    var number: Int
    var status: PRBadgeStatus?
    var loading: Bool
    var error: String?

    /// GitHub owner and repo names are case-insensitive.
    func isSamePR(as other: PRBadgeEntry) -> Bool {
        number == other.number && owner.lowercased() == other.owner.lowercased()
            && repo.lowercased() == other.repo.lowercased()
    }
}

/// PRStatus fields (links.ts GitHubPRStatus), decoded leniently like the web reads the payload.
nonisolated struct PRBadgeStatus: Equatable, Sendable {
    enum State: String, Sendable { case open = "OPEN"; case closed = "CLOSED"; case merged = "MERGED" }
    enum Mergeable: String, Sendable { case mergeable = "MERGEABLE"; case conflicting = "CONFLICTING"; case unknown = "UNKNOWN" }

    struct MergeQueue: Equatable, Sendable {
        var state: String
        var position: Int?
    }

    var state: State
    var mergeable: Mergeable
    /// GitHub merge box state: CLEAN, BLOCKED, BEHIND, DIRTY, UNSTABLE, HAS_HOOKS, DRAFT, UNKNOWN.
    var mergeStateStatus: String
    var title: String
    var isDraft: Bool
    var headRefName: String
    var baseRefName: String
    var hasPendingChecks: Bool
    var hasFailedChecks: Bool
    var mergeQueue: MergeQueue?
}

/// WorkspaceStackBranch.
nonisolated struct PRStackBranch: Equatable, Sendable {
    struct PR: Equatable, Sendable {
        enum State: String, Sendable { case open = "OPEN"; case merged = "MERGED"; case queued = "QUEUED"; case closed = "CLOSED" }
        var number: Int
        var url: String?
        var state: State
        var title: String?
        var isDraft: Bool?
    }

    var branch: String
    var isCurrent: Bool
    var needsRebase: Bool
    var pr: PR?
}

/// WorkspaceStackInfo.
nonisolated struct PRStackInfo: Equatable, Sendable {
    var trunk: String
    var branches: [PRStackBranch]
}

/// One open chat's PR badge state (PRStatusStore.ts). Probes are serial per store, run through
/// `workspace/executeBash` at the repo root, and refreshes are TTL-gated like the web's.
@MainActor
@Observable
final class PRBadgeStore {

    /// PR status TTL (STATUS_CACHE_TTL_MS), the error retry delay, the stack TTL, and the
    /// executeBash timeouts the web hands repoRootBashOptions.
    static let prTTL: TimeInterval = 5
    static let errorRetryDelay: TimeInterval = 5
    static let stackTTL: TimeInterval = 60
    static let prTimeout: Double = 30
    static let stackTimeout: Double = 20
    static let queueTimeout: Double = 10
    /// A checkout change retries a failed probe round at most this often
    /// (MAX_METADATA_CHANGE_PROBE_ATTEMPTS); no unrelated metadata event may retry it.
    static let maxCheckoutChangeProbes = 3

    let workspaceId: String
    /// The workspace's runtime kind (the web's metadata.runtimeConfig, set by the chat that owns
    /// this store when its metadata arrives or its runtime changes).
    @ObservationIgnored var runtimeKind: RuntimeKind = .local
    /// The workspace's `workspace/getRuntimeStatuses` answer for this workspace ("running",
    /// "stopped", ...), nil while unknown. The route probes Docker labels only and never wakes a
    /// container, so probing it is always passive.
    @ObservationIgnored private var runtimeStatus: String?
    /// The detected PR, or nil while unknown / without one / on a first failed probe.
    private(set) var pr: PRBadgeEntry?
    /// The pull requests the agent linked to this chat.
    private(set) var linked: [PRBadgeEntry] = []
    /// mergePullRequests: the links, plus the checked-out branch's own when it is not one of them.
    /// A link to the branch's own keeps the status the badge already shows.
    var all: [PRBadgeEntry] {
        guard let pr else { return linked }
        guard linked.contains(where: { $0.isSamePR(as: pr) }) else { return [pr] + linked }
        let known = pr.status != nil && pr.error == nil
        return linked.map { known && $0.isSamePR(as: pr) ? pr : $0 }
    }
    private(set) var stack: PRStackInfo?
    /// Why the last PR probe failed ("Failed to run gh CLI", ...). Retried after 5s.
    private(set) var lastError: String?

    @ObservationIgnored private let call: RPCCall
    @ObservationIgnored private var inFlight: Task<Bool, Never>?
    @ObservationIgnored private var prFetchedAt: Date?
    @ObservationIgnored private var prErroredAt: Date?
    @ObservationIgnored private var stackFetchedAt: Date?
    @ObservationIgnored private var linkedFetchedAt: Date?
    /// The workspace's status-refresh inputs last seen (the web's syncWorkspaces); a change to
    /// them bypasses the cache TTLs for one round (with bounded retries on failure).
    @ObservationIgnored private var lastInputs: [JSONValue?]?
    @ObservationIgnored private var checkoutChanged = false
    @ObservationIgnored private var checkoutChangeFailures = 0
    @ObservationIgnored private var checkoutChangeGeneration = 0
    /// Injectable for tests.
    @ObservationIgnored var now: () -> Date = { Date() }

    init(workspaceId: String, runtimeKind: RuntimeKind = .local, call: @escaping RPCCall) {
        self.workspaceId = workspaceId
        self.runtimeKind = runtimeKind
        self.call = call
    }

    convenience init(workspaceId: String, runtimeKind: RuntimeKind = .local, client: APIClient) {
        self.init(workspaceId: workspaceId, runtimeKind: runtimeKind, call: client.call)
    }

    private var ws: JSONValue { ["workspaceId": .string(workspaceId)] }

    private func body(_ script: String, timeout: Double) -> JSONValue {
        ["workspaceId": .string(workspaceId), "script": .string(script),
         "options": ["timeout_secs": .number(timeout), "cwdMode": .string("repo-root")]]
    }

    private func run(_ script: String, timeout: Double) async -> String? {
        let r: JSONValue
        do { r = try await call("workspace/executeBash", body(script, timeout: timeout)) } catch {
            return nil
        }
        let result = r["data"] ?? r
        guard result["success"]?.bool == true else { return nil }
        return result["output"]?.string ?? ""
    }

    /// One refresh: probes the PR (then its merge queue), then the stack, subject to the TTLs.
    /// Overlapping calls wait for the round in flight instead of starting a second one. While a
    /// checkout change is unsettled the round bypasses the TTLs and settles the change. Returns
    /// false when the runtime gate deferred the round (nothing probed).
    @discardableResult
    func refresh() async -> Bool {
        if let running = inFlight {
            _ = await running.value
            // A link that arrived too late for that round still needs its status.
            guard inFlight == nil, !linked.isEmpty, linkedFetchedAt == nil else { return true }
        }
        return await startRound()
    }

    private func startRound() async -> Bool {
        // The round clears its own mark before it finishes: a caller that waited on it and
        // resumes first must never find a finished round there, since awaiting a finished task
        // does not suspend and a loop over it would hold the main actor for good (#8639).
        let task = Task { defer { self.inFlight = nil }; return await self.probeAndSettle() }
        inFlight = task
        return await task.value
    }

    /// The web's checkout-change path (PRStatusStore.syncWorkspaces + settleMetadataChangeProbe):
    /// a change to the workspace's status-refresh inputs (name, paths, runtime, lifecycle) starts
    /// a round that bypasses the cache TTLs, and a failed round retries up to
    /// `maxCheckoutChangeProbes` times. An unrelated metadata change (title, pin, model) with the
    /// same inputs probes nothing. A first sync counts as a change: it is the first metadata the
    /// chat sees after it opened.
    func refreshIfNeeded(inputs: [JSONValue?]) async {
        if let last = lastInputs, last == inputs, !checkoutChanged { return }
        lastInputs = inputs
        checkoutChanged = true
        checkoutChangeFailures = 0
        checkoutChangeGeneration += 1
        let generation = checkoutChangeGeneration
        var rounds = 0
        while checkoutChanged, checkoutChangeGeneration == generation, !Task.isCancelled,
              rounds <= Self.maxCheckoutChangeProbes {
            // A round already running may predate this change and settle nothing for it: wait for
            // it, then probe in a round of this change's own.
            if let inFlight { _ = await inFlight.value; continue }
            rounds += 1
            // A gate-deferred round stays unsettled: the eligibility trigger probes it when the
            // runtime runs, so the loop must not spin on it here.
            if await startRound() == false { break }
        }
    }

    /// The web's onPassiveRuntimeEligible trigger, driven by the chat's workspace task-status
    /// changes (the RuntimeStatusStore signal): a devcontainer's task launching may have started
    /// its runtime. Rounds the gate deferred probe now, and so do probes whose TTLs have since
    /// expired; a fresh cache is not re-probed.
    func runtimeStatusMayHaveChanged() async {
        guard runtimeKind == .devcontainer else { return }
        let t = now()
        if let fetched = prFetchedAt, t.timeIntervalSince(fetched) >= Self.prTTL { prFetchedAt = nil }
        if let errored = prErroredAt, t.timeIntervalSince(errored) >= Self.errorRetryDelay { prErroredAt = nil }
        if let fetched = stackFetchedAt, t.timeIntervalSince(fetched) >= Self.stackTTL { stackFetchedAt = nil }
        await refresh()
    }

    private func probeAndSettle() async -> Bool {
        let generation = checkoutChangeGeneration
        // The web's canRunPassiveRuntimeCommand gate (PRStatusStore.refreshAll): executeBash calls
        // runtime.ensureReady() and would wake a stopped devcontainer, so its probes wait until
        // the runtime runs. A failed eligibility probe counts as not running (the safe side).
        if runtimeKind == .devcontainer {
            guard await refreshRuntimeStatus() == "running" else { return false }
        }
        let prAnswered = await probePR()
        let linkedAnswered = await probeLinked()
        let stackAnswered = await probeStack()
        // A newer checkout change started its own round; it settles its own mark.
        guard checkoutChanged, checkoutChangeGeneration == generation else { return true }
        let answered = prAnswered && linkedAnswered && stackAnswered
        checkoutChangeFailures = answered ? 0 : checkoutChangeFailures + 1
        if answered || checkoutChangeFailures >= Self.maxCheckoutChangeProbes {
            checkoutChanged = false
        }
        return true
    }

    /// Re-probes the runtime status of a devcontainer (getRuntimeStatuses never wakes anything).
    /// A failed probe fails closed: the status becomes unknown (never eligible) for this and
    /// later rounds, so a stale "running" cannot authorize a command on a container that has
    /// since stopped; the next successful route call re-opens the gate.
    @discardableResult
    private func refreshRuntimeStatus() async -> String? {
        guard let map = try? await WorkspaceActions.runtimeStatuses([workspaceId], call: call) else {
            runtimeStatus = nil
            return nil
        }
        if let status = map[workspaceId]?.string {
            runtimeStatus = status
        } else if map[workspaceId] != nil {
            // A null answer for this workspace (the web's `?? "unknown"`) is not-running:
            // a stale "running" must not re-open the gate.
            runtimeStatus = nil
        }
        return runtimeStatus
    }

    /// Probes the PR; true when the probe answered (a PR, or a definite no_PR), false when the
    /// probe failed. A fresh cache or an error inside its retry delay answers without probing,
    /// like the web's shouldFetchWorkspace.
    @discardableResult
    private func probePR() async -> Bool {
        let t = now()
        if !checkoutChanged {
            if let fetched = prFetchedAt, t.timeIntervalSince(fetched) < Self.prTTL { return true }
            if let errored = prErroredAt, t.timeIntervalSince(errored) < Self.errorRetryDelay { return true }
        }
        prErroredAt = nil
        // A refresh with a cached PR keeps it visible and marks it loading (the web's optimistic UI).
        if let cached = pr { pr = PRBadgeEntry(url: cached.url, owner: cached.owner, repo: cached.repo,
                                               number: cached.number, status: cached.status, loading: true, error: nil) }
        guard let output = await run(PRBadge.detectScript, timeout: Self.prTimeout) else {
            lastError = "Failed to run gh CLI"
            prErroredAt = t
            pr = pr.map { PRBadgeEntry(url: $0.url, owner: $0.owner, repo: $0.repo, number: $0.number,
                                       status: $0.status, loading: false, error: lastError) }
            return false
        }
        prFetchedAt = t
        lastError = nil
        switch PRBadge.parsePRView(output) {
        case .noPR:
            pr = nil
            return true
        case .pr(let entry):
            pr = entry
            await probeMergeQueue(entry)
            return true
        case .malformed:
            // The web's detectWorkspacePR catch keeps the cached PR (prLink + status) visible and
            // marks the error on it with loading cleared; a stale green badge would hide the
            // failure (the error also overrides the cached color in appearance).
            lastError = "Failed to parse gh CLI output"
            prErroredAt = t
            pr = pr.map { PRBadgeEntry(url: $0.url, owner: $0.owner, repo: $0.repo, number: $0.number,
                                       status: $0.status, loading: false, error: lastError) }
            return false
        case .invalidURL:
            // The web clears the entry (prLink: null, status dropped) and keeps the retry delay.
            lastError = "Invalid PR URL from gh CLI"
            prErroredAt = t
            pr = nil
            return false
        }
    }

    /// The merge queue entry is best-effort: a failure leaves the status as it is.
    private func probeMergeQueue(_ entry: PRBadgeEntry) async {
        guard let output = await run(PRBadge.mergeQueueScript(owner: entry.owner, repo: entry.repo, number: entry.number),
                                     timeout: Self.queueTimeout) else { return }
        guard let queue = PRBadge.parseMergeQueue(output), let cached = pr, cached.number == entry.number else { return }
        var status = cached.status ?? PRBadgeStatus(state: .open, mergeable: .unknown, mergeStateStatus: "UNKNOWN",
                                                    title: "", isDraft: false, headRefName: "", baseRefName: "",
                                                    hasPendingChecks: false, hasFailedChecks: false, mergeQueue: nil)
        status.mergeQueue = queue
        pr = PRBadgeEntry(url: cached.url, owner: cached.owner, repo: cached.repo, number: cached.number,
                          status: status, loading: cached.loading, error: cached.error)
    }

    /// Follows the workspace's `pullRequestUrls`.
    func setLinked(_ urls: [String]) {
        let next = PRBadge.linkedEntries(urls, known: linked)
        guard next != linked else { return }
        linked = next
        linkedFetchedAt = nil
    }

    private func probeLinked() async -> Bool {
        let links = linked
        let t = now()
        if links.isEmpty { return true }
        if !checkoutChanged, let fetched = linkedFetchedAt, t.timeIntervalSince(fetched) < Self.prTTL { return true }
        linkedFetchedAt = t
        let answer = PRBadge.parseLinkedAnswer(await run(PRBadge.linkedStatusScript(links), timeout: Self.prTimeout))
        // The agent may have linked or unlinked one meanwhile, so update only those still listed.
        let fetched = PRBadge.linkedEntries(links, answer: answer)
        linked = linked.map { link in fetched.first { $0.url == link.url } ?? link }
        return answer != nil
    }

    /// Probes the stack; true when the probe answered (a stack, or a definite no_stack), false when
    /// the probe failed. A fresh cache answers without probing, like the web's shouldFetchStack.
    @discardableResult
    private func probeStack() async -> Bool {
        let t = now()
        if !checkoutChanged, let fetched = stackFetchedAt, t.timeIntervalSince(fetched) < Self.stackTTL {
            return true
        }
        guard let output = await run(PRBadge.stackScript, timeout: Self.stackTimeout) else {
            stackFetchedAt = t
            return false
        }
        stackFetchedAt = t
        guard var stack = PRBadge.parseStackView(output) else {
            self.stack = nil
            return true
        }
        stack = await enrichStack(stack)
        self.stack = stack
        return true
    }

    private func enrichStack(_ stack: PRStackInfo) async -> PRStackInfo {
        let base = stack.branches.compactMap { $0.pr?.url }.compactMap(PRBadge.parseGitHubPRURL).first
        let numbers = stack.branches.compactMap { $0.pr?.number }
        guard let base, let script = PRBadge.stackEnrichScript(owner: base.owner, repo: base.repo, numbers: numbers) else {
            return stack
        }
        guard let output = await run(script, timeout: Self.queueTimeout) else { return stack }
        return PRBadge.mergeStackMetadata(stack, output)
    }
}