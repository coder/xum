import Foundation

struct MemoryFile: Identifiable, Hashable {
    var id: String { path }
    let path: String
    let scope: String
    let description: String
    let pinned: Bool

    var name: String { MemoryCalls.scopeRelativeName(path) }

    init?(json: JSONValue) {
        guard let path = json["path"]?.string else { return nil }
        self.path = path
        scope = json["scope"]?.string ?? ""
        description = json["description"]?.string ?? ""
        pinned = json["pinned"]?.bool ?? false
    }
}

extension WorkspaceInfoStore {
    /// One persisted consolidation ("dream") record for a scope
    /// (`memory/consolidationStatus`, MemoryConsolidationRecordSchema).
    struct ConsolidationRecord {
        var lastRunAt: Date
        var trigger: String
        var summary: String
        /// Applied edits that touched this scope, as the web's countScopeChanges counts them: an op
        /// whose path or newPath is in the scope (a rename counts at either end).
        var changes: Int
        /// Why the run ended before finishing (cost ceiling, timeout), as the web's
        /// formatRunCostParts appends it, so a stopped run does not read like a completed one.
        var note: String?
        /// What the run's steps cost; absent in older records.
        var spentUsd: Double?

        init?(json j: JSONValue?, scope: String) {
            guard let j, !j.isNull else { return nil }
            lastRunAt = Date(timeIntervalSince1970: (j["lastRunAt"]?.double ?? 0) / 1000)
            trigger = j["trigger"]?.string ?? ""
            summary = j["summary"]?.string ?? ""
            note = j["note"]?.string
            spentUsd = j["spentUsd"]?.double
            let prefix = "/memories/\(scope)/"
            changes = (j["ops"]?.array ?? []).filter { op in
                op["applied"]?.bool == true && ((op["path"]?.string ?? "").hasPrefix(prefix)
                    || (op["newPath"]?.string ?? "").hasPrefix(prefix))
            }.count
        }
    }

    /// The workspace's newest transcript harvest (`latestHarvestRecord`, MemoryHarvestRecordSchema).
    struct HarvestRecord {
        var status: String
        var acceptedCandidates: Int
        var skippedCandidates: Int
        /// Records written before the analyzer have no `ops`: their counts are inbox candidates, not edits.
        var hasOps: Bool
        var spentUsd: Double?
        var note: String?
        var error: String?

        init?(json j: JSONValue?) {
            guard let j, !j.isNull, let status = j["status"]?.string else { return nil }
            self.status = status
            acceptedCandidates = j["acceptedCandidates"]?.int ?? 0
            skippedCandidates = j["skippedCandidates"]?.int ?? 0
            hasOps = j["ops"]?.array != nil
            spentUsd = j["spentUsd"]?.double
            note = j["note"]?.string
            error = j["error"]?.string
        }
    }
}
