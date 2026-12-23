import Foundation
import Observation

struct ChangedFile: Identifiable, Hashable, Sendable {
    var id: String { path }
    var path: String
    var added: Int
    var removed: Int
    var untracked: Bool
    /// A rename's old path.
    var oldPath: String? = nil
    /// numstat counts no lines of a binary file (`-\t-`).
    var binary = false

    /// The name and folder as the list and the file's title show them: a bidi control in a path
    /// would reorder what the reviewer reads.
    var shownName: String { ReviewNote.oneLine((path as NSString).lastPathComponent) }
    var shownFolder: String { ReviewNote.oneLine((path as NSString).deletingLastPathComponent) }
}

/// One workspace's sidebar. Tabs load on demand while the info panel is visible.
@Observable
final class WorkspaceInfoStore {
    let workspaceId: String
    private let client: APIClient

    nonisolated static let artifactsDisabled = "Artifacts are disabled"
    let artifacts: ArtifactStore
    let workflows: WorkflowRunsStore
    let reviewState: ReviewStateStore
    let goals: GoalStore

    init(workspaceId: String, client: APIClient, defaults: UserDefaults = .standard,
         artifactWrites: ArtifactStateWrites = ArtifactStateWrites()) {
        self.workspaceId = workspaceId
        self.client = client
        self.defaults = defaults
        artifacts = ArtifactStore(workspaceId: workspaceId, client: client, writes: artifactWrites)
        workflows = WorkflowRunsStore(workspaceId: workspaceId, client: client)
        reviewState = ReviewStateStore(workspaceId: workspaceId, client: client)
        goals = GoalStore(workspaceId: workspaceId, client: client)
    }

    private var ws: JSONValue { ["workspaceId": .string(workspaceId)] }

    // MARK: - Stats

    private(set) var usage: [ModelUsage] = []
    private(set) var contextModel: String?
    private(set) var usageLoaded = false
    private(set) var timing: WorkspaceStats?
    private(set) var clearingStats = false
    private(set) var clearStatsError: String?
    /// Ledger and sub-agent buckets stay separate parts, so an unpriced bucket that wrote
    /// nothing cannot hide a known rewrite cost.
    private var cacheParts: [ModelUsage] = []
    /// Open sub-agents' share of the session cost, and how many sub-agents it comes from.
    private(set) var subagentCost: Double = 0
    private(set) var subagentCount = 0

    /// The web's SubagentCostNote, which a sub-agent that has cost nothing yet does not show.
    var subagentNote: String? {
        guard subagentCount > 0, subagentCost > 0 else { return nil }
        return "Includes \(InfoFormat.cost(subagentCost)) from \(subagentCount) open sub-agent\(subagentCount == 1 ? "" : "s")."
    }

    /// The session's cache health with the running turn's usage, as getSessionCacheHealth adds
    /// liveCostUsage. Without a price table, the turn's cache writes cost what this model's
    /// earlier writes cost per token, and are unpriced when it has none.
    func cacheHealth(live: ModelUsage? = nil) -> CacheHealth? {
        guard var live else { return CacheHealth(parts: cacheParts) }
        if live.cacheCreate.tokens > 0 {
            let priced = cacheParts.filter { $0.model == live.model && !$0.hasUnknownCosts && $0.cacheCreate.tokens > 0 && $0.cacheCreate.cost != nil }
            let tokens = priced.reduce(0) { $0 + $1.cacheCreate.tokens }
            if tokens > 0 {
                let cost = priced.reduce(0) { $0 + ($1.cacheCreate.cost ?? 0) }
                live.cacheCreate.cost = cost / Double(tokens) * Double(live.cacheCreate.tokens)
                live.hasUnknownCosts = false
            }
        }
        return CacheHealth(parts: cacheParts + [live])
    }

    private(set) var contextBreakdown: ContextBreakdown?
    private(set) var contextBreakdownLoading = false
    private var contextBreakdownRun = 0
    private(set) var postCompaction: PostCompactionState?
    private(set) var postCompactionError: String?
    private(set) var updatingExclusions = false

    func loadStats() async {
        async let totals: Void = loadUsage()
        await loadPostCompaction()
        await totals
    }

    var totalCost: Double { usage.reduce(0) { $0 + $1.cost } }
    var hasUnknownCosts: Bool { usage.contains(where: \.hasUnknownCosts) }

    func loadUsage() async {
        async let subagents = try? client.call("workspace/getSubagentUsage", ws)
        guard let r = try? await client.call("workspace/getSessionUsage", ws) else { usageLoaded = true; return }
        var byModel: [String: ModelUsage] = [:]
        for (k, v) in r["byModel"]?.object ?? [:] { byModel[k] = ModelUsage(model: k, json: v) }
        // Live sub-agents are not in the ledger yet; skip a child already rolled up into it, as
        // the desktop Costs tab does, so it is not counted twice.
        let rolledUp = Set((r["rolledUpFrom"]?.object ?? [:]).keys)
        let ledger = Array(byModel.values)
        var subagentByModel: [String: ModelUsage] = [:]
        var count = 0
        for (child, entry) in await subagents?["children"]?.object ?? [:] where !rolledUp.contains(child) {
            count += entry["workspaceCount"]?.int ?? 0
            for (k, v) in entry["byModel"]?.object ?? [:] {
                let u = ModelUsage(model: k, json: v)
                if subagentByModel[k] == nil { subagentByModel[k] = u } else { subagentByModel[k]?.add(u) }
            }
        }
        for (k, u) in subagentByModel {
            if byModel[k] == nil { byModel[k] = u } else { byModel[k]?.add(u) }
        }
        usage = byModel.values.sorted { $0.cost == $1.cost ? $0.totalTokens > $1.totalTokens : $0.cost > $1.cost }
        cacheParts = ledger + Array(subagentByModel.values)
        subagentCost = subagentByModel.values.reduce(0) { $0 + $1.cost }
        subagentCount = subagentByModel.isEmpty ? 0 : count
        contextModel = r["lastRequest"]?["model"]?.string ?? contextModel
        usageLoaded = true
    }

    /// The backend counts the history itself; only the newest request may land, as the web
    /// drops a superseded one (WorkspaceConsumerManager). A failure leaves an empty breakdown.
    func loadContextBreakdown(model: String) async {
        contextBreakdownRun += 1
        let run = contextBreakdownRun
        contextBreakdownLoading = true
        let r = try? await client.call("tokenizer/calculateStats", ["workspaceId": .string(workspaceId), "model": .string(model)])
        guard run == contextBreakdownRun else { return }
        contextBreakdown = r.map(ContextBreakdown.init(json:)) ?? ContextBreakdown(json: [:])
        contextBreakdownLoading = false
    }

    /// A failed fetch keeps the state already shown, as the web does.
    func loadPostCompaction() async {
        guard let r = try? await client.call("workspace/getPostCompactionState", ws) else { return }
        postCompaction = PostCompactionState(json: r)
    }

    /// The server reads and rewrites one exclusions.json per item. Parallel calls can lose
    /// earlier changes, so commit each success in order and stop at the first refusal.
    func setExcluded(_ items: [String], _ excluded: Bool) async {
        guard !updatingExclusions else { return }
        updatingExclusions = true
        defer { updatingExclusions = false }
        postCompactionError = nil
        for item in items where postCompaction?.excluded.contains(item) != excluded {
            do {
                _ = try await client.call("workspace/setPostCompactionExclusion",
                                          ["workspaceId": .string(workspaceId), "itemId": .string(item), "excluded": .bool(excluded)])
                if excluded { postCompaction?.excluded.insert(item) } else { postCompaction?.excluded.remove(item) }
            } catch {
                postCompactionError = error.localizedDescription
                return
            }
        }
    }

    /// Follows the timing snapshot stream until the calling task is cancelled, reconnecting
    /// with backoff when it drops.
    func followTiming() async {
        await resilientSubscribe("workspace/stats/subscribe", open: { client.subscribe($0, ws) }) { event in
            timing = WorkspaceStats(json: event)
        }
    }

    /// The Timing panel's Clear stats (`workspace.stats.clear`): the next snapshot shows the reset.
    func clearStats() async {
        guard !clearingStats else { return }
        clearingStats = true
        clearStatsError = nil
        defer { clearingStats = false }
        do {
            _ = try await client.call("workspace/stats/clear", ws)
        } catch {
            clearStatsError = "Failed to clear stats. Please try again."
        }
    }

    // MARK: - Changes (git, through executeBash like the desktop Review tab)

    private(set) var changes: [ChangedFile] = []
    private(set) var changesBase: String?
    private(set) var changesError: String?
    private(set) var changesLoaded = false

    /// Diff base (sets `$b`): the merge base with the project's review base when one is set (the
    /// desktop Review panel's `defaultBaseByProject`), else with origin's default branch
    /// (origin/HEAD, so `develop` or `master` trunks work), else origin/main, main or master, else
    /// HEAD. The list's diff badges count against it; the Changes tab follows the desktop's base picker.
    static func base(reviewBase: String?) -> String {
        let fallback = #"t=$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null); b=$({ [ -n "$t" ] && git merge-base HEAD "$t"; } 2>/dev/null || git merge-base HEAD origin/main 2>/dev/null || git merge-base HEAD main 2>/dev/null || git merge-base HEAD master 2>/dev/null || git rev-parse HEAD)"#
        // A base that starts with "-" would reach git as an option, so it falls back instead.
        guard let reviewBase, !reviewBase.isEmpty, !reviewBase.hasPrefix("-") else { return fallback }
        return "r=\(shellQuoted(reviewBase)); b=$(git merge-base HEAD \"$r\" 2>/dev/null) || { \(fallback); }"
    }

    /// One shell word with exactly this text: the config value is user text, never shell code.
    static func shellQuoted(_ s: String) -> String {
        "'" + s.replacingOccurrences(of: "'", with: #"'\''"#) + "'"
    }

    /// The review base of each project that has one (`userPreferences.review.defaultBaseByProject`).
    static func reviewBases(_ client: APIClient) async -> [String: String] {
        let config = try? await client.call("config/getConfig")
        return (config?["userPreferences"]?["review"]?["defaultBaseByProject"]?.object ?? [:]).compactMapValues(\.string)
    }

    /// The workspace's project, for its review base.
    var projectPath: String?
    /// The trunk a sub-agent task was created from (`taskTrunkBranch`), which the desktop prefers
    /// over the project default and the detected trunk.
    var taskTrunkBranch: String?

    // The desktop Review panel's base and filter (ReviewPanel.tsx): the workspace's own pick (kept
    // on this device, as the desktop keeps it in local storage), else the project's default
    // (`review.defaultBaseByProject`), else the detected trunk; `review.includeUncommitted` is global.
    private let defaults: UserDefaults
    private var baseKey: String { "review.diffBase.\(workspaceId)" }
    private(set) var diffBase: String?
    private(set) var projectBase: String?
    private(set) var includeUncommitted = false
    /// The suggested bases that exist in this checkout, for the picker.
    private(set) var availableBases: [String] = []
    /// What the Changes list was loaded against, so a file's diff uses the same.
    private var loadedBase: (base: String, uncommitted: Bool)?

    /// The project defaults as last read; nil until a config read succeeds. Read once: this app's
    /// own writes update them, and a failed read later must not reset the filter.
    private var basesByProject: [String: String]?

    private func loadPreferences() async {
        if basesByProject == nil, let config = try? await client.call("config/getConfig") {
            let prefs = config["userPreferences"]?["review"]
            includeUncommitted = prefs?["includeUncommitted"]?.bool ?? false
            basesByProject = (prefs?["defaultBaseByProject"]?.object ?? [:]).compactMapValues(\.string)
        }
        projectBase = projectPath.flatMap { basesByProject?[$0] }
        if let picked = defaults.string(forKey: baseKey) {
            diffBase = picked
        } else if let trunk = Self.metadataBase(taskTrunkBranch) {
            diffBase = trunk
            defaults.set(trunk, forKey: baseKey)
        } else if let projectBase {
            diffBase = projectBase
        } else if let projectPath {
            // Persisted like the desktop's, so a later project default does not move this one; but
            // only once the config has loaded, since a failed read may hide a project default.
            // ReviewPanel rechecks the key too: a base picked during detection wins.
            if let detected = try? await detectedBase(projectPath), defaults.string(forKey: baseKey) == nil {
                diffBase = detected
                if basesByProject != nil { defaults.set(detected, forKey: baseKey) }
            }
        }
    }

    /// ReviewPanel toMetadataDiffBase: the branch name, without a `refs/heads/` prefix.
    static func metadataBase(_ trunk: String?) -> String? {
        guard var t = trunk?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        if t.hasPrefix("refs/heads/") { t.removeFirst("refs/heads/".count) }
        return t.isEmpty ? nil : t
    }

    /// The recommended trunk's origin copy when that ref exists, else the local branch.
    private func detectedBase(_ projectPath: String) async throws -> String {
        guard let trunk = try await client.call("projects/listBranches", ["projectPath": .string(projectPath)])["recommendedTrunk"]?.string,
              !trunk.isEmpty else { return Self.fallbackBase }
        let existing = try? await existingRefs(["origin/" + trunk])
        return existing?.isEmpty == false ? "origin/" + trunk : trunk
    }

    private func existingRefs(_ refs: [String]) async throws -> [String] {
        let words = refs.map(Self.shellQuoted).joined(separator: " ")
        let out = try await bash("for r in \(words); do git rev-parse --verify --quiet \"$r^{commit}\" >/dev/null && printf '%s\\n' \"$r\"; done; true")
        return out.split(separator: "\n").map(String.init)
    }

    func loadBaseSuggestions() async {
        let refs = ReviewDiff.suggestedBases.filter { $0 != "--staged" }
        let found = (try? await existingRefs(refs)) ?? refs
        availableBases = ReviewDiff.suggestedBases.filter { $0 == "--staged" || found.contains($0) }
    }

    func setDiffBase(_ base: String) async {
        let base = base.trimmingCharacters(in: .whitespacesAndNewlines)
        guard ReviewDiff.isUsableBase(base) else { return }
        defaults.set(base, forKey: baseKey)
        diffBase = base
        await loadChanges()
    }

    /// "Set as default" for the project: the desktop's `defaultBaseByProject` write.
    func makeProjectDefault() async {
        guard let projectPath, let diffBase else { return }
        let call = SettingsCalls.preferences(["review": ["defaultBaseByProject": [projectPath: .string(diffBase)]]])
        if (try? await client.call(call.procedure, call.body)) != nil {
            projectBase = diffBase
            basesByProject?[projectPath] = diffBase
        }
    }

    /// A review preference write that failed, shown over the Changes list until the next write.
    private(set) var preferenceError: String?

    /// The toggle moves only once the preference is saved.
    func setIncludeUncommitted(_ on: Bool) async {
        let call = SettingsCalls.preference(["review", "includeUncommitted"], .bool(on))
        do {
            _ = try await client.call(call.procedure, call.body)
        } catch {
            preferenceError = "Could not save the uncommitted filter" + (APIError.plainMessage(error).map { ": \($0)" } ?? ".")
            return
        }
        preferenceError = nil
        includeUncommitted = on
        await loadChanges()
    }

    private func bash(_ script: String) async throws -> String {
        let r = try await client.call("workspace/executeBash", ["workspaceId": .string(workspaceId), "script": .string(script),
                                                                "options": ["timeout_secs": 15]])
        let result = r["data"] ?? r
        // Partial output (a timeout, a failure, the output cap) must not read as the whole diff.
        if result["success"]?.bool == false {
            throw APIError.rejected(result["error"]?.string ?? "The git command failed")
        }
        if let cut = result["truncated"], !cut.isNull {
            throw APIError.rejected("The diff is too large to show here (\(cut["reason"]?.string ?? "output limit"))")
        }
        return result["output"]?.string ?? ""
    }

    /// WORKSPACE_DEFAULTS.reviewBase: the desktop's base when nothing else names one.
    static let fallbackBase = "origin/main"

    /// Loads overlap (the tab's task, pull to refresh, a late projectPath); only the newest writes.
    private var changesLoad = 0

    func loadChanges() async {
        changesLoad += 1
        let load = changesLoad
        do {
            await loadPreferences()
            let base = diffBase ?? Self.fallbackBase, uncommitted = includeUncommitted
            guard ReviewDiff.isUsableBase(base) else { throw APIError.rejected("\(base) is not a usable diff base") }
            // The desktop falls back the same way; where that branch is missing, git's error would not say what to do.
            if diffBase == nil, try await existingRefs([base]).isEmpty {
                throw APIError.rejected("Could not detect the base branch, and \(base) is not in this checkout. Pick a base above.")
            }
            let head = base == "HEAD" || base == "--staged"
                ? "b=$(git rev-parse HEAD)" : "b=$(git merge-base \(Self.shellQuoted(base)) HEAD)"
            // The desktop lists untracked files only where its diff reaches the working tree.
            let untracked = uncommitted || base == "HEAD"
                ? #" && git ls-files --others --exclude-standard -z | while IFS= read -r -d '' f; do printf '%s\0%s\0' "$(awk 'END {print NR}' "./$f" 2>/dev/null)" "$f"; done"# : ""
            let out = try await bash(head + #" && printf 'BASE %s\0' "$b" && "#
                                     + ReviewDiff.command(base: base, includeUncommitted: uncommitted, output: .numstat)
                                     + #" && printf 'UNTRACKED\0'"# + untracked)
            guard load == changesLoad else { return }
            loadedBase = (base, uncommitted)
            (changesBase, changes) = Self.parseChanges(out)
            changesError = nil
        } catch {
            guard load == changesLoad else { return }
            changesError = error.localizedDescription
        }
        changesLoaded = true
    }

    /// NUL-separated records, so any byte in a path survives: `BASE <sha>`, then `git diff
    /// --numstat -z` records (`added\tremoved\tpath`, or `added\tremoved\t` then the old and new
    /// paths of a rename), then `UNTRACKED` and `lines`, `path` pairs. A numstat record always has
    /// two tabs, so the marker cannot be mistaken for one.
    static func parseChanges(_ out: String) -> (base: String?, files: [ChangedFile]) {
        var fields = out.split(separator: "\0", omittingEmptySubsequences: false).map(String.init)[...]
        var base: String?
        if let first = fields.first, first.hasPrefix("BASE ") {
            base = String(first.dropFirst(5).prefix(8))
            fields = fields.dropFirst()
        }
        var files: [ChangedFile] = []
        while let record = fields.popFirst(), record != "UNTRACKED" {
            let cols = record.split(separator: "\t", maxSplits: 2, omittingEmptySubsequences: false).map(String.init)
            guard cols.count == 3 else { continue }
            var path = cols[2], oldPath: String?
            if path.isEmpty {
                oldPath = fields.popFirst()
                path = fields.popFirst() ?? ""
            }
            if !path.isEmpty {
                files.append(ChangedFile(path: path, added: Int(cols[0]) ?? 0, removed: Int(cols[1]) ?? 0, untracked: false,
                                         oldPath: oldPath.flatMap { $0.isEmpty || $0 == path ? nil : $0 },
                                         binary: cols[0] == "-" && cols[1] == "-"))
            }
        }
        while let lines = fields.popFirst(), let path = fields.popFirst() {
            if !path.isEmpty { files.append(ChangedFile(path: path, added: Int(lines) ?? 0, removed: 0, untracked: true)) }
        }
        // `--staged` with uncommitted changes lists a file once per diff; the desktop's
        // buildFileTree keeps its first record.
        var seen = Set<String>()
        return (base, files.filter { seen.insert($0.path).inserted })
    }

    func diff(_ file: ChangedFile) async throws -> String {
        let quoted = Self.shellQuoted(file.path)
        if file.untracked { return try await bash("git diff --no-index -- /dev/null \(quoted); true") }
        let loaded = loadedBase ?? (diffBase ?? Self.fallbackBase, includeUncommitted)
        let paths = [file.oldPath, file.path].compactMap { $0 }
        let out = try await bash(ReviewDiff.command(base: loaded.base, includeUncommitted: loaded.uncommitted, output: .patch, paths: paths))
        return Self.webFileDiff(out)
    }

    /// The desktop's Review panel parses one executeBash output of every file, which ends without
    /// the final newline; hunk ids (read marks) hash every line, so no file's diff keeps it, the
    /// last one included. A git patch line is never empty, so this drops nothing else.
    static func webFileDiff(_ out: String) -> String {
        out.hasSuffix("\n") ? String(out.dropLast()) : out
    }

    // MARK: - Branches (git, like the desktop BranchSelector)

    private static let maxLocalBranches = 100
    private static let maxRemoteBranches = 50

    /// A remote row checks out its short name: git's dwim then creates the local branch.
    nonisolated static func shortRemoteBranch(_ ref: String) -> String {
        guard let slash = ref.firstIndex(of: "/") else { return ref }
        return String(ref[ref.index(after: slash)...])
    }

    /// nil = not known yet (still probing, or a runtime error); false = not a git repository
    /// (the web shows plain text there); true = a repo the picker can work on.
    private(set) var branchIsGit: Bool?
    private(set) var branch: String?
    private(set) var localBranches: [String] = []
    private(set) var localBranchesTruncated = false
    private(set) var remotes: [String] = []
    private(set) var remoteBranches: [String: [String]] = [:]
    private(set) var remoteTruncated: [String: Bool] = [:]
    private(set) var branchesLoading = false
    private(set) var isSwitchingBranch = false
    private(set) var checkoutError: String?
    private(set) var branchError: String?
    private var fetchedRemotes: Set<String> = []

    /// Unlike the web filter, Foundation's contains("") is false.
    nonisolated static func matchesBranchFilter(_ needle: String) -> (String) -> Bool {
        let lowered = needle.lowercased()
        return lowered.isEmpty ? { _ in true } : { $0.lowercased().contains(lowered) }
    }

    func openBranchPicker() async {
        fetchedRemotes = []
        remoteBranches = [:]
        remoteTruncated = [:]
        checkoutError = nil
        await loadBranches()
    }

    /// Keep git's own errors separate from a runtime failure: only git can tell us this
    /// isn't a repository. Missing `success` is not a successful command.
    private func branchCommand(_ script: String = "", args: [String]? = nil, timeout: Double = 5) async
        -> (ok: Bool, output: String, error: String, transport: String?) {
        var body: [String: JSONValue] = ["workspaceId": .string(workspaceId), "script": .string(script)]
        if let args {
            body["command"] = "git"
            body["args"] = .array(args.map(JSONValue.string))
            body["options"] = ["timeout_secs": .number(timeout)]
        } else {
            body["options"] = ["timeout_secs": .number(timeout), "cwdMode": "repo-root"]
        }
        do {
            let r = try await client.call("workspace/executeBash", .object(body))
            let result = r["data"] ?? r
            return (result["success"]?.bool == true, result["output"]?.string ?? "", result["error"]?.string ?? "", nil)
        } catch {
            return (false, "", "", APIError.plainMessage(error) ?? error.localizedDescription)
        }
    }

    private func branchLines(_ output: String) -> [String] {
        output.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    /// executeBash wakes a stopped runtime. Like the web, probe only on an explicit picker open,
    /// never on a Stats refresh, and keep the last good list on transient failures.
    func loadBranches() async {
        branchesLoading = true
        defer { branchesLoading = false }
        let probe = await branchCommand("git rev-parse --is-inside-work-tree")
        if let transport = probe.transport {
            branchError = "Could not check the repository" + (transport.isEmpty ? "." : ": \(transport)")
            return
        }
        branchError = nil
        if probe.ok && probe.output.trimmingCharacters(in: .whitespacesAndNewlines) == "true" {
            branchIsGit = true
        } else if "\(probe.error)\n\(probe.output)".lowercased().contains("not a git repository") {
            branchIsGit = false
            branch = nil
            localBranches = []
            localBranchesTruncated = false
            remotes = []
            return
        } else {
            return
        }
        async let current = branchCommand("git branch --show-current 2>/dev/null")
        async let locals = branchCommand("git branch --sort=-committerdate --format='%(refname:short)' 2>/dev/null | head -\(Self.maxLocalBranches + 1)")
        async let remoteList = branchCommand("git remote 2>/dev/null")
        let (c, l, rs) = await (current, locals, remoteList)
        if c.ok { branch = branchLines(c.output).first }
        if l.ok {
            var list = branchLines(l.output)
            if let branch, !list.contains(branch) { list.insert(branch, at: 0) }
            localBranchesTruncated = list.count > Self.maxLocalBranches
            localBranches = Array(list.prefix(Self.maxLocalBranches))
        }
        if rs.ok { remotes = branchLines(rs.output) }
    }

    func loadRemoteBranches(_ remote: String) async {
        guard fetchedRemotes.insert(remote).inserted else { return }
        // Fetch one extra to detect truncation, plus the two pseudo-refs the picker hides.
        let result = await branchCommand(args: ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)",
                                                "--count=\(Self.maxRemoteBranches + 3)", "refs/remotes/\(remote)"])
        let list = result.ok ? branchLines(result.output).filter { $0 != remote && $0 != "\(remote)/HEAD" } : []
        remoteTruncated[remote] = list.count > Self.maxRemoteBranches
        remoteBranches[remote] = Array(list.prefix(Self.maxRemoteBranches))
    }

    func checkoutBranch(_ target: String, isRemote: Bool = false) async {
        let name = isRemote ? Self.shortRemoteBranch(target) : target
        guard name != branch else { return }
        // Even with argv, a remote can fabricate origin/-f and force checkout.
        guard !name.hasPrefix("-") else { checkoutError = "Checkout failed"; return }
        isSwitchingBranch = true
        checkoutError = nil
        defer { isSwitchingBranch = false }
        let r = await branchCommand(args: ["checkout", name, "--"], timeout: 30)
        if r.ok {
            branch = name
        } else if let transport = r.transport {
            checkoutError = "Checkout failed" + (transport.isEmpty ? "." : ": \(transport)")
        } else {
            let text = r.output.trimmingCharacters(in: .whitespacesAndNewlines)
            checkoutError = !text.isEmpty ? text : (r.error.isEmpty ? "Checkout failed" : r.error)
        }
        // Even a failed checkout can leave the displayed branch stale.
        async let branches: Void = loadBranches()
        if r.ok && changesLoaded { await loadChanges() }
        await branches
    }

    // MARK: - Memory (web RightSidebar MemoryTab; the chat's workspace resolves all four scopes)

    private(set) var memories: [MemoryFile] = []
    /// Set when the server refuses the listing (the memory experiment off, the workspace gone).
    private(set) var memoryError: String?
    private(set) var memoriesLoaded = false

    /// Loads overlap (the tab's task, pull to refresh, its poll); only the newest writes.
    private var memoryLoad = 0

    func loadMemory() async {
        memoryLoad += 1
        let load = memoryLoad
        do {
            let r = try await client.call("memory/list", ws)
            guard load == memoryLoad else { return }
            memories = (r["data"]?["files"]?.array ?? []).compactMap(MemoryFile.init(json:))
            memoryError = nil
        } catch {
            guard load == memoryLoad else { return }
            memoryError = error.localizedDescription
        }
        memoriesLoaded = true
    }

    private(set) var workspaceConsolidation: ConsolidationRecord?
    private(set) var projectConsolidation: ConsolidationRecord?
    private(set) var globalConsolidation: ConsolidationRecord?
    /// False in multi-project workspaces, which have no project memory (as the web shows "unavailable").
    private(set) var projectConsolidationAvailable = true

    private(set) var latestHarvest: HarvestRecord?

    func loadConsolidation() async {
        guard let d = try? await client.call("memory/consolidationStatus", ws)["data"] else { return }
        workspaceConsolidation = ConsolidationRecord(json: d["workspaceRecord"], scope: "workspace")
        projectConsolidation = ConsolidationRecord(json: d["projectRecord"], scope: "project")
        globalConsolidation = ConsolidationRecord(json: d["globalRecord"], scope: "global")
        projectConsolidationAvailable = d["projectAvailable"]?.bool ?? true
        latestHarvest = HarvestRecord(json: d["latestHarvestRecord"])
    }

    /// A manual `/dream` run; the caller reloads the list and the status afterwards.
    func consolidate() async throws {
        _ = try await client.call("memory/consolidate", ws)
    }

    // MARK: - Timeline (`workspace/timeline/*`)

    enum TimelineErrorKind: Equatable, Sendable { case subscription, pagination }
    private(set) var timelineEvents: [TimelineEvent] = []
    private(set) var timelineNextCursor: Int?
    private(set) var timelineHasOlder = false
    private(set) var timelineInitialized = false
    private(set) var timelineLoadingOlder = false
    private(set) var timelineError: String?
    private(set) var timelineErrorKind: TimelineErrorKind?

    /// Follows `workspace/timeline/subscribe` until cancelled. Matches WorkspaceStore.ts:
    /// snapshot establishes pagination and clears errors; live appends merge newest-first;
    /// stream failure surfaces an error and leaves recovery to an explicit retry/reconnect.
    func followTimeline() async {
        timelineError = nil
        timelineErrorKind = nil
        do {
            for try await ev in client.subscribe("workspace/timeline/subscribe", ws) {
                guard !Task.isCancelled else { return }
                switch ev["type"]?.string {
                case "snapshot":
                    let incoming = (ev["events"]?.array ?? []).compactMap(TimelineEvent.init(json:))
                    let incomingNextCursor = ev["nextCursor"]?.int
                    let incomingHasOlder = ev["hasOlder"]?.bool ?? false
                    // Reopening the Timeline sheet re-subscribes and receives a fresh head snapshot.
                    // When the reader already paged further back and the stream overlaps, keep the
                    // older pages and tail cursor instead of resetting pagination back to "Load older".
                    if timelineInitialized,
                       let incomingOldest = incoming.last?.seq,
                       let existingOldest = timelineEvents.last?.seq,
                       let existingNewest = timelineEvents.first?.seq,
                       existingOldest < incomingOldest,
                       existingNewest >= incomingOldest - 1 {
                        timelineEvents = TimelineFeed.merge(preferred: incoming, fallback: timelineEvents)
                    } else {
                        timelineEvents = incoming
                        timelineNextCursor = incomingNextCursor
                        timelineHasOlder = incomingHasOlder
                    }
                    timelineInitialized = true
                    timelineLoadingOlder = false
                    timelineError = nil
                    timelineErrorKind = nil
                case "appended":
                    let appended = (ev["events"]?.array ?? []).compactMap(TimelineEvent.init(json:))
                    if !appended.isEmpty {
                        timelineEvents = TimelineFeed.merge(preferred: appended, fallback: timelineEvents)
                    }
                    timelineInitialized = true
                    timelineError = nil
                    timelineErrorKind = nil
                default:
                    break
                }
            }
            if !Task.isCancelled {
                timelineInitialized = true
                timelineError = "Timeline stream disconnected"
                timelineErrorKind = .subscription
            }
        } catch {
            guard !Task.isCancelled else { return }
            timelineInitialized = true
            timelineError = error.localizedDescription
            timelineErrorKind = .subscription
        }
    }

    /// Pages older events from `timelineNextCursor` via `workspace/timeline/list`.
    func loadOlderTimeline() async {
        guard timelineHasOlder, !timelineLoadingOlder, let cursor = timelineNextCursor else { return }
        timelineLoadingOlder = true
        if timelineErrorKind == .pagination {
            timelineError = nil
            timelineErrorKind = nil
        }
        do {
            let page = try await client.call("workspace/timeline/list", [
                "workspaceId": .string(workspaceId),
                "cursor": .number(Double(cursor)),
            ])
            guard timelineNextCursor == cursor, timelineLoadingOlder else { return }
            let older = (page["events"]?.array ?? []).compactMap(TimelineEvent.init(json:))
            timelineEvents = TimelineFeed.merge(preferred: timelineEvents, fallback: older)
            timelineNextCursor = page["nextCursor"]?.int
            timelineHasOlder = page["hasOlder"]?.bool ?? false
            timelineLoadingOlder = false
        } catch {
            guard timelineNextCursor == cursor else { return }
            timelineLoadingOlder = false
            timelineError = error.localizedDescription
            timelineErrorKind = .pagination
        }
    }

    /// Fetches a short transcript excerpt for a selected event's anchor (`workspace/timeline/preview`).
    func loadTimelinePreview(anchor: TimelineAnchor) async throws -> TimelinePreview? {
        guard anchor.hasTranscriptTarget else { return nil }
        let res = try await client.call("workspace/timeline/preview", anchor.requestObject(workspaceId: workspaceId))
        if res.isNull { return nil }
        return TimelinePreview(json: res)
    }
}
