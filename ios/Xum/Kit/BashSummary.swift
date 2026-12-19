import Foundation

extension ToolCall {
    var bashCommand: String { input["script"]?.string ?? input["command"]?.string ?? "" }
}

/// `appearance.bashCollapsedSummaryMode` (storage.ts BASH_COLLAPSED_SUMMARY_MODES).
enum BashSummaryMode: String, CaseIterable, Hashable, Sendable {
    case command
    case intentCommand = "intent-command"
    case intent

    /// normalizeBashCollapsedSummaryMode: anything unknown is the default.
    init(preference: String?) {
        self = preference.flatMap(BashSummaryMode.init(rawValue:)) ?? .intentCommand
    }
}

/// What a collapsed bash row shows (bashCollapsedSummary.ts). The web's duration label is the
/// row's trailing value here, so it is not part of the summary.
enum BashCollapsedSummary: Equatable {
    case command(String)
    case intent(String)
    case intentCommand(intent: String, command: String)

    static func build(script: String, modelIntent: String?, displayName: String?, mode: BashSummaryMode) -> BashCollapsedSummary {
        switch mode {
        case .command:
            return .command(script)
        case .intent:
            return .intent(BashIntent.displayable(modelIntent, command: script) ?? BashIntent.intentOnlyFallback(displayName, command: script))
        case .intentCommand:
            guard let intent = BashIntent.displayable(modelIntent, command: script) else { return .command(script) }
            return .intentCommand(intent: intent, command: script)
        }
    }

    static func of(_ t: ToolCall, mode: BashSummaryMode) -> BashCollapsedSummary {
        let description = t.input["description"]?.string
        // bashInput.ts bashIntent: a bash-only call's description is its intent. A flat call's
        // `description` is only an alias of display_name.
        let intent = isBashOnlyInput(t.input) ? description : t.input["model_intent"]?.string
        return build(script: t.bashCommand,
                     modelIntent: intent, displayName: t.input["display_name"]?.string ?? description, mode: mode)
    }

    /// bashInput.ts StoredBashOnlyArgsSchema: exactly `{command, description, async_after_ms?}`.
    static func isBashOnlyInput(_ input: JSONValue) -> Bool {
        guard let o = input.object, o["command"]?.string != nil, o["description"]?.string != nil else { return false }
        return Set(o.keys).isSubset(of: ["command", "description", "async_after_ms"])
    }
}

/// The model's `model_intent`, cleaned up as sanitizeModelIntent does.
enum BashIntent {
    private static let durationToken = #"\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)"#
    private static let trailingDuration = try! NSRegularExpression(
        pattern: #"\s+for\s+"# + durationToken + #"(?:\s+"# + durationToken + #")?\.?$"#, options: [.caseInsensitive])
    private static let trailingUsing = try! NSRegularExpression(
        pattern: #"^(?:(.*)\s+)?using\s+(.+?)\.?$"#, options: [.caseInsensitive, .dotMatchesLineSeparators])
    private static let wrappingQuotes = try! NSRegularExpression(pattern: #"^([`'"])(.*)\1$"#, options: [.dotMatchesLineSeparators])
    /// Two passes catch nested echoes such as "doing work using cmd for 5s for 3m".
    private static let maxPasses = 2

    /// Models may echo `using <command>` and `for <duration>` although Xum shows both itself.
    static func sanitize(_ raw: String?, command: String) -> String? {
        guard let raw else { return nil }
        var intent = collapse(raw)
        guard !intent.isEmpty else { return nil }
        for _ in 0..<maxPasses {
            let before = intent
            intent = stripTrailingDuration(intent)
            intent = stripTrailingUsing(intent, command: command)
            intent = stripTrailingDuration(intent)
            if intent == before { break }
        }
        intent = intent.trimmingCharacters(in: .whitespacesAndNewlines)
        return intent.isEmpty ? nil : capitalize(intent)
    }

    /// The sanitized intent, or nil when it only restates the command.
    static func displayable(_ raw: String?, command: String) -> String? {
        guard let intent = sanitize(raw, command: command), normalized(intent) != normalized(command) else { return nil }
        return intent
    }

    static func intentOnlyFallback(_ displayName: String?, command: String) -> String {
        let name = displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !name.isEmpty, normalized(name) != normalized(command) { return capitalize(name) }
        return "Bash command"
    }

    private static func stripTrailingDuration(_ s: String) -> String {
        let range = NSRange(s.startIndex..., in: s)
        return trailingDuration.stringByReplacingMatches(in: s, range: range, withTemplate: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func stripTrailingUsing(_ s: String, command: String) -> String {
        guard let m = trailingUsing.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) else { return s }
        let prefix = group(m, 1, in: s).trimmingCharacters(in: .whitespacesAndNewlines)
        guard normalized(stripQuotes(group(m, 2, in: s))) == normalized(command) else { return s }
        return prefix
    }

    private static func stripQuotes(_ value: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let m = wrappingQuotes.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) else { return trimmed }
        return group(m, 2, in: trimmed).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func group(_ m: NSTextCheckingResult, _ i: Int, in s: String) -> String {
        Range(m.range(at: i), in: s).map { String(s[$0]) } ?? ""
    }

    private static func collapse(_ s: String) -> String {
        s.trimmingCharacters(in: .whitespacesAndNewlines).replacing(/\s+/, with: " ")
    }

    private static func normalized(_ s: String) -> String { collapse(s).lowercased() }

    private static func capitalize(_ s: String) -> String { s.prefix(1).uppercased() + s.dropFirst() }
}
