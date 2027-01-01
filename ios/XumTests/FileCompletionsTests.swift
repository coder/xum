import Foundation
import Testing
@testable import Xum

/// The web's atMentions.test.ts and useComposerSuggestions.test.ts cases for `@file` completion.
struct FileCompletionsTests {
    @Test func findsTheActiveMentionAtCursor() {
        #expect(FileCompletions.token(in: "see @src/fo", cursor: 11) == .init(query: "src/fo", range: 4..<11))
        #expect(FileCompletions.token(in: "@", cursor: 1) == .init(query: "", range: 0..<1))
        #expect(FileCompletions.token(in: "(@src/fo", cursor: 8) == .init(query: "src/fo", range: 1..<8))
        #expect(FileCompletions.token(in: "**@a.ts**", cursor: 7) == .init(query: "a.ts", range: 2..<7))
        #expect(FileCompletions.token(in: "see @src/foo.ts,", cursor: 16) == .init(query: "src/foo.ts", range: 4..<15))
        #expect(FileCompletions.token(in: "@src/@ty", cursor: 8) == .init(query: "src/@ty", range: 0..<8))
        #expect(FileCompletions.token(in: "@a.ts,@src/fo", cursor: 13) == .init(query: "src/fo", range: 6..<13))
        #expect(FileCompletions.token(in: "/ask @src/fo", cursor: 12) == .init(query: "src/fo", range: 5..<12))
    }

    @Test func ignoresNonMentionsCodeUrlsAndLineFragments() {
        #expect(FileCompletions.token(in: "foo@bar", cursor: 7) == nil)
        #expect(FileCompletions.token(in: "josé@example.com", cursor: 16) == nil)
        #expect(FileCompletions.token(in: "kim_@x.io", cursor: 9) == nil)
        #expect(FileCompletions.token(in: "src/@types", cursor: 10) == nil)
        #expect(FileCompletions.token(in: "@src/foo.ts#L1-3", cursor: 16) == nil)
        #expect(FileCompletions.token(in: "`@a.ts`", cursor: 5) == nil)
        #expect(FileCompletions.token(in: "```\n@b.ts\n```", cursor: 8) == nil)
        #expect(FileCompletions.token(in: "https://x.com/@me", cursor: 17) == nil)
        #expect(FileCompletions.token(in: "see @a.ts", cursor: 4) == nil)
        #expect(FileCompletions.token(in: "see @a.ts", cursor: -1) == nil)
        #expect(FileCompletions.token(in: "see @a.ts", cursor: 10) == nil)
    }

    @Test func stripsTrailingPunctuationButKeepsSingleTildeBackupFiles() {
        #expect(FileCompletions.token(in: "@notes.md~", cursor: 10) == .init(query: "notes.md~", range: 0..<10))
        #expect(FileCompletions.token(in: "~~@a.ts~~", cursor: 9) == .init(query: "a.ts", range: 2..<7))
        #expect(FileCompletions.token(in: "«@c.ts»。", cursor: 8) == .init(query: "c.ts", range: 1..<6))
    }

    @Test func formatsSuggestionsAndDropsPathsWithWhitespace() {
        let rows = FileCompletions.suggestions(from: [
            "src/common/foo.ts",
            "src/dir/",
            "Makefile",
            "has space.ts",
            "dir/name.",
        ])
        #expect(rows == [
            SlashSuggestion(id: "file:src/common/foo.ts", display: "src/common/foo.ts", description: "TS", replacement: "@src/common/foo.ts"),
            SlashSuggestion(id: "file:src/dir/", display: "src/dir/", description: "Directory", replacement: "@src/dir/"),
            SlashSuggestion(id: "file:Makefile", display: "Makefile", description: "File", replacement: "@Makefile"),
            SlashSuggestion(id: "file:dir/name.", display: "dir/name.", description: "File", replacement: "@dir/name."),
        ])
    }

    @Test func appliesSuggestionWithTrailingSpaceLikeWeb() {
        let token = FileCompletions.token(in: "see @sr now", cursor: 7)!
        let pick = SlashSuggestion(id: "file:src/file.ts", display: "src/file.ts", description: "TS", replacement: "@src/file.ts")
        let applied = FileCompletions.apply(pick, token: token, to: "see @sr now")
        #expect(applied.text == "see @src/file.ts  now")
        #expect(applied.cursor == 17)

        let endToken = FileCompletions.token(in: "Check @src/co", cursor: 13)!
        let appliedEnd = FileCompletions.apply(pick, token: endToken, to: "Check @src/co")
        #expect(appliedEnd.text == "Check @src/file.ts ")
        #expect(appliedEnd.cursor == 19)
    }

    @Test func fileTokenWinsOverSlashAndInlineWhenBothCouldMatch() {
        #expect(FileCompletions.token(in: "/ask @src/co", cursor: 12)?.query == "src/co")
        #expect(FileCompletions.token(in: "use $tdd @src/co", cursor: 16)?.query == "src/co")
    }

    @Test func scansLongTextLinearly() {
        let text = String(repeating: "`a` https://x.com/@me ", count: 15_000) + "@a.ts"
        let start = ContinuousClock.now
        let token = FileCompletions.token(in: text, cursor: text.count)
        #expect(token?.query == "a.ts")
        #expect(ContinuousClock.now - start < .seconds(2))
    }

    @MainActor
    @Test func loaderFetchesWorkspaceAndProjectCompletionsAndDropsStaleResults() async {
        var calls: [(String, JSONValue?)] = []
        let loader = FileCompletionLoader { proc, body in
            calls.append((proc, body))
            if body?["query"]?.string == "slow" {
                try? await Task.sleep(for: .milliseconds(80))
                return ["paths": ["src/slow.ts"]]
            }
            return ["paths": ["src/fast.ts", "with space.ts"]]
        }

        let tokenSlow = FileCompletions.Token(query: "slow", range: 0..<5)
        let tokenFast = FileCompletions.Token(query: "fast", range: 0..<5)
        let slowTask = Task { await loader.fetch(scope: .workspace("ws-1"), token: tokenSlow) }
        try? await Task.sleep(for: .milliseconds(10))
        await loader.fetch(scope: .workspace("ws-1"), token: tokenFast)
        await slowTask.value

        #expect(loader.suggestions(for: .workspace("ws-1"), token: tokenFast).map(\.display) == ["src/fast.ts"])
        #expect(loader.suggestions(for: .workspace("ws-1"), token: tokenSlow).isEmpty)
        #expect(calls.first?.0 == "workspace/getFileCompletions")
        #expect(calls.first?.1 == ["workspaceId": "ws-1", "query": "slow", "limit": 20])

        let projToken = FileCompletions.Token(query: "src", range: 0..<4)
        await loader.fetch(scope: .project("/repo"), token: projToken, server: "srv-a")
        #expect(calls.last?.0 == "projects/getFileCompletions")
        #expect(calls.last?.1 == ["projectPath": "/repo", "query": "src", "limit": 20])
        #expect(loader.suggestions(for: .project("/repo"), token: projToken, server: "srv-a").map(\.replacement) == ["@src/fast.ts"])
        // Scope or server change does not leak cached rows for an identical token.
        #expect(loader.suggestions(for: .project("/other"), token: projToken, server: "srv-a").isEmpty)
        #expect(loader.suggestions(for: .project("/repo"), token: projToken, server: "srv-b").isEmpty)

        loader.clear()
        #expect(loader.suggestions(for: .project("/repo"), token: projToken, server: "srv-a").isEmpty)
    }

    @MainActor
    @Test func demoServerAnswersWorkspaceAndProjectFileCompletions() async throws {
        let demo = DemoServer(pace: .instant)
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)

        let ws = try await client.call("workspace/getFileCompletions", [
            "workspaceId": "4b1e9a70c2",
            "query": "src/server",
            "limit": 20,
        ])
        let wsPaths = ws["paths"]?.array?.compactMap(\.string) ?? []
        #expect(wsPaths.contains("src/server/routes.ts"))
        #expect(wsPaths.contains("src/server/rateLimit.ts"))

        let proj = try await client.call("projects/getFileCompletions", [
            "projectPath": "/home/demo/src/harbor-api",
            "query": "rate",
            "limit": 20,
        ])
        let projPaths = proj["paths"]?.array?.compactMap(\.string) ?? []
        #expect(projPaths.contains("src/server/rateLimit.ts"))
    }
}
