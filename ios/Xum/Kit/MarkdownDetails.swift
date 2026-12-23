import Foundation

/// One `<details>` section without its closing tag, taken apart.
struct MarkdownDetails: Equatable, Sendable {
    /// Inline Markdown. A browser labels a section without a `<summary>` "Details" too.
    var summary = "Details"
    var open = false
    var body = ""

    init(_ source: String, closed: Bool) {
        // The opening tag is still arriving.
        guard let tag = source.prefixMatch(of: /<details(\s[^>]*)?>/.ignoresCase()) else { return }
        open = tag.1?.contains(/\bopen\b/.ignoresCase()) == true
        var rest = source[tag.range.upperBound...]
        let start = rest.drop(while: \.isWhitespace)
        if let head = start.prefixMatch(of: /<summary(?:\s[^>]*)?>/.ignoresCase()) {
            let text = start[head.range.upperBound...]
            // Until its closing tag arrives, the summary is the rest of its line.
            let end = text.firstRange(of: /<\/summary>/.ignoresCase())
                ?? { $0..<$0 }(text.firstIndex(of: "\n") ?? text.endIndex)
            let title = Self.inlineMarkdown(String(Self.droppingPartial("</summary>", from: text[..<end.lowerBound])))
            if !title.isEmpty { summary = title }
            rest = text[end.upperBound...]
        } else if !closed, "<summary".hasPrefix(start.lowercased()) || start.lowercased().hasPrefix("<summary ") {
            return
        }
        if !closed { rest = Self.droppingPartial("</details>", from: rest) }
        body = rest.trimmingCharacters(in: .newlines)
    }

    /// Without a piece of `tag` at the end: the rest of it is still arriving.
    private static func droppingPartial(_ tag: String, from text: Substring) -> Substring {
        guard let cut = text.lastIndex(of: "<"), tag.hasPrefix(text[cut...].lowercased()) else { return text }
        return text[..<cut]
    }

    /// The formatting tags a summary commonly holds, which the inline Markdown parser drops.
    private static func inlineMarkdown(_ html: String) -> String {
        html.replacing(/<\/?(?:b|strong)>/.ignoresCase(), with: "**")
            .replacing(/<\/?(?:i|em)>/.ignoresCase(), with: "*")
            .replacing(/<\/?code>/.ignoresCase(), with: "`")
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}
