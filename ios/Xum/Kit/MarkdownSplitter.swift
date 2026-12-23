import Foundation

/// A top-level piece of an assistant message: prose (paragraphs, headings, lists up to a blank
/// line), one fenced code block or one `<details>` section.
struct MarkdownBlock: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case prose
        /// `info` is the fence's info string; `closed` is false while the closing fence has not arrived.
        case code(info: String, closed: Bool)
        /// The block's text is the section's body, itself Markdown. An unclosed section (still
        /// arriving, or never closed) runs to the end of the text, as in a browser.
        case details(summary: String, open: Bool)
    }
    /// The block's index in the message, stable while the message grows.
    var id: Int
    var kind: Kind
    var text: String
}

/// Splits a message into blocks, keeping the blocks that can no longer change across calls, so a
/// streaming message parses only its growing tail (as the web's Streamdown renders only the
/// growing block).
///
/// A block is final once the line that starts the next block is complete: a partial line can
/// still turn into a fence (` `` ` then `` ` ``), which would move the earlier block's end.
final class MarkdownSplitter {
    private var source = ""
    private var final: [MarkdownBlock] = []
    /// UTF-8 offset in `source` where the first non-final block starts.
    private var tailStart = 0
    var finalCount: Int { final.count }
    /// Bytes the last call scanned (the tail), for tests.
    private(set) var lastScannedBytes = 0

    func blocks(_ text: String) -> [MarkdownBlock] {
        if !text.hasPrefix(source) {
            final = []
            tailStart = 0
        }
        source = text
        let r = Self.split(text, from: tailStart, firstId: final.count)
        lastScannedBytes = text.utf8.count - tailStart
        final.append(contentsOf: r.blocks.prefix(r.finalCount))
        if let next = r.nextStart { tailStart = next }
        return final + r.blocks.dropFirst(r.finalCount)
    }

    /// The whole text split at once.
    static func split(_ text: String) -> [MarkdownBlock] {
        split(text, from: 0, firstId: 0).blocks
    }

    /// Blocks from the UTF-8 offset `start` (a line start outside any fence, or right after a `</details>`), how many leading
    /// ones are final, and the offset where the first non-final one starts.
    private static func split(_ text: String, from start: Int, firstId: Int) -> (blocks: [MarkdownBlock], finalCount: Int, nextStart: Int?) {
        var text = text
        return text.withUTF8 { bytes in
            var blocks: [MarkdownBlock] = []
            var starts: [Int] = []
            var prose: (start: Int, end: Int)?
            var fence: (start: Int, marker: UInt8, count: Int, info: String, bodyStart: Int)?
            func slice(_ a: Int, _ b: Int) -> String { String(decoding: UnsafeBufferPointer(rebasing: bytes[a..<b]), as: UTF8.self) }
            func isBlank(_ a: Int, _ b: Int) -> Bool { bytes[a..<b].allSatisfy { $0 == 0x20 || $0 == 0x09 || $0 == 0x0D } }
            func lineEnd(_ s: Int) -> Int {
                var k = s
                while k < bytes.count, bytes[k] != 0x0A { k += 1 }
                return k
            }
            func fenceRun(_ s: Int, _ end: Int, maxIndent: Int = 3) -> (marker: UInt8, count: Int, end: Int) {
                var content = s
                while content < end, content - s < maxIndent, bytes[content] == 0x20 || (maxIndent > 3 && bytes[content] == 0x09) { content += 1 }
                let marker = content < end ? bytes[content] : 0
                var run = content
                while run < end, bytes[run] == marker { run += 1 }
                return (marker, marker == 0x60 || marker == 0x7E ? run - content : 0, run)
            }
            func opensFence(_ f: (marker: UInt8, count: Int, end: Int), _ end: Int) -> Bool {
                f.count >= 3 && (f.marker == 0x7E || !bytes[f.end..<end].contains(0x60))
            }
            func flushProse() {
                guard let p = prose else { return }
                let t = slice(p.start, p.end).trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty {
                    blocks.append(MarkdownBlock(id: firstId + blocks.count, kind: .prose, text: t))
                    starts.append(p.start)
                }
                prose = nil
            }

            func hasPrefix(_ tag: StaticString, at i: Int) -> Bool {
                let n = tag.utf8CodeUnitCount
                guard i + n <= bytes.count else { return false }
                return (0..<n).allSatisfy { k in
                    let b = bytes[i + k]
                    return (b >= 0x41 && b <= 0x5A ? b | 0x20 : b) == tag.utf8Start[k]
                }
            }
            func opensDetails(at i: Int) -> Bool {
                guard hasPrefix("<details", at: i) else { return false }
                let after = i + 8
                return after == bytes.count || [0x3E, 0x20, 0x09, 0x0A, 0x0D].contains(bytes[after])
            }
            /// The offset of a `<details` that starts the line.
            func detailsTag(_ s: Int, _ end: Int) -> Int? {
                var i = s
                while i < end, i - s < 3, bytes[i] == 0x20 { i += 1 }
                return opensDetails(at: i) ? i : nil
            }
            /// The `</details>` that closes the section opened at `tag`: nested sections are
            /// matched, and escaped tags and tags inside code or comments do not count.
            func detailsClose(_ tag: Int) -> (start: Int, end: Int)? {
                var depth = 0
                var fence: (marker: UInt8, count: Int)?
                var s = tag
                while s < bytes.count {
                    var end = lineEnd(s)
                    // A fence in a list item is indented by the item's depth.
                    let run = fenceRun(s, end, maxIndent: .max)
                    if let f = fence {
                        if run.marker == f.marker, run.count >= f.count, isBlank(run.end, end) { fence = nil }
                    } else if opensFence(run, end) {
                        fence = (run.marker, run.count)
                    } else {
                        var i = s
                        while i < end {
                            if bytes[i] == 0x5C {
                                i += 2
                            } else if bytes[i] == 0x60 {
                                i = codeSpanEnd(i, end)
                            } else if hasPrefix("<!--", at: i) {
                                guard let after = commentEnd(i) else { return nil }
                                i = after
                                end = max(end, lineEnd(after))
                            } else if opensDetails(at: i) {
                                depth += 1
                                i += 8
                            } else if hasPrefix("</details>", at: i) {
                                depth -= 1
                                if depth == 0 { return (i, i + 10) }
                                i += 10
                            } else {
                                i += 1
                            }
                        }
                    }
                    s = end + 1
                }
                return nil
            }
            func commentEnd(_ i: Int) -> Int? {
                var k = i + 4
                while k < bytes.count, !hasPrefix("-->", at: k) { k += 1 }
                return k < bytes.count ? k + 3 : nil
            }
            /// Past the code span that opens at `i`, or past its backticks when none close it on the line.
            func codeSpanEnd(_ i: Int, _ end: Int) -> Int {
                var open = i
                while open < end, bytes[open] == 0x60 { open += 1 }
                var k = open
                while k < end {
                    guard bytes[k] == 0x60 else { k += 1; continue }
                    var close = k
                    while close < end, bytes[close] == 0x60 { close += 1 }
                    if close - k == open - i { return close }
                    k = close
                }
                return open
            }

            var lineStart = start
            while lineStart < bytes.count {
                let end = lineEnd(lineStart)
                let next = min(end + 1, bytes.count)
                let run = fenceRun(lineStart, end)

                if let f = fence {
                    if run.marker == f.marker, run.count >= f.count, isBlank(run.end, end) {
                        let body = f.bodyStart < lineStart ? slice(f.bodyStart, lineStart - 1) : ""
                        blocks.append(MarkdownBlock(id: firstId + blocks.count, kind: .code(info: f.info, closed: true), text: body))
                        starts.append(f.start)
                        fence = nil
                    }
                } else if opensFence(run, end) {
                    flushProse()
                    fence = (lineStart, run.marker, run.count, slice(run.end, end).trimmingCharacters(in: .whitespaces), next)
                } else if let tag = detailsTag(lineStart, end) {
                    flushProse()
                    let close = detailsClose(tag)
                    let section = MarkdownDetails(slice(tag, close?.start ?? bytes.count), closed: close != nil)
                    blocks.append(MarkdownBlock(id: firstId + blocks.count, kind: .details(summary: section.summary, open: section.open), text: section.body))
                    starts.append(lineStart)
                    guard let close else { break }
                    // What follows the closing tag reads as a line of its own.
                    lineStart = close.end
                    continue
                } else if isBlank(lineStart, end) {
                    flushProse()
                } else if prose == nil {
                    prose = (lineStart, end)
                } else {
                    prose?.end = end
                }
                if end == bytes.count { break }
                lineStart = next
            }
            if let f = fence {
                var bodyEnd = bytes.count
                // A partial last line of only fence characters is the closing fence arriving.
                let last = (bytes[..<bodyEnd].lastIndex(of: 0x0A).map { $0 + 1 }) ?? 0
                if last >= f.bodyStart, last < bodyEnd, bytes[last..<bodyEnd].allSatisfy({ $0 == f.marker }) { bodyEnd = last }
                if bodyEnd > f.bodyStart, bytes[bodyEnd - 1] == 0x0A { bodyEnd -= 1 }
                let body = f.bodyStart < bodyEnd ? slice(f.bodyStart, bodyEnd) : ""
                blocks.append(MarkdownBlock(id: firstId + blocks.count, kind: .code(info: f.info, closed: false), text: body))
                starts.append(f.start)
            }
            flushProse()

            // Block k is final when block k+1 starts on a complete line.
            var finalCount = 0
            while finalCount + 1 < blocks.count, lineEnd(starts[finalCount + 1]) < bytes.count { finalCount += 1 }
            return (blocks, finalCount, finalCount > 0 ? starts[finalCount] : nil)
        }
    }
}
