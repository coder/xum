import Foundation

/// A top-level piece of an assistant message: prose (paragraphs, headings, lists up to a blank
/// line) or one fenced code block.
struct MarkdownBlock: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case prose
        /// `info` is the fence's info string; `closed` is false while the closing fence has not arrived.
        case code(info: String, closed: Bool)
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

    /// Blocks from the UTF-8 offset `start` (a line start outside any fence), how many leading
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
            func flushProse() {
                guard let p = prose else { return }
                let t = slice(p.start, p.end).trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty {
                    blocks.append(MarkdownBlock(id: firstId + blocks.count, kind: .prose, text: t))
                    starts.append(p.start)
                }
                prose = nil
            }

            var lineStart = start
            while lineStart < bytes.count {
                let end = lineEnd(lineStart)
                let next = min(end + 1, bytes.count)
                var content = lineStart
                while content < end, content - lineStart < 3, bytes[content] == 0x20 { content += 1 }
                let marker = content < end ? bytes[content] : 0
                var run = content
                while run < end, bytes[run] == marker { run += 1 }
                let fenceRun = marker == 0x60 || marker == 0x7E ? run - content : 0

                if let f = fence {
                    if marker == f.marker, fenceRun >= f.count, isBlank(run, end) {
                        let body = f.bodyStart < lineStart ? slice(f.bodyStart, lineStart - 1) : ""
                        blocks.append(MarkdownBlock(id: firstId + blocks.count, kind: .code(info: f.info, closed: true), text: body))
                        starts.append(f.start)
                        fence = nil
                    }
                } else if fenceRun >= 3, marker == 0x7E || !bytes[run..<end].contains(0x60) {
                    flushProse()
                    fence = (lineStart, marker, fenceRun, slice(run, end).trimmingCharacters(in: .whitespaces), next)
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
