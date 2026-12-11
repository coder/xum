import Testing
@testable import Xum

@MainActor
struct MarkdownSplitterTests {
    private let doc = """
    # Title

    Some *prose* that runs
    over two lines.

    ```swift
    let a = "```"
    // still code
    ```

    - item one
    - item two
    ~~~
    tilde fence
    ~~~
    ```` 
    four ``` ticks
    ````
    tail paragraph with `code`
    """

    @Test func splitsProseAndFences() {
        let blocks = MarkdownSplitter.split(doc)
        #expect(blocks.map(\.kind) == [
            .prose, .prose, .code(info: "swift", closed: true), .prose, .code(info: "", closed: true),
            .code(info: "", closed: true), .prose,
        ])
        #expect(blocks[2].text == "let a = \"```\"\n// still code")
        #expect(blocks[5].text == "four ``` ticks")
        #expect(blocks.map(\.id) == Array(0..<7))
    }

    @Test func aFencedTableInsideAPreviewIsOneCodeBlockNotATable() {
        // The attachment preview renders through the same block splitter as assistant
        // text: a fenced pipe table must arrive as one code block, never a MarkdownTable.
        let preview = "# Build notes\n\n```markdown\n| Check | Result |\n| --- | --- |\n| Unit tests | pass |\n```"
        let blocks = MarkdownSplitter.split(preview)
        #expect(blocks.map(\.kind) == [.prose, .code(info: "markdown", closed: true)])
        #expect(blocks[1].text.contains("| Check | Result |"))
    }

    @Test func anOpenFenceIsIncompleteAndHidesItsArrivingCloser() {
        let blocks = MarkdownSplitter.split("intro\n```go\nfmt.Println()\n``")
        #expect(blocks.last == MarkdownBlock(id: 1, kind: .code(info: "go", closed: false), text: "fmt.Println()"))
    }

    /// Streaming the document one character at a time: every call gives the same blocks as a
    /// full split, a block once final never changes, and each call scans only the tail.
    @Test func completedBlocksAreStableWhileTheTextGrows() {
        let splitter = MarkdownSplitter()
        var seen: [Int: MarkdownBlock] = [:]
        var prefix = ""
        for ch in doc {
            prefix.append(ch)
            let blocks = splitter.blocks(prefix)
            #expect(blocks == MarkdownSplitter.split(prefix), "at \(prefix.count)")
            for b in blocks.prefix(splitter.finalCount) {
                if let old = seen[b.id] { #expect(old == b, "block \(b.id) changed at \(prefix.count)") }
                seen[b.id] = b
            }
            #expect(splitter.lastScannedBytes <= 80, "rescanned \(splitter.lastScannedBytes) bytes at \(prefix.count)")
        }
        #expect(seen.count == 5)
        #expect(Array(seen.values).sorted { $0.id < $1.id } == Array(MarkdownSplitter.split(doc).prefix(5)))
    }

    @Test func aPartialLineCanStillOpenAFence() {
        let splitter = MarkdownSplitter()
        _ = splitter.blocks("para\n``")
        #expect(splitter.blocks("para\n```").map(\.kind) == [.prose, .code(info: "", closed: false)])
        #expect(splitter.blocks("para\n```a`").map(\.kind) == [.prose])
    }

    @Test func anEditedTextStartsOver() {
        let splitter = MarkdownSplitter()
        _ = splitter.blocks("one\n\ntwo\n\nthree")
        #expect(splitter.blocks("uno\n\ndos").map(\.text) == ["uno", "dos"])
    }
}
