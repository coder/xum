import Foundation

/// Server-Sent Events framing, fed one byte at a time. Lines end only at LF, CR or CRLF, as the
/// SSE spec says: `AsyncBytes.lines` also ends a line at U+0085, U+2028 and U+2029, which JSON
/// does not escape, and it drops the blank line that ends an event, so one such character in a
/// payload stalled the stream for good.
nonisolated struct SSEDecoder {
    private var line: [UInt8] = []
    private var dataLines: [String] = []
    /// The event is a `message` (oRPC's event for a yielded value).
    private var isMessage = false
    private var afterCR = false

    /// Returns the event's JSON payload when a blank line ends an event that has one.
    mutating func feed(_ byte: UInt8) -> JSONValue? {
        if afterCR {
            afterCR = false
            if byte == 0x0A { return nil }
        }
        switch byte {
        case 0x0D:
            afterCR = true
            return endLine()
        case 0x0A:
            return endLine()
        default:
            line.append(byte)
            return nil
        }
    }

    private mutating func endLine() -> JSONValue? {
        defer { line.removeAll(keepingCapacity: true) }
        guard !line.isEmpty else {
            defer { dataLines.removeAll(); isMessage = false }
            // A void stream (`config.onConfigChanged`) yields messages with no data at all.
            guard !dataLines.isEmpty else { return isMessage ? .null : nil }
            return JSONValue.parse(Data(dataLines.joined(separator: "\n").utf8))
        }
        let text = String(decoding: line, as: UTF8.self)
        if text == "event: message" || text == "event:message" { isMessage = true }
        // Other fields (event, id, retry) and comments carry nothing the app reads.
        guard text == "data" || text.hasPrefix("data:") else { return nil }
        var value = text.dropFirst(5)
        if value.first == " " { value = value.dropFirst() }
        dataLines.append(String(value))
        return nil
    }
}
