import Testing
@testable import Xum

struct SyntaxHighlighterTests {
    private func kinds(_ code: String, _ lang: SyntaxLanguage) -> [(SyntaxToken.Kind, String)] {
        SyntaxHighlighter.tokenize(code, language: lang).map { ($0.kind, $0.text) }
    }

    private func kind(of piece: String, in code: String, _ lang: SyntaxLanguage) -> SyntaxToken.Kind? {
        SyntaxHighlighter.tokenize(code, language: lang).first { $0.text.contains(piece) }?.kind
    }

    @Test(arguments: SyntaxLanguage.allCases)
    func tokensConcatenateToTheInput(_ lang: SyntaxLanguage) {
        let code = "let a = \"x // y\" /* c */ # z\n'q' `t ${b}` 0x1F <a href=\"u\">1.5e3</a> $HOME\n+ add\n- del\nkey: 'v' # note\n\u{1F600} \"unterminated\n"
        #expect(SyntaxHighlighter.tokenize(code, language: lang).map(\.text).joined() == code)
    }

    @Test func commentMarkersInsideStringsStayStrings() {
        #expect(kind(of: "http://x", in: #"let u = "http://x" // real"#, .swift) == .string)
        #expect(kind(of: "// real", in: #"let u = "http://x" // real"#, .swift) == .comment)
        #expect(kind(of: "/* no */", in: "const s = '/* no */'; // yes", .typescript) == .string)
        #expect(kind(of: "# not", in: ##"x = "# not" # yes"##, .python) == .string)
        #expect(kind(of: "# yes", in: ##"x = "# not" # yes"##, .python) == .comment)
        #expect(kind(of: "-- no", in: "SELECT '-- no' FROM t -- yes", .sql) == .string)
    }

    @Test func quotesInsideCommentsStayComments() {
        #expect(kind(of: "don't", in: "// don't stop\nlet x = 1", .swift) == .comment)
        #expect(kind(of: "let", in: "// don't stop\nlet x = 1", .swift) == .keyword)
        #expect(kind(of: "it's", in: "/* it's\n \"multi\" */ var y", .go) == .comment)
    }

    @Test func escapedQuotesDoNotEndAString() {
        let t = kinds(#"s = "a\"b // c" + d"#, .javascript)
        #expect(t.contains { $0 == (.string, #""a\"b // c""#) })
        #expect(!t.contains { $0.0 == .comment })
    }

    @Test func tripleQuotedStringsSpanLines() {
        #expect(kind(of: "# inside", in: "doc = \"\"\"\n# inside\n\"\"\"\n# after", .python) == .string)
        #expect(kind(of: "# after", in: "doc = \"\"\"\n# inside\n\"\"\"\n# after", .python) == .comment)
    }

    @Test func templateLiteralsHoldTheirQuotes() {
        #expect(kind(of: "it's", in: "const m = `it's ${n} \"ok\"`; const k = 1", .typescript) == .string)
        let t = kinds("const m = `it's`; const k = 1", .typescript)
        #expect(t.filter { $0 == (.keyword, "const") }.count == 2)
    }

    @Test func anUnclosedQuoteEndsAtTheLineEnd() {
        #expect(kind(of: "next", in: "let s = \"open\nlet next = 1", .swift) == .plain)
    }

    @Test func bashHashNeedsAWordStart() {
        #expect(kind(of: "#", in: "echo $# items", .bash) == .variable)
        #expect(kind(of: "a#b", in: "echo a#b", .bash) == .plain)
        #expect(kind(of: "# done", in: "make # done", .bash) == .comment)
        #expect(kind(of: "$HOME", in: "cd $HOME/src", .bash) == .variable)
        #expect(kind(of: "${X:-y}", in: "echo ${X:-y}", .bash) == .variable)
    }

    @Test func rustLifetimesAreNotChars() {
        #expect(kind(of: "'a'", in: "let c = 'a';", .rust) == .string)
        #expect(kind(of: "'static", in: "fn f(s: &'static str) {}", .rust) == .meta)
        #expect(kind(of: "str", in: "fn f(s: &'static str) {}", .rust) == .plain)
    }

    @Test func jsonKeysAndValues() {
        let t = kinds(#"{"name": "x", "n": 2, "ok": true}"#, .json)
        #expect(t.contains { $0 == (.property, #""name""#) })
        #expect(t.contains { $0 == (.string, #""x""#) })
        #expect(t.contains { $0 == (.number, "2") })
        #expect(t.contains { $0 == (.number, "true") })
    }

    @Test func yamlKeysCommentsAndUrls() {
        let code = "url: http://h:8080/x # c\n- name: \"a # b\"\n  on: true\n"
        #expect(kind(of: "url", in: code, .yaml) == .property)
        #expect(kind(of: "http://h:8080/x", in: code, .yaml) == .plain)
        #expect(kind(of: "# c", in: code, .yaml) == .comment)
        #expect(kind(of: "a # b", in: code, .yaml) == .string)
        #expect(kind(of: "true", in: code, .yaml) == .number)
    }

    @Test func diffLines() {
        let t = kinds("@@ -1 +1 @@\n-old\n+new\n same", .diff)
        #expect(t.map(\.0) == [.meta, .plain, .deleted, .plain, .inserted, .plain])
    }

    @Test func htmlTagsAttributesAndComments() {
        let t = kinds("<a href=\"x\"><!-- <b> --></a>", .html)
        #expect(t.contains { $0 == (.tag, "<a") })
        #expect(t.contains { $0 == (.property, "href") })
        #expect(t.contains { $0 == (.string, "\"x\"") })
        #expect(t.contains { $0 == (.comment, "<!-- <b> -->") })
    }

    @Test func cssPropertiesOnlyInsideRules() {
        let code = "a:hover { color: #fff; margin: -4px; }"
        #expect(kind(of: "hover", in: code, .css) == .plain)
        #expect(kind(of: "color", in: code, .css) == .property)
        #expect(kind(of: "#fff", in: code, .css) == .number)
        #expect(kind(of: "4px", in: code, .css) == .number)
    }

    @Test func sqlKeywordsIgnoreCase() {
        #expect(kind(of: "select", in: "select * FROM t", .sql) == .keyword)
        #expect(kind(of: "FROM", in: "select * FROM t", .sql) == .keyword)
    }

    @Test func fenceAndPathNames() {
        #expect(SyntaxLanguage(fence: "tsx") == .typescript)
        #expect(SyntaxLanguage(fence: "sh title=x") == .bash)
        #expect(SyntaxLanguage(fence: "py{1,3}") == .python)
        #expect(SyntaxLanguage(fence: "") == nil)
        #expect(SyntaxLanguage(fence: "mermaid") == nil)
        #expect(SyntaxLanguage(path: "src/a/b.rs") == .rust)
        #expect(SyntaxLanguage(path: "Makefile") == nil)
    }
}
