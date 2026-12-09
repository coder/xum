import Foundation

/// The fence of an edit send (`historyEditPrecondition`): content evidence of the rows the edit
/// deletes, from the edited row (or the snapshot rows just before it) through the newest row, as
/// this client holds them when editing begins. The backend recomputes it under its history write
/// lock and refuses the edit with `history-changed` on any difference, so a change made on
/// another client is refused rather than overwritten.
///
/// A port of `buildHistoryEditPrecondition` (src/common/utils/history/editTruncation.ts) and
/// `computeHistoryRangeFingerprint` (src/common/orpc/onChatCursorFingerprint.ts): both sides
/// must produce the same hash for the same rows, so the JSON text and the FNV-1a hash follow
/// JavaScript (`JSON.stringify` number and string forms, UTF-16 code units, key order).
nonisolated enum HistoryEdit {
    static let historyChanged = "History changed. Review the transcript, then send again."
    static let notHeld = "This message is not in the loaded transcript, so it cannot be edited yet."
    static let targetGone = "The edited message no longer exists. Your text was kept as a new draft."

    /// The precondition for editing `editMessageId`, or nil when that row is not held.
    static func precondition(rows: [JSONValue], editMessageId: String) -> JSONValue? {
        guard let editIndex = rows.firstIndex(where: { $0["id"]?.string == editMessageId }) else { return nil }
        var targetIndex = editIndex
        // getEditTruncateTargetFromMessages: this turn's own prelude snapshots go with it, and the
        // walk stops at a plan-review record (an independent durable mutation).
        while targetIndex > 0, isPreludeSnapshot(rows[targetIndex - 1]) { targetIndex -= 1 }
        let committed = rows.filter { sequence($0) != nil }
        guard let start = rows[targetIndex...].first(where: { sequence($0) != nil }),
              let startId = start["id"]?.string, let startSeq = sequence(start),
              let newest = committed.max(by: { sequence($0)! < sequence($1)! }),
              let newestId = newest["id"]?.string, let newestSeq = sequence(newest)
        else { return nil }
        let range = rangeFingerprint(committed, from: startSeq, through: newestSeq)
        return [
            "editMessageId": .string(editMessageId),
            "rangeStartMessageId": .string(startId),
            "rangeStartHistorySequence": .number(Double(startSeq)),
            "newestMessageId": .string(newestId),
            "newestHistorySequence": .number(Double(newestSeq)),
            "rangeRowCount": .number(Double(range.rowCount)),
            "rangeFingerprint": .string(range.fingerprint),
        ]
    }

    /// computeHistoryRangeFingerprint over the rows with `from <= historySequence <= through`.
    static func rangeFingerprint(_ rows: [JSONValue], from: Int, through: Int) -> (rowCount: Int, fingerprint: String) {
        let entries = rows.compactMap { row -> (seq: Int, id: String, line: String)? in
            guard let seq = sequence(row), seq >= from, seq <= through else { return nil }
            let id = row["id"]?.string ?? ""
            let role = row["role"]?.string ?? ""
            let parts = isUnsettledAssistant(row)
                ? "<unsettled>"
                : stableStringify(.array((row["parts"]?.array ?? []).map(withoutTimestamp)))
            return (seq, id, "\(seq)|\(id)|\(role)|\(parts);")
        }
        .sorted { $0.seq != $1.seq ? $0.seq < $1.seq : $0.id < $1.id }
        var hash: UInt32 = 0x811c_9dc5
        for entry in entries {
            for unit in entry.line.utf16 {
                hash ^= UInt32(unit)
                hash = hash &* 0x0100_0193
            }
        }
        let hex = String(hash, radix: 16)
        return (entries.count, String(repeating: "0", count: max(0, 8 - hex.count)) + hex)
    }

    /// A row's `historySequence` when it is a non-negative integer: only those rows are evidence.
    static func sequence(_ row: JSONValue) -> Int? {
        guard let d = row["metadata"]?["historySequence"]?.double, d.isFinite, d >= 0, d == d.rounded(.towardZero) else { return nil }
        return Int(exactly: d)
    }

    private static func isPreludeSnapshot(_ row: JSONValue) -> Bool {
        let meta = row["metadata"]
        guard row["role"]?.string == "user", meta?["synthetic"]?.bool == true,
              meta?["muxMetadata"]?["type"]?.string != "plan-review" else { return false }
        return meta?["fileAtMentionSnapshot"] != nil || meta?["agentSkillSnapshot"] != nil || meta?["mcpPromptSnapshot"] != nil
    }

    /// A streaming, cut-short or not-yet-written assistant row is fenced by identity only: its
    /// parts differ legitimately between this client and the server.
    private static func isUnsettledAssistant(_ row: JSONValue) -> Bool {
        guard row["role"]?.string == "assistant" else { return false }
        let meta = row["metadata"]
        if meta?["partial"]?.bool == true { return true }
        guard (row["parts"]?.array ?? []).isEmpty else { return false }
        return meta?["finishReason"] == nil && meta?["usage"] == nil && meta?["duration"] == nil
    }

    /// The client stamps part timestamps the persisted row drops.
    private static func withoutTimestamp(_ part: JSONValue) -> JSONValue {
        guard var o = part.object else { return part }
        o.removeValue(forKey: "timestamp")
        return .object(o)
    }

    // MARK: - JavaScript's JSON text

    /// stableStringify: `JSON.stringify` with each object's members in sorted name order. As in
    /// JavaScript, array-index names ("0", "10") still come first, in numeric order.
    static func stableStringify(_ value: JSONValue) -> String {
        switch value {
        case .null: "null"
        case .bool(let b): b ? "true" : "false"
        case .number(let n): jsNumber(n)
        case .string(let s): quote(s)
        case .array(let a): "[" + a.map(stableStringify).joined(separator: ",") + "]"
        case .object(let o):
            "{" + memberOrder(o.keys).map { quote($0) + ":" + stableStringify(o[$0]!) }.joined(separator: ",") + "}"
        }
    }

    private static func memberOrder(_ keys: Dictionary<String, JSONValue>.Keys) -> [String] {
        let indexed = keys.compactMap { k in arrayIndex(k).map { (k, $0) } }.sorted { $0.1 < $1.1 }.map(\.0)
        let named = keys.filter { arrayIndex($0) == nil }.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
        return indexed + named
    }

    /// A canonical array index (0 through 2^32 - 2), which JavaScript orders before other names.
    private static func arrayIndex(_ key: String) -> UInt64? {
        guard !key.isEmpty, key.count <= 10, key.allSatisfy(\.isASCII), key.allSatisfy(\.isNumber),
              key == "0" || !key.hasPrefix("0"), let n = UInt64(key), n < 4_294_967_295 else { return nil }
        return n
    }

    private static func quote(_ s: String) -> String {
        var out = "\""
        for unit in s.unicodeScalars {
            switch unit {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case _ where unit.value < 0x20:
                let hex = String(unit.value, radix: 16)
                out += "\\u" + String(repeating: "0", count: 4 - hex.count) + hex
            default: out.unicodeScalars.append(unit)
            }
        }
        return out + "\""
    }

    /// Number.prototype.toString for a finite double, from Swift's shortest round-trip digits.
    static func jsNumber(_ value: Double) -> String {
        guard value.isFinite else { return "null" }
        if value == 0 { return "0" }
        let negative = value < 0
        let text = "\(abs(value))"
        let parts = text.split(separator: "e", maxSplits: 1)
        let mantissa = String(parts[0])
        let exponent = parts.count > 1 ? Int(parts[1])! : 0
        let pieces = mantissa.split(separator: ".", omittingEmptySubsequences: false)
        let whole = String(pieces[0]), fraction = pieces.count > 1 ? String(pieces[1]) : ""
        var digits = whole + fraction
        // n: where the decimal point sits relative to the first significant digit.
        var n = whole.count + exponent
        while digits.hasPrefix("0") {
            digits.removeFirst()
            n -= 1
        }
        while digits.hasSuffix("0") { digits.removeLast() }
        let k = digits.count
        let body: String
        if k <= n, n <= 21 {
            body = digits + String(repeating: "0", count: n - k)
        } else if 0 < n, n <= 21 {
            body = String(digits.prefix(n)) + "." + String(digits.dropFirst(n))
        } else if -6 < n, n <= 0 {
            body = "0." + String(repeating: "0", count: -n) + digits
        } else {
            let e = n - 1
            let sign = e < 0 ? "-" : "+"
            let lead = k == 1 ? digits : String(digits.prefix(1)) + "." + String(digits.dropFirst())
            body = lead + "e" + sign + String(abs(e))
        }
        return negative ? "-" + body : body
    }
}

/// The raw history rows this client holds, the evidence of an edit's precondition: every
/// persisted row (hidden ones too, since an edit deletes them), and live turns as their stream
/// events describe them. The web's StreamingMessageAggregator.getHistoryEvidenceMessages.
nonisolated struct HistoryEvidence {
    private var rows: [String: JSONValue] = [:]

    mutating func removeAll() { rows = [:] }

    /// A persisted row. An empty assistant row is the placeholder written before streaming: it
    /// does not replace what the stream already brought.
    mutating func record(_ row: JSONValue) {
        guard let id = row["id"]?.string, row["role"] != nil else { return }
        if row["role"]?.string == "assistant", (row["parts"]?.array ?? []).isEmpty, rows[id] != nil { return }
        rows[id] = row
    }

    mutating func streamStarted(id: String, historySequence: JSONValue?) {
        var meta = rows[id]?["metadata"]?.object ?? [:]
        if let historySequence { meta["historySequence"] = historySequence }
        rows[id] = ["id": .string(id), "role": "assistant", "parts": rows[id]?["parts"] ?? [], "metadata": .object(meta)]
    }

    /// stream-end and stream-abort: the final parts (when sent) and the end metadata. An aborted
    /// turn stays `partial`, as the backend persists it.
    mutating func streamEnded(_ ev: JSONValue, aborted: Bool) {
        guard let id = ev["messageId"]?.string else { return }
        var row = rows[id]?.object ?? ["id": .string(id), "role": "assistant", "parts": []]
        var meta = row["metadata"]?.object ?? [:]
        if aborted { meta["partial"] = true }
        for (k, v) in ev["metadata"]?.object ?? [:] { meta[k] = v }
        row["metadata"] = .object(meta)
        if let parts = ev["parts"] { row["parts"] = parts }
        rows[id] = .object(row)
    }

    mutating func remove(sequences: Set<Int>) {
        rows = rows.filter { HistoryEdit.sequence($0.value).map { !sequences.contains($0) } ?? true }
    }

    /// The precondition for an edit of `messageId`; the row still streaming counts as partial.
    func precondition(editing messageId: String, streamingId: String?) -> JSONValue? {
        let ordered = rows.values.compactMap { row -> (Int, JSONValue)? in
            guard let seq = HistoryEdit.sequence(row) else { return nil }
            guard row["id"]?.string == streamingId, case .object(var o) = row else { return (seq, row) }
            var meta = o["metadata"]?.object ?? [:]
            meta["partial"] = true
            o["metadata"] = .object(meta)
            return (seq, .object(o))
        }
        .sorted { $0.0 < $1.0 }
        .map(\.1)
        return HistoryEdit.precondition(rows: ordered, editMessageId: messageId)
    }
}
