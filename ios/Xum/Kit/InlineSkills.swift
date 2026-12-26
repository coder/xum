import Foundation

/// Inline `$skill` references, as the web composer reads them (inlineSkillReferences.ts,
/// inlineSkillSuggestions.ts): the menu for the token at the cursor, and on send the skills the
/// message names. Offsets count Characters; the tokens are ASCII, so they match the web's.
nonisolated enum InlineSkills {
    struct Candidate: Equatable, Sendable {
        var name: String
        var range: Range<Int>
        /// A qualified `$plugin:skill` only: the bare `$plugin` at the same `$`, loaded when the
        /// qualified name is unknown (`$tdd:notes` is prose after `$tdd`).
        var fallback: String?
    }

    /// The `$partial` the cursor is in.
    struct Token: Equatable, Sendable {
        var partial: String
        var range: Range<Int>
    }

    /// An `agentSkillRefs` entry (AgentSkillReference).
    struct Ref: Equatable, Sendable {
        var skillName: String
        var scope: String
        var source: String

        var json: JSONValue { ["skillName": .string(skillName), "scope": .string(scope), "source": .string(source)] }

        init(skillName: String, scope: String, source: String) {
            self.skillName = skillName
            self.scope = scope
            self.source = source
        }

        init?(json v: JSONValue) {
            guard let name = v["skillName"]?.string, let scope = v["scope"]?.string, let source = v["source"]?.string else { return nil }
            self.init(skillName: name, scope: scope, source: source)
        }
    }

    // MARK: - Names

    /// SkillNameSchema.
    static func isSkillName(_ s: Substring) -> Bool {
        (1...64).contains(s.count) && s.wholeMatch(of: /[a-z0-9]+(?:-[a-z0-9]+)*/) != nil
    }

    /// isValidAgentPluginName.
    static func isPluginName(_ s: Substring) -> Bool {
        s.count <= 64 && s.wholeMatch(of: /(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?/) != nil
            && s.prefixMatch(of: /(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/) == nil
    }

    /// parseSkillLookupName: the plugin of a qualified `<plugin>:<skill>` and the skill name.
    static func lookup(_ name: String) -> (plugin: String?, skill: String)? {
        guard let colon = name.firstIndex(of: ":") else { return isSkillName(name[...]) ? (nil, name) : nil }
        let plugin = name[..<colon], skill = name[name.index(after: colon)...]
        return isPluginName(plugin) && isSkillName(skill) ? (String(plugin), String(skill)) : nil
    }

    /// findInvocableSkill: an exact name wins; `<plugin>:<skill>` also picks that plugin's skill
    /// when it is listed bare, under the typed name.
    static func find(_ skills: [InvocableSkill], _ name: String) -> InvocableSkill? {
        if let exact = skills.first(where: { $0.name == name }) { return exact }
        guard let l = lookup(name), let plugin = l.plugin,
              var listed = skills.first(where: { $0.pluginName == plugin && $0.name == l.skill }) else { return nil }
        listed.name = name
        return listed
    }

    // MARK: - Parsing

    private static func isStart(_ c: Character?) -> Bool { c.map { ("a"..."z").contains($0) } ?? false }

    private static func isContinuation(_ c: Character?) -> Bool {
        guard let c else { return false }
        return ("a"..."z").contains(c) || ("0"..."9").contains(c) || c == "-" || c == "_"
    }

    private static func isQualifiedChar(_ c: Character?) -> Bool { isContinuation(c) || c == "." || c == ":" }

    /// No word character or `$` right before the `$` (`a$b` and `$$b` are no references).
    private static func saneLeft(_ t: [Character], _ dollar: Int) -> Bool {
        guard dollar > 0 else { return true }
        let c = t[dollar - 1]
        return !(c == "$" || c == "_" || (c.isASCII && (c.isLetter || c.isNumber)))
    }

    /// Fenced code blocks and inline code spans (codeRanges.ts collectCodeRanges).
    static func codeRanges(_ t: [Character]) -> [Range<Int>] {
        func run(_ i: Int, _ c: Character) -> Int {
            var e = i
            while e < t.count, t[e] == c { e += 1 }
            return e - i
        }
        func lineEnd(_ i: Int) -> Int {
            var e = i
            while e < t.count, !t[e].isNewline { e += 1 }
            return e
        }
        func nextLine(_ i: Int) -> Int { min(t.count, lineEnd(i) + 1) }
        func fence(_ i: Int) -> (char: Character, length: Int, start: Int)? {
            guard i == 0 || t[i - 1].isNewline else { return nil }
            var s = i
            while s - i < 3, s < t.count, t[s] == " " { s += 1 }
            guard s < t.count, t[s] == "`" || t[s] == "~" else { return nil }
            let n = run(s, t[s])
            return n >= 3 ? (t[s], n, s) : nil
        }
        var ranges: [Range<Int>] = []
        var i = 0
        while i < t.count {
            if let open = fence(i) {
                let start = i
                i = nextLine(i)
                while i < t.count {
                    if let close = fence(i), close.char == open.char, close.length >= open.length,
                       t[(close.start + close.length)..<lineEnd(i)].allSatisfy({ $0 == " " || $0 == "\t" }) {
                        i = close.start + close.length
                        break
                    }
                    i = nextLine(i)
                }
                ranges.append(start..<i)
                continue
            }
            if t[i].isNewline { i += 1; continue }
            guard t[i] == "`" else { i += 1; continue }
            let start = i, n = run(i, "`")
            i += n
            var j = i, end: Int?
            while j < t.count, !t[j].isNewline {
                guard t[j] == "`" else { j += 1; continue }
                let m = run(j, "`")
                j += m
                // A code span closes only on the first backtick run of its own length.
                if m == n { end = j; break }
            }
            if let end {
                ranges.append(start..<end)
                i = end
            } else if n > 1 {
                ranges.append(start..<lineEnd(i))
                i = lineEnd(i)
            }
        }
        return ranges
    }

    /// The `<plugin>:<skill>` lookup name right after a `$`, or nil.
    private static func qualified(_ t: [Character], _ start: Int) -> String? {
        guard start < t.count, isStart(t[start]) else { return nil }
        var i = start + 1
        while i < t.count, t[i] == "." || t[i] == "-" || ("a"..."z").contains(t[i]) || ("0"..."9").contains(t[i]) { i += 1 }
        guard i < t.count, t[i] == ":" else { return nil }
        let skillStart = i + 1
        i = skillStart
        while i < t.count, t[i] == "-" || ("a"..."z").contains(t[i]) || ("0"..."9").contains(t[i]) { i += 1 }
        // `_` continues a token but is no name character: `$pstack:tdd_notes` names nothing.
        guard i > skillStart, i == t.count || t[i] != "_" else { return nil }
        var token = String(t[start..<i])
        while token.hasSuffix("-") { token.removeLast() }
        return lookup(token)?.plugin != nil ? token : nil
    }

    /// Every `$skill` and `$plugin:skill` outside code, in order (extractInlineSkillReferenceCandidates).
    static func candidates(_ text: String) -> [Candidate] {
        guard text.contains("$") else { return [] }
        let t = Array(text)
        let code = codeRanges(t)
        var out: [Candidate] = []
        var i = 0, next = 0
        while i < t.count {
            // The ranges are sorted and disjoint: one pass over them keeps the scan linear.
            while next < code.count, code[next].upperBound <= i { next += 1 }
            if next < code.count, code[next].contains(i) { i = code[next].upperBound; continue }
            guard t[i] == "$", saneLeft(t, i), i + 1 < t.count, isStart(t[i + 1]) else { i += 1; continue }
            var end = i + 2
            while end < t.count, isContinuation(t[end]) { end += 1 }
            let rawEnd = end
            var name = String(t[(i + 1)..<end])
            if name.hasSuffix("-") { name.removeLast(); end -= 1 }
            let bare = isSkillName(name[...]) ? Candidate(name: name, range: i..<end) : nil
            var candidate = bare
            if let q = qualified(t, i + 1) {
                candidate = Candidate(name: q, range: i..<(i + 1 + q.count), fallback: bare?.name)
            }
            if let candidate { out.append(candidate) }
            i = max(rawEnd, candidate?.range.upperBound ?? rawEnd)
        }
        return out
    }

    /// The `$partial` around `cursor`, outside code (findInlineSkillReferenceAtCursor).
    static func token(in text: String, cursor: Int) -> Token? {
        let t = Array(text)
        guard (0...t.count).contains(cursor), text.contains("$") else { return nil }
        if codeRanges(t).contains(where: { cursor > $0.lowerBound && cursor < $0.upperBound }) { return nil }
        func match(_ isChar: (Character?) -> Bool, _ valid: (Substring) -> Bool) -> Token? {
            var start = cursor
            while start > 0, isChar(t[start - 1]) { start -= 1 }
            guard start > 0, t[start - 1] == "$", saneLeft(t, start - 1) else { return nil }
            var end = cursor
            while end < t.count, isChar(t[end]) { end += 1 }
            let partial = String(t[start..<end])
            return valid(partial[...]) ? Token(partial: partial, range: (start - 1)..<end) : nil
        }
        return match(isQualifiedChar) { p in p.wholeMatch(of: /[a-z][a-z0-9.-]*:[a-z0-9-]*/) != nil }
            ?? match(isContinuation) { p in p.isEmpty || (isStart(p.first) && p.dropFirst().allSatisfy { c in isContinuation(c) }) }
    }

    // MARK: - Menu

    /// getInlineSkillSuggestions: the user-invocable skills whose name or a segment of it starts
    /// with the partial, best match first.
    static func suggestions(_ partial: String, skills: [InvocableSkill]) -> [SlashSuggestion] {
        SlashCommands.rankedByName(skills.filter { $0.userInvocable != false }, partial, name: \.name).map {
            SlashSuggestion(id: "inline-skill:\($0.name)", display: "$\($0.name)", description: $0.description, replacement: "$\($0.name)")
        }
    }

    /// applyComposerSuggestion for an inline token: the pick replaces the token, followed by a
    /// space unless whitespace, punctuation or a closer already follows. Returns the cursor after it.
    static func apply(_ s: SlashSuggestion, token: Token, to text: String) -> (text: String, cursor: Int) {
        let t = Array(text)
        let after = t[token.range.upperBound...]
        let trailing = after.first.map { $0.isWhitespace || ".,;:!?)]}>\"'`".contains($0) } == true ? "" : " "
        let next = String(t[..<token.range.lowerBound]) + s.replacement + trailing + String(after)
        return (next, token.range.lowerBound + s.replacement.count + trailing.count)
    }

    // MARK: - Send

    /// The skills the message names, as inline refs (resolveInlineSkillReferences): each name
    /// once, a skill the user cannot invoke counts as missing, and unknown names are dropped.
    /// The web also asks the backend about a name its list lacks; this reads the loaded list only.
    static func refs(in text: String, skills: [InvocableSkill]) -> [Ref] {
        let invocable = skills.filter { $0.userInvocable != false }
        var seen = Set<String>()
        var refs: [Ref] = []
        for c in candidates(text) where seen.insert(c.name).inserted {
            guard let skill = find(invocable, c.name) ?? proseFallback(c, listed: skills, invocable: invocable) else { continue }
            refs.append(Ref(skillName: skill.name, scope: skill.scope, source: "inline"))
        }
        return dedupe(refs)
    }

    /// `$tdd:notes` loads `tdd` only when no listed skill belongs to a plugin `tdd`, invocable or
    /// not: for a known plugin the user meant one of its skills.
    private static func proseFallback(_ c: Candidate, listed: [InvocableSkill], invocable: [InvocableSkill]) -> InvocableSkill? {
        guard let fallback = c.fallback, let plugin = lookup(c.name)?.plugin,
              !listed.contains(where: { $0.pluginName == plugin }) else { return nil }
        return find(invocable, fallback)
    }

    /// dedupeAgentSkillRefs: the first ref per skill. A slash invocation's own ref comes first, so
    /// it wins over a `$` naming the same skill, as the web's rule has it.
    static func dedupe(_ refs: [Ref]) -> [Ref] {
        var seen = Set<String>()
        return refs.filter { seen.insert($0.skillName).inserted }
    }

    /// withAgentSkillRefs: `metadata` with `refs` added to its own; a plain message without
    /// metadata gets `normal` metadata. Nil when there is nothing to send.
    static func metadata(_ metadata: JSONValue?, adding refs: [Ref]) -> JSONValue? {
        let existing = (metadata?["agentSkillRefs"]?.array ?? []).compactMap(Ref.init(json:))
        guard !refs.isEmpty || !existing.isEmpty else { return metadata }
        var meta = metadata?.object ?? ["type": "normal"]
        meta["agentSkillRefs"] = .array(dedupe(existing + refs).map(\.json))
        return .object(meta)
    }
}
