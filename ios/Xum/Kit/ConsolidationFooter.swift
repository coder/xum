import Foundation

/// The text lines of the web's Memory tab ConsolidationFooter (MemoryBrowser.tsx
/// formatConsolidationScopes and formatHarvestRecord).
struct ConsolidationFooter: Equatable {
    struct ScopeLine: Equatable {
        var label: String
        var text: String
    }

    var scopeLines: [ScopeLine]
    /// The cost and note of a run more than one scope line shows: repeated on each line, three
    /// scopes of a $0.90 run would read as $2.70. A run on one line keeps its cost on that line.
    var sharedRunLine: String?
    var harvest: String
    /// Set only for a failed harvest.
    var harvestError: String?

    typealias Record = WorkspaceInfoStore.ConsolidationRecord

    init(workspace: Record?, project: Record?, projectAvailable: Bool, global: Record?,
         harvest: WorkspaceInfoStore.HarvestRecord?,
         relative: (Date) -> String = { $0.formatted(.relative(presentation: .named)) }) {
        let lines: [(label: String, scope: String, record: Record?)] = [
            ("Workspace", "workspace", workspace),
            ("Project", "project", projectAvailable ? project : nil),
            ("Global", "global", global),
        ]
        // A pass writes one record to each scope it covers; its time and trigger identify the pass.
        func runKey(_ r: Record) -> String { "\(r.lastRunAt.timeIntervalSince1970):\(r.trigger)" }
        var shared: (record: Record, scopes: [String])?
        for line in lines {
            guard let r = line.record else { continue }
            let scopes = lines.filter { $0.record.map(runKey) == runKey(r) }.map(\.scope)
            if scopes.count > 1 { shared = (r, scopes); break }
        }
        scopeLines = lines.map { line in
            guard line.scope != "project" || projectAvailable else { return ScopeLine(label: line.label, text: "unavailable") }
            guard let r = line.record else { return ScopeLine(label: line.label, text: "never") }
            let withRunCost = shared?.scopes.contains(line.scope) != true
            let parts = [relative(r.lastRunAt), r.trigger, "\(r.changes) change\(r.changes == 1 ? "" : "s")"]
                + (withRunCost ? Self.runCostParts(r) : [])
            return ScopeLine(label: line.label, text: parts.joined(separator: " · "))
        }
        sharedRunLine = shared.flatMap { shared in
            let parts = Self.runCostParts(shared.record)
            return parts.isEmpty ? nil : "Run cost (\(shared.scopes.joined(separator: ", "))): \(parts.joined(separator: " · "))"
        }
        self.harvest = harvest.map(Self.harvestLabel) ?? "never"
        harvestError = harvest?.status == "failed" ? harvest?.error : nil
    }

    /// A run's cost and why it ended before the model finished, so a stopped run does not read
    /// like a finished one.
    private static func runCostParts(_ r: Record) -> [String] {
        [r.spentUsd.map(cost), r.note].compactMap { $0 }
    }

    private static func harvestLabel(_ h: WorkspaceInfoStore.HarvestRecord) -> String {
        let counts = h.hasOps
            ? "\(h.acceptedCandidates) edit\(h.acceptedCandidates == 1 ? "" : "s") / \(h.skippedCandidates) rejected"
            : "\(h.acceptedCandidates) accepted / \(h.skippedCandidates) skipped"
        return "\(h.status): \(counts)" + (h.spentUsd.map { " · \(cost($0))" } ?? "") + (h.note.map { " · \($0)" } ?? "")
    }

    /// The web's formatCostWithDollar.
    static func cost(_ usd: Double) -> String {
        if usd == 0 { return "$0.00" }
        if usd < 0.01 { return "~$0.00" }
        return String(format: "$%.2f", usd)
    }
}
