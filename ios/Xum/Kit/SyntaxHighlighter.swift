import Foundation

/// A small native tokenizer for fenced code and diff lines. It knows each language's comments,
/// strings, keywords and numbers, which is what readers scan for; it is not a grammar engine
/// (the web's shiki would need a JavaScript engine in the app).
nonisolated enum SyntaxLanguage: String, CaseIterable, Sendable {
    case swift, typescript, javascript, python, go, rust, bash, json, yaml, diff, html, css, sql

    /// The language of a fence info string (` ```tsx title=x ` → typescript), nil for plain text.
    init?(fence: String) {
        let word = fence.trimmingCharacters(in: .whitespaces).split(whereSeparator: { $0 == " " || $0 == "{" || $0 == "," }).first
        guard let word, let lang = Self.aliases[word.lowercased()] else { return nil }
        self = lang
    }

    /// The language of a file path, by extension.
    init?(path: String) {
        let name = (path as NSString).lastPathComponent.lowercased()
        if name == "dockerfile" || name == "makefile" { return nil }
        let ext = (name as NSString).pathExtension
        guard !ext.isEmpty, let lang = Self.aliases[ext] else { return nil }
        self = lang
    }

    private static let aliases: [String: SyntaxLanguage] = [
        "swift": .swift,
        "ts": .typescript, "typescript": .typescript, "tsx": .typescript, "mts": .typescript, "cts": .typescript,
        "js": .javascript, "javascript": .javascript, "jsx": .javascript, "mjs": .javascript, "cjs": .javascript,
        "py": .python, "python": .python, "python3": .python,
        "go": .go, "golang": .go,
        "rs": .rust, "rust": .rust,
        "sh": .bash, "bash": .bash, "zsh": .bash, "shell": .bash, "console": .bash, "shellscript": .bash,
        "json": .json, "jsonc": .json, "json5": .json,
        "yaml": .yaml, "yml": .yaml,
        "diff": .diff, "patch": .diff,
        "html": .html, "htm": .html, "xml": .html, "svg": .html, "vue": .html,
        "css": .css, "scss": .css, "less": .css,
        "sql": .sql, "psql": .sql, "postgresql": .sql, "mysql": .sql, "sqlite": .sql,
    ]
}

nonisolated struct SyntaxToken: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case plain, keyword, string, comment, number, type, property, tag, variable, inserted, deleted, meta
    }
    var kind: Kind
    var text: String
}

nonisolated enum SyntaxHighlighter {
    /// Tokens whose texts concatenate back to `code`.
    static func tokenize(_ code: String, language: SyntaxLanguage) -> [SyntaxToken] {
        var s = Scanner(Array(code.unicodeScalars))
        switch language {
        case .diff: s.diff()
        case .yaml: s.yaml()
        case .html: s.html()
        default: s.code(Grammar.of(language))
        }
        return s.tokens
    }

    struct Grammar {
        var lineComments: [String] = []
        var blockComment: (String, String)?
        var quotes: Set<Unicode.Scalar> = ["\"", "'"]
        var tripleQuotes = false
        var keywords: Set<String> = []
        var constants: Set<String> = []
        var caseInsensitive = false
        /// Capitalized identifiers are types (Swift, TS, Go, Rust).
        var capitalizedTypes = true
        /// `#` starts a comment only at a word start (bash: `$#`, `a#b` are not comments).
        var hashNeedsWordStart = false
        var shellVariables = false
        /// A string directly followed by `:` is a key (JSON).
        var keyStrings = false
        /// `name:` inside braces is a property (CSS).
        var cssProperties = false
        var rustChars = false

        static func of(_ lang: SyntaxLanguage) -> Grammar {
            switch lang {
            case .swift:
                return Grammar(lineComments: ["//"], blockComment: ("/*", "*/"), quotes: ["\""], tripleQuotes: true, keywords: [
                    "actor", "any", "as", "associatedtype", "async", "await", "break", "case", "catch", "class", "continue", "default",
                    "defer", "deinit", "do", "else", "enum", "extension", "fallthrough", "fileprivate", "final", "for", "func", "guard",
                    "if", "import", "in", "init", "inout", "internal", "is", "lazy", "let", "mutating", "nonisolated", "open",
                    "operator", "override", "private", "protocol", "public", "repeat", "rethrows", "return", "self", "Self", "some",
                    "static", "struct", "subscript", "super", "switch", "throw", "throws", "try", "typealias", "var", "weak", "where", "while",
                ], constants: ["true", "false", "nil"])
            case .typescript, .javascript:
                return Grammar(lineComments: ["//"], blockComment: ("/*", "*/"), quotes: ["\"", "'", "`"], keywords: [
                    "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "declare",
                    "default", "delete", "do", "else", "enum", "export", "extends", "finally", "for", "from", "function", "get", "if",
                    "implements", "import", "in", "infer", "instanceof", "interface", "keyof", "let", "namespace", "new", "of",
                    "private", "protected", "public", "readonly", "return", "satisfies", "set", "static", "super", "switch", "this",
                    "throw", "try", "type", "typeof", "var", "void", "while", "with", "yield",
                ], constants: ["true", "false", "null", "undefined", "NaN", "Infinity"])
            case .python:
                return Grammar(lineComments: ["#"], quotes: ["\"", "'"], tripleQuotes: true, keywords: [
                    "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else", "except",
                    "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "match", "nonlocal", "not", "or", "pass",
                    "raise", "return", "self", "try", "while", "with", "yield",
                ], constants: ["True", "False", "None"])
            case .go:
                return Grammar(lineComments: ["//"], blockComment: ("/*", "*/"), quotes: ["\"", "'", "`"], keywords: [
                    "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for", "func", "go", "goto",
                    "if", "import", "interface", "map", "package", "range", "return", "select", "struct", "switch", "type", "var",
                ], constants: ["true", "false", "nil", "iota"])
            case .rust:
                return Grammar(lineComments: ["//"], blockComment: ("/*", "*/"), quotes: ["\""], keywords: [
                    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern", "fn", "for", "if",
                    "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static",
                    "struct", "super", "trait", "type", "unsafe", "use", "where", "while",
                ], constants: ["true", "false", "None", "Some", "Ok", "Err"], rustChars: true)
            case .bash:
                return Grammar(lineComments: ["#"], quotes: ["\"", "'"], keywords: [
                    "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if", "in", "local", "readonly",
                    "return", "select", "set", "then", "unset", "until", "while",
                ], capitalizedTypes: false, hashNeedsWordStart: true, shellVariables: true)
            case .json:
                return Grammar(lineComments: ["//"], blockComment: ("/*", "*/"), quotes: ["\""], constants: ["true", "false", "null"],
                               capitalizedTypes: false, keyStrings: true)
            case .css:
                return Grammar(blockComment: ("/*", "*/"), quotes: ["\"", "'"], keywords: ["important"], capitalizedTypes: false, cssProperties: true)
            case .sql:
                return Grammar(lineComments: ["--"], blockComment: ("/*", "*/"), quotes: ["'", "\""], keywords: [
                    "add", "all", "alter", "and", "as", "asc", "begin", "between", "by", "case", "check", "column", "commit", "constraint",
                    "create", "cross", "database", "default", "delete", "desc", "distinct", "drop", "else", "end", "exists", "foreign",
                    "from", "full", "group", "having", "if", "in", "index", "inner", "insert", "into", "is", "join", "key", "left",
                    "like", "limit", "not", "offset", "on", "or", "order", "outer", "primary", "references", "returning", "right",
                    "rollback", "select", "set", "table", "then", "transaction", "union", "unique", "update", "values", "view", "when",
                    "where", "with",
                ], constants: ["true", "false", "null"], caseInsensitive: true, capitalizedTypes: false)
            case .diff, .yaml, .html:
                return Grammar()
            }
        }
    }

    private struct Scanner {
        let c: [Unicode.Scalar]
        var i = 0
        var tokens: [SyntaxToken] = []

        init(_ c: [Unicode.Scalar]) { self.c = c }

        var atEnd: Bool { i >= c.count }

        func at(_ k: Int) -> Unicode.Scalar? { k < c.count ? c[k] : nil }

        func starts(_ s: String, at k: Int) -> Bool {
            var j = k
            for u in s.unicodeScalars {
                guard j < c.count, c[j] == u else { return false }
                j += 1
            }
            return true
        }

        mutating func emit(_ kind: SyntaxToken.Kind, from start: Int) {
            guard i > start else { return }
            var v = String.UnicodeScalarView()
            v.append(contentsOf: c[start..<i])
            let text = String(v)
            if let last = tokens.last, last.kind == kind {
                tokens[tokens.count - 1].text += text
            } else {
                tokens.append(SyntaxToken(kind: kind, text: text))
            }
        }

        mutating func untilLineEnd() {
            while i < c.count, c[i] != "\n" { i += 1 }
        }

        static func isIdentStart(_ u: Unicode.Scalar) -> Bool { u == "_" || u.properties.isAlphabetic }
        static func isIdent(_ u: Unicode.Scalar) -> Bool { isIdentStart(u) || ("0"..."9").contains(u) }
        static func isDigit(_ u: Unicode.Scalar?) -> Bool { u.map { ("0"..."9").contains($0) } ?? false }

        // MARK: Code

        mutating func code(_ g: Grammar) {
            var braceDepth = 0
            while !atEnd {
                let start = i
                let u = c[i]
                if let (open, close) = g.blockComment, starts(open, at: i) {
                    i += open.unicodeScalars.count
                    while !atEnd, !starts(close, at: i) { i += 1 }
                    i = min(c.count, i + close.unicodeScalars.count)
                    emit(.comment, from: start)
                } else if let lc = g.lineComments.first(where: { starts($0, at: i) }),
                          !(g.hashNeedsWordStart && lc == "#" && start > 0 && !c[start - 1].properties.isWhitespace && c[start - 1] != ";") {
                    untilLineEnd()
                    emit(.comment, from: start)
                } else if g.quotes.contains(u), !(g.rustChars && u == "'") {
                    string(quote: u, triple: g.tripleQuotes, escapes: !(g.shellVariables && u == "'"))
                    var j = i
                    while j < c.count, c[j] == " " { j += 1 }
                    emit(g.keyStrings && at(j) == ":" ? .property : .string, from: start)
                } else if g.rustChars, u == "'" {
                    // A char literal ('a', '\n') closes within a few scalars; a lifetime ('a) does not.
                    let close = at(i + 1) == "\\" ? (i + 2..<min(i + 12, c.count)).first(where: { c[$0] == "'" }) : (at(i + 2) == "'" ? i + 2 : nil)
                    if let close {
                        i = close + 1
                        emit(.string, from: start)
                    } else {
                        i += 1
                        while !atEnd, Self.isIdent(c[i]) { i += 1 }
                        emit(.meta, from: start)
                    }
                } else if g.shellVariables, u == "$", let n = at(i + 1), Self.isIdentStart(n) || n == "{" || n == "(" || Self.isDigit(n) || "@#?*!$".unicodeScalars.contains(n) {
                    i += 1
                    if c[i] == "{" {
                        while !atEnd, c[i] != "}" { i += 1 }
                        i = min(c.count, i + 1)
                    } else if c[i] == "(" {
                        i += 1
                    } else if Self.isIdentStart(c[i]) {
                        while !atEnd, Self.isIdent(c[i]) { i += 1 }
                    } else {
                        i += 1
                    }
                    emit(.variable, from: start)
                } else if Self.isDigit(u) || (u == "." && Self.isDigit(at(i + 1))) {
                    number()
                    emit(.number, from: start)
                } else if g.cssProperties, u == "#", let n = at(i + 1), n.properties.isASCIIHexDigit, braceDepth > 0 {
                    i += 1
                    while !atEnd, c[i].properties.isASCIIHexDigit { i += 1 }
                    emit(.number, from: start)
                } else if Self.isIdentStart(u) || (g.cssProperties && (u == "@" || (u == "-" && at(i + 1).map(Self.isIdentStart) == true))) {
                    i += 1
                    while !atEnd, Self.isIdent(c[i]) || (g.cssProperties && c[i] == "-") { i += 1 }
                    var v = String.UnicodeScalarView()
                    v.append(contentsOf: c[start..<i])
                    let word = String(v)
                    let key = g.caseInsensitive ? word.lowercased() : word
                    var j = i
                    while j < c.count, c[j] == " " { j += 1 }
                    let kind: SyntaxToken.Kind
                    if g.cssProperties {
                        kind = word.hasPrefix("@") ? .keyword : braceDepth > 0 && at(j) == ":" ? .property : .plain
                    } else if g.keywords.contains(key) {
                        kind = .keyword
                    } else if g.constants.contains(key) {
                        kind = .number
                    } else if g.capitalizedTypes, let f = word.unicodeScalars.first, f.properties.isUppercase {
                        kind = .type
                    } else {
                        kind = .plain
                    }
                    emit(kind, from: start)
                } else {
                    if u == "{" { braceDepth += 1 } else if u == "}" { braceDepth = max(0, braceDepth - 1) }
                    i += 1
                    emit(.plain, from: start)
                }
            }
        }

        mutating func string(quote q: Unicode.Scalar, triple: Bool, escapes: Bool) {
            let isTriple = triple && at(i + 1) == q && at(i + 2) == q
            i += isTriple ? 3 : 1
            while !atEnd {
                let u = c[i]
                if escapes, u == "\\" {
                    i = min(c.count, i + 2)
                } else if isTriple {
                    if u == q, at(i + 1) == q, at(i + 2) == q { i += 3; return }
                    i += 1
                } else if u == q {
                    i += 1
                    return
                } else if u == "\n", q != "`" {
                    // An unclosed quote ends at the line end instead of coloring the rest of the block.
                    return
                } else {
                    i += 1
                }
            }
        }

        mutating func number() {
            if c[i] == "0", let x = at(i + 1), x == "x" || x == "X" || x == "b" || x == "B" || x == "o" {
                i += 2
                while !atEnd, c[i].properties.isASCIIHexDigit || c[i] == "_" { i += 1 }
                return
            }
            while !atEnd, Self.isDigit(c[i]) || c[i] == "_" || (c[i] == "." && Self.isDigit(at(i + 1))) { i += 1 }
            if !atEnd, c[i] == "e" || c[i] == "E", Self.isDigit(at(i + 1)) || ((at(i + 1) == "-" || at(i + 1) == "+") && Self.isDigit(at(i + 2))) {
                i += 2
                while !atEnd, Self.isDigit(c[i]) { i += 1 }
            }
            // Units and suffixes (px, ms, u64, n) stay part of the number.
            while !atEnd, c[i].properties.isAlphabetic || c[i] == "%" { i += 1 }
        }

        // MARK: Line languages

        mutating func diff() {
            while !atEnd {
                let start = i
                let kind: SyntaxToken.Kind
                if starts("+++", at: i) || starts("---", at: i) || starts("diff ", at: i) || starts("index ", at: i) || starts("@@", at: i) {
                    kind = .meta
                } else if c[i] == "+" {
                    kind = .inserted
                } else if c[i] == "-" {
                    kind = .deleted
                } else {
                    kind = .plain
                }
                untilLineEnd()
                emit(kind, from: start)
                if !atEnd { let s = i; i += 1; emit(.plain, from: s) }
            }
        }

        mutating func yaml() {
            var lineStart = true
            while !atEnd {
                let start = i
                let u = c[i]
                if u == "#", start == 0 || c[start - 1] == " " || c[start - 1] == "\t" || c[start - 1] == "\n" {
                    untilLineEnd()
                    emit(.comment, from: start)
                } else if u == "\"" || u == "'" {
                    string(quote: u, triple: false, escapes: u == "\"")
                    emit(.string, from: start)
                    lineStart = false
                } else if lineStart, u != " ", u != "\t", u != "-", u != "\n" {
                    // A key runs to `: ` or `:` at the line end; anything else on the line is a value.
                    var j = i
                    while j < c.count, c[j] != "\n", !(c[j] == ":" && (j + 1 == c.count || c[j + 1] == " " || c[j + 1] == "\n")), !(c[j] == " " && at(j + 1) == "#") { j += 1 }
                    if j == i {
                        i += 1
                        emit(.plain, from: start)
                    } else if j < c.count, c[j] == ":" {
                        i = j
                        emit(.property, from: start)
                    } else {
                        value(until: j)
                    }
                    lineStart = false
                } else if u == "\n" {
                    i += 1
                    emit(.plain, from: start)
                    lineStart = true
                } else if !lineStart, u != " ", u != "\t", u != ":", u != "-" || !(at(i + 1) == " ") {
                    var j = i
                    while j < c.count, c[j] != "\n", !(c[j] == " " && at(j + 1) == "#") { j += 1 }
                    value(until: j)
                } else {
                    i += 1
                    emit(.plain, from: start)
                }
            }
        }

        private mutating func value(until end: Int) {
            let start = i
            var v = String.UnicodeScalarView()
            v.append(contentsOf: c[start..<end])
            let word = String(v).trimmingCharacters(in: .whitespaces)
            i = end
            if ["true", "false", "null", "yes", "no", "~"].contains(word.lowercased()) || Double(word) != nil {
                emit(.number, from: start)
            } else {
                emit(.plain, from: start)
            }
        }

        mutating func html() {
            while !atEnd {
                let start = i
                if starts("<!--", at: i) {
                    while !atEnd, !starts("-->", at: i) { i += 1 }
                    i = min(c.count, i + 3)
                    emit(.comment, from: start)
                } else if c[i] == "<", let n = at(i + 1), Self.isIdentStart(n) || n == "/" || n == "!" || n == "?" {
                    i += n == "/" || n == "!" || n == "?" ? 2 : 1
                    while !atEnd, Self.isIdent(c[i]) || c[i] == "-" || c[i] == ":" { i += 1 }
                    emit(.tag, from: start)
                    attributes()
                } else {
                    while !atEnd, c[i] != "<" { i += 1 }
                    if i == start { i += 1 }
                    emit(.plain, from: start)
                }
            }
        }

        private mutating func attributes() {
            while !atEnd {
                let start = i
                let u = c[i]
                if u == ">" || (u == "/" && at(i + 1) == ">") || (u == "?" && at(i + 1) == ">") {
                    i += u == ">" ? 1 : 2
                    emit(.tag, from: start)
                    return
                } else if u == "\"" || u == "'" {
                    string(quote: u, triple: false, escapes: false)
                    emit(.string, from: start)
                } else if Self.isIdentStart(u) {
                    while !atEnd, Self.isIdent(c[i]) || c[i] == "-" || c[i] == ":" { i += 1 }
                    emit(.property, from: start)
                } else {
                    i += 1
                    emit(.plain, from: start)
                }
            }
        }
    }
}
