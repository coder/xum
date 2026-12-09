import Foundation

/// Draft rules of the web's heartbeat and memory fields; each returns what to save.
enum HeartbeatSettings {
    nonisolated static let minMinutes = 5
    nonisolated static let maxMinutes = 1440
    static let defaultMinutes = 30

    /// HeartbeatSection.tsx: an empty or non-numeric draft clears the override (null); a number
    /// is clamped to 5...1440 minutes and sent in milliseconds.
    static func intervalCall(_ draft: String) -> SettingsCall {
        let ms: JSONValue
        if let d = Double(draft.trimmingCharacters(in: .whitespaces)), d.isFinite {
            let minutes = SettingsNumbers.clamp(d.rounded(), minMinutes...maxMinutes)
            ms = .number(Double(minutes * 60_000))
        } else {
            ms = .null
        }
        return SettingsCall("config/updateHeartbeatDefaultIntervalMs", ["intervalMs": ms])
    }

    /// Trimmed; an empty prompt clears it.
    static func promptCall(_ draft: String) -> SettingsCall {
        let t = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        return SettingsCall("config/updateHeartbeatDefaultPrompt", ["defaultPrompt": .optional(t.isEmpty ? nil : t)])
    }
}

enum MemoryDreamSettings {
    static let ceilingMin = 0.01
    static let ceilingMax = 100_000.0
    static let editLimitDefault = 8
    static let editLimitMax = 1000
    static let timeoutDefault = 5
    static let timeoutMax = 1440

    static let invalidCeiling = "Enter a number of at least $0.01 and at most $100000, or leave empty for no ceiling."
    static let ambiguousCeiling = "A comma and three digits could be a thousands separator. Use a dot or a comma only as the decimal point, and write one thousand as 1000."
    static let invalidEditLimit = "Enter a whole number of edits up to 1000, or enter 0 or leave empty for unlimited."
    static let invalidTimeout = "Enter whole minutes from 0 to 1440, or leave empty for 5."

    /// MemoryDreamCostCeilingSetting.tsx `parseCeiling`: empty is no ceiling (nil); rounded to cents.
    static func parseCeiling(_ draft: String) -> Result<Double?, ParseError> {
        let t = draft.trimmingCharacters(in: .whitespaces)
        if t.isEmpty { return .success(nil) }
        if t.wholeMatch(of: /\d*[1-9]\d*,\d{3}/) != nil { return .failure(ParseError(ambiguousCeiling)) }
        guard t.wholeMatch(of: /\d+([.,]\d*)?|[.,]\d+/) != nil, let n = Double(t.replacingOccurrences(of: ",", with: ".")) else {
            return .failure(ParseError(invalidCeiling))
        }
        let usd = (n * 100).rounded() / 100
        return usd >= ceilingMin && usd <= ceilingMax ? .success(usd) : .failure(ParseError(invalidCeiling))
    }

    /// `parseWholeNumberDraft`: digits only, up to `max`; empty gives `empty`.
    static func parseWhole(_ draft: String, max: Int, empty: Int?, error: String) -> Result<Int?, ParseError> {
        let t = draft.trimmingCharacters(in: .whitespaces)
        if t.isEmpty { return .success(empty) }
        guard t.wholeMatch(of: /\d+/) != nil, let n = Int(t), n <= max else { return .failure(ParseError(error)) }
        return .success(n)
    }

    /// The preference patch each field saves, or nil to save nothing (invalid or unchanged).
    static func ceilingPatch(_ draft: String, saved: Double?) -> JSONValue? {
        guard case .success(let usd) = parseCeiling(draft), usd != saved else { return nil }
        return usd.map(JSONValue.number) ?? .null
    }

    /// An emptied field saves 0 (unlimited): null would read as the default again.
    static func editLimitPatch(_ draft: String, saved: Int?) -> JSONValue? {
        guard case .success(let v) = parseWhole(draft, max: editLimitMax, empty: 0, error: invalidEditLimit),
              let v, v != (saved ?? editLimitDefault) else { return nil }
        return .number(Double(v))
    }

    /// An emptied field clears the value (null: the default).
    static func timeoutPatch(_ draft: String, saved: Int?) -> JSONValue? {
        guard case .success(let v) = parseWhole(draft, max: timeoutMax, empty: nil, error: invalidTimeout),
              (v ?? timeoutDefault) != (saved ?? timeoutDefault) else { return nil }
        return v.map { .number(Double($0)) } ?? .null
    }

    struct ParseError: Error, Equatable {
        let message: String
        init(_ m: String) { message = m }
    }
}

/// Memory files (MemoryBrowser). `workspaceId` nil is the Settings surface, which serves global
/// memory only; a workspace id resolves its project, workspace and session scopes.
enum MemoryCalls {
    static func list(_ workspaceId: String?) -> SettingsCall {
        SettingsCall("memory/list", ["workspaceId": .optional(workspaceId)])
    }

    static func read(_ workspaceId: String?, _ path: String) -> SettingsCall {
        SettingsCall("memory/read", ["workspaceId": .optional(workspaceId), "path": .string(path)])
    }

    /// `expectedSha256: null` creates a new file; a stale sha is refused as a conflict.
    static func save(_ workspaceId: String?, _ path: String, content: String, expectedSha256: String?) -> SettingsCall {
        SettingsCall("memory/save", ["workspaceId": .optional(workspaceId), "path": .string(path), "content": .string(content),
                                     "expectedSha256": .optional(expectedSha256)])
    }

    static func delete(_ workspaceId: String?, _ path: String) -> SettingsCall {
        SettingsCall("memory/delete", ["workspaceId": .optional(workspaceId), "path": .string(path)])
    }

    static func consolidationStatus(_ workspaceId: String) -> SettingsCall {
        SettingsCall("memory/consolidationStatus", ["workspaceId": .string(workspaceId)])
    }

    static func consolidate(_ workspaceId: String) -> SettingsCall {
        SettingsCall("memory/consolidate", ["workspaceId": .string(workspaceId)])
    }

    /// The file name shown in a list: the path relative to its scope root
    /// (`/memories/<scope>/...`, MEMORY_VIRTUAL_ROOT on the web).
    static func scopeRelativeName(_ path: String) -> String {
        guard path.hasPrefix("/memories/"), let rest = path.dropFirst("/memories/".count).range(of: "/") else { return path }
        return String(path[rest.upperBound...])
    }

    static func setPinned(_ workspaceId: String?, _ path: String, _ pinned: Bool) -> SettingsCall {
        SettingsCall("memory/setPinned", ["workspaceId": .optional(workspaceId), "path": .string(path), "pinned": .bool(pinned)])
    }
}

/// Instructions page (InstructionsSection.tsx:80 via ProjectContext.tsx:607).
enum InstructionsCalls {
    static let listProjects = SettingsCall("projects/list")

    static func set(projectPath: String, _ text: String) -> SettingsCall {
        SettingsCall("projects/setCustomInstructions", ["projectPath": .string(projectPath),
                                                         "customInstructions": .optional(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : text)])
    }

    /// `projects.list` answers `[path, ProjectConfig]` pairs; sub-projects are left out.
    static func projects(_ json: JSONValue) -> [(path: String, instructions: String)] {
        (json.array ?? []).compactMap { pair in
            guard let path = pair[0]?.string, let cfg = pair[1], cfg["parentProjectPath"]?.string == nil else { return nil }
            return (path, cfg["customInstructions"]?.string ?? "")
        }
    }
}
