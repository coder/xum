import SwiftUI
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

    @Test func completedBlocksStayStableAroundADetailsSection() {
        let splitter = MarkdownSplitter()
        var seen: [Int: MarkdownBlock] = [:]
        var prefix = ""
        for ch in detailsDoc + "\n\nEnd" {
            prefix.append(ch)
            let blocks = splitter.blocks(prefix)
            #expect(blocks == MarkdownSplitter.split(prefix), "at \(prefix.count)")
            for b in blocks.prefix(splitter.finalCount) {
                if let old = seen[b.id] { #expect(old == b, "block \(b.id) changed at \(prefix.count)") }
                seen[b.id] = b
            }
        }
        #expect(seen.count == 2)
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

    private let detailsDoc = """
    Before
    <details>
    <summary>Law <code>clauses</code> and
    <b>cleanup</b></summary>

    - **Ack:** L4c

    ```html
    </details>
    ```

    Say `</details>` twice.
    <details>
    <summary>Inner</summary>
    nested
    </details>

    </details>

    After
    """

    /// TestFlight feedback B5: the tags showed as text.
    @Test func aDetailsSectionIsOneBlockWithItsSummaryAndMarkdownBody() {
        let blocks = MarkdownSplitter.split(detailsDoc)
        #expect(blocks.map(\.kind) == [.prose, .details(summary: "Law `clauses` and **cleanup**", open: false), .prose])
        #expect(blocks.last?.text == "After")
        let body = MarkdownSplitter.split(blocks[1].text)
        #expect(body.map(\.kind) == [.prose, .code(info: "html", closed: true), .prose, .details(summary: "Inner", open: false)])
        #expect(body.map(\.text) == ["- **Ack:** L4c", "</details>", "Say `</details>` twice.", "nested"])
    }

    @Test func detailsTagsAreReadAsABrowserReadsThem() {
        #expect(MarkdownSplitter.split("<DETAILS open><summary>A</summary>b</DETAILS> c") == [
            MarkdownBlock(id: 0, kind: .details(summary: "A", open: true), text: "b"),
            MarkdownBlock(id: 1, kind: .prose, text: "c"),
        ])
        #expect(MarkdownSplitter.split("<details>\nb\n</details>").first?.kind == .details(summary: "Details", open: false))
        #expect(MarkdownSplitter.split("Use `<details>` or <details> here\n<detailsx>").map(\.kind) == [.prose])
        #expect(MarkdownSplitter.split("<details>\n\nUse \\<details> or \\</details>.\n</details>\nafter").map(\.text)
            == ["Use \\<details> or \\</details>.", "after"])
        #expect(MarkdownSplitter.split("<details>\n\n- Code:\n\n    ```html\n    </details>\n    ```\n\nrest\n</details>\nafter").map(\.text)
            == ["- Code:\n\n    ```html\n    </details>\n    ```\n\nrest", "after"])
        #expect(MarkdownSplitter.split("<details>\nb <!-- <details>\n\n</details> --> c\n</details>\nafter").map(\.text)
            == ["b <!-- <details>\n\n</details> --> c", "after"])
        #expect(MarkdownSplitter.split("```html\n<details>\n```").map(\.kind) == [.code(info: "html", closed: true)])
    }

    /// A section still arriving never shows a piece of its tags, and one never closed keeps its body.
    @Test func anUnclosedDetailsSectionHidesItsArrivingTags() {
        let doc = "<details>\n<summary>Title</summary>\n\nbody\n</details>"
        for n in "<details".count...doc.count {
            let blocks = MarkdownSplitter.split(String(doc.prefix(n)))
            guard blocks.count == 1, case .details(let summary, false) = blocks[0].kind else {
                Issue.record("not one closed section at \(n)")
                continue
            }
            #expect(summary == "Details" || "Title".hasPrefix(summary), "\(summary) at \(n)")
            #expect("body".hasPrefix(blocks[0].text), "\(blocks[0].text) at \(n)")
        }
        #expect(MarkdownSplitter.split("<details>\n<summary>T</summary>\n\na < b\n\nmore").first?.text == "a < b\n\nmore")
        #expect(MarkdownSplitter.split("<details>\n<span>x</span>").first?.text == "<span>x</span>")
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

    /// Model text can nest without limit; opening every level hung or crashed the chat.
    @Test(.timeLimit(.minutes(1))) func deeplyNestedOpenSectionsRenderOnlyTheirFirstLevels() {
        func height(_ levels: Int) -> CGFloat {
            let text = String(repeating: "<details open>\n", count: levels) + "end"
            return UIHostingController(rootView: AssistantTextView(text: text)).sizeThatFits(in: CGSize(width: 390, height: CGFloat.infinity)).height
        }
        #expect(height(2) > height(1))
        #expect(height(5000) == height(50))
    }
}
