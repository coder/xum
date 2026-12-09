import Foundation
import Observation

/// `@file` path completion in the composer, matching the web's `atMentions.ts` and
/// `useComposerSuggestions.ts`: token boundaries (skipping code spans, fenced blocks, URLs, emails,
/// and `#L...` line ranges), trailing punctuation stripping, suggestion formatting, and insertion
/// with a trailing space. Offsets count Characters.
nonisolated enum FileCompletions {
    /// The `@query` the caret sits in.
    struct Token: Equatable, Hashable, Sendable {
        var query: String
        /// Covers the leading `@` through the end of `query` (excludes trailing punctuation).
        var range: Range<Int>
    }

    /// Where `getFileCompletions` runs: a workspace chat or a new-chat project.
    enum Scope: Equatable, Hashable, Sendable {
        case workspace(String)
        case project(String)
    }

    static let defaultLimit = 20

    private static let trailingASCII: Set<Character> = Set("(){}<>,.;:!?\"'`]*_")
    private static let emphasisChars: Set<Character> = Set("*_~")

    /// An `@` starts a mention unless a name character (letter, combining mark, digit, `.`, `+`,
    /// `-`, `/` or `\`) precedes it, looking past Markdown emphasis (`*`, `_`, `~`).
    private static func isNameChar(_ c: Character) -> Bool {
        if c == "." || c == "+" || c == "-" || c == "/" || c == "\\" { return true }
        return c.unicodeScalars.first.map { s in
            switch s.properties.generalCategory {
            case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
                 .nonspacingMark, .spacingMark, .enclosingMark,
                 .decimalNumber, .letterNumber, .otherNumber:
                true
            default:
                false
            }
        } ?? false
    }

    private static func opensMention(_ chars: [Character], at index: Int) -> Bool {
        guard chars[index] == "@" else { return false }
        var prev = index - 1
        while prev >= 0, emphasisChars.contains(chars[prev]) { prev -= 1 }
        guard prev >= 0 else { return true }
        return !isNameChar(chars[prev])
    }

    private static func isTrailingPunctuation(_ c: Character) -> Bool {
        if trailingASCII.contains(c) { return true }
        if c.isASCII { return false }
        return c.unicodeScalars.allSatisfy { s in
            switch s.properties.generalCategory {
            case .connectorPunctuation, .dashPunctuation, .openPunctuation, .closePunctuation,
                 .initialPunctuation, .finalPunctuation, .otherPunctuation, .format:
                true
            default:
                false
            }
        }
    }

    private static func stripTrailingPunctuation(_ chars: [Character], start: Int, end rawEnd: Int) -> Int {
        var end = rawEnd
        while end > start {
            let c = chars[end - 1]
            let strips: Bool
            if c == "~" {
                let prevTilde = end - 2 >= start && chars[end - 2] == "~"
                let nextTilde = end < rawEnd && chars[end] == "~"
                strips = prevTilde || nextTilde
            } else {
                strips = isTrailingPunctuation(c)
            }
            if !strips { break }
            end -= 1
        }
        return end
    }

    /// URL ranges (`scheme://...` to whitespace) so an `@` inside a URL starts no mention.
    private static func urlRanges(_ chars: [Character]) -> [Range<Int>] {
        func isSchemeChar(_ c: Character) -> Bool {
            c.isASCII && (c.isLetter || c.isNumber || c == "+" || c == "." || c == "-")
        }
        func isSchemeLetter(_ c: Character) -> Bool {
            c.isASCII && c.isLetter
        }
        var ranges: [Range<Int>] = []
        var i = 0
        while i < chars.count {
            if !isSchemeChar(chars[i]) { i += 1; continue }
            let runStart = i
            var hasLetter = false
            while i < chars.count, isSchemeChar(chars[i]) {
                if isSchemeLetter(chars[i]) { hasLetter = true }
                i += 1
            }
            if hasLetter, i + 2 < chars.count, chars[i] == ":", chars[i + 1] == "/", chars[i + 2] == "/" {
                var end = i + 3
                while end < chars.count, !chars[end].isWhitespace { end += 1 }
                ranges.append(runStart..<end)
                i = end
            }
        }
        return ranges
    }

    /// Active `@file` token under `cursor` (findAtMentionAtCursor). Returns nil when outside bounds,
    /// inside code/URL, after a name character, or when the token already has a `#` line fragment.
    static func token(in text: String, cursor: Int) -> Token? {
        guard text.contains("@") else { return nil }
        let chars = Array(text)
        guard (0...chars.count).contains(cursor) else { return nil }

        var masked = chars
        for r in InlineSkills.codeRanges(chars) {
            for i in r { masked[i] = " " }
        }
        for r in urlRanges(chars) {
            for i in r { masked[i] = " " }
        }

        var starts: [Int] = []
        for i in 0..<masked.count where opensMention(masked, at: i) {
            starts.append(i)
        }
        guard !starts.isEmpty else { return nil }

        for (pos, atIndex) in starts.enumerated() {
            let limit = pos + 1 < starts.count ? starts[pos + 1] : chars.count
            var rawEnd = atIndex + 1
            while rawEnd < limit, !chars[rawEnd].isWhitespace { rawEnd += 1 }
            guard cursor > atIndex && cursor <= rawEnd else { continue }
            let tokenEnd = stripTrailingPunctuation(chars, start: atIndex + 1, end: rawEnd)
            let tokenChars = chars[(atIndex + 1)..<tokenEnd]
            if tokenChars.contains("#") { return nil }
            return Token(query: String(tokenChars), range: atIndex..<tokenEnd)
        }
        return nil
    }

    /// Description shown under a file path row (`useComposerSuggestions.ts` `fileType`).
    static func fileType(_ path: String) -> String {
        if path.hasSuffix("/") { return "Directory" }
        let lastDot = path.lastIndex(of: ".")
        let lastSlash = path.lastIndex(of: "/")
        if let lastDot, (lastSlash == nil || lastDot > lastSlash!), path.index(after: lastDot) < path.endIndex {
            return path[path.index(after: lastDot)...].uppercased()
        }
        return "File"
    }

    /// Converts backend `paths` into `SlashSuggestion` rows, dropping paths with whitespace.
    static func suggestions(from paths: [String]) -> [SlashSuggestion] {
        paths.filter { !$0.contains(where: \.isWhitespace) }.map { path in
            SlashSuggestion(id: "file:\(path)", display: path, description: fileType(path), replacement: "@\(path)")
        }
    }

    /// Replaces `token` with `suggestion.replacement` followed by a trailing space, matching
    /// `applyComposerSuggestion` for `token.kind === "file"`.
    static func apply(_ suggestion: SlashSuggestion, token: Token, to text: String) -> (text: String, cursor: Int) {
        let chars = Array(text)
        let lower = max(0, min(token.range.lowerBound, chars.count))
        let upper = max(lower, min(token.range.upperBound, chars.count))
        let before = String(chars[..<lower])
        let after = String(chars[upper...])
        let next = before + suggestion.replacement + " " + after
        return (next, lower + suggestion.replacement.count + 1)
    }
}

/// `.task(id:)` identity for a composer's `@file` completion lookup.
nonisolated struct FileCompletionTaskKey: Equatable, Hashable, Sendable {
    var server: String?
    var scope: FileCompletions.Scope?
    var token: FileCompletions.Token?
}

/// Fetches `@file` completions for one composer and discards stale or cross-scope replies.
@MainActor @Observable
final class FileCompletionLoader {
    typealias Call = @MainActor (String, JSONValue) async throws -> JSONValue

    private struct Key: Equatable {
        var server: String?
        var scope: FileCompletions.Scope
        var token: FileCompletions.Token
    }

    private var key: Key?
    private var rows: [SlashSuggestion] = []
    private var requestId = 0
    @ObservationIgnored private var call: Call?

    init(call: Call? = nil) {
        self.call = call
    }

    func setClient(_ client: APIClient?) {
        if let client {
            call = { proc, body in try await client.call(proc, body) }
        } else {
            call = nil
        }
    }

    func suggestions(for scope: FileCompletions.Scope?, token: FileCompletions.Token?, server: String? = nil) -> [SlashSuggestion] {
        guard let scope, let token, key == Key(server: server, scope: scope, token: token) else { return [] }
        return rows
    }

    func clear() {
        requestId += 1
        if key != nil || !rows.isEmpty {
            key = nil
            rows = []
        }
    }

    func fetch(scope: FileCompletions.Scope?, token: FileCompletions.Token?, server: String? = nil) async {
        guard let scope, let token, let call else {
            clear()
            return
        }
        let target = Key(server: server, scope: scope, token: token)
        requestId += 1
        let id = requestId
        let procedure: String
        let body: JSONValue
        switch scope {
        case .workspace(let workspaceId):
            procedure = "workspace/getFileCompletions"
            body = ["workspaceId": .string(workspaceId), "query": .string(token.query), "limit": .number(Double(FileCompletions.defaultLimit))]
        case .project(let projectPath):
            procedure = "projects/getFileCompletions"
            body = ["projectPath": .string(projectPath), "query": .string(token.query), "limit": .number(Double(FileCompletions.defaultLimit))]
        }
        do {
            let result = try await call(procedure, body)
            guard !Task.isCancelled, requestId == id else { return }
            let paths = (result["paths"]?.array ?? []).compactMap(\.string)
            key = target
            rows = FileCompletions.suggestions(from: paths)
        } catch {
            guard !Task.isCancelled, requestId == id else { return }
            key = target
            rows = []
        }
    }
}
