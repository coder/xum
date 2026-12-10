import Foundation
import Observation

/// One line of a diff hunk, numbered as git counts it.
struct ReviewDiffLine: Hashable, Sendable {
    /// The line as git printed it, `+`, `-` or space first.
    var raw: String
    var oldLine: Int?
    var newLine: Int?

    var indicator: Character { raw.first ?? " " }
}

struct ReviewDiffHunk: Identifiable, Hashable, Sendable {
    var id: String
    var header: String
    var lines: [ReviewDiffLine]
}

/// The web's unified diff parser (src/common/utils/git/diffParser.ts), so a hunk has the same id
/// here as on the desktop and a read mark made on one shows on the other.
enum ReviewDiff {
    static func parse(_ output: String, path fallback: String) -> [ReviewDiffHunk] {
        var hunks: [ReviewDiffHunk] = []
        var path = fallback
        var open: (header: String, oldStart: Int, newStart: Int)?
        var lines: [String] = []
        func finish() {
            if let h = open, !lines.isEmpty {
                var old = h.oldStart, new = h.newStart
                let numbered = lines.map { raw -> ReviewDiffLine in
                    defer {
                        if !raw.hasPrefix("+") { old += 1 }
                        if !raw.hasPrefix("-") { new += 1 }
                    }
                    return ReviewDiffLine(raw: raw, oldLine: raw.hasPrefix("+") ? nil : old, newLine: raw.hasPrefix("-") ? nil : new)
                }
                let id = hunkId(path: path, oldStart: h.oldStart, newStart: h.newStart, content: lines.joined(separator: "\n"))
                // `--staged` with uncommitted changes prints a staged-only file in both diffs: one
                // hunk, one identity (the list's ForEach and its read mark).
                if !hunks.contains(where: { $0.id == id && $0.lines == numbered }) {
                    hunks.append(ReviewDiffHunk(id: id, header: h.header, lines: numbered))
                }
            }
            open = nil
            lines = []
        }
        for line in output.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n") {
            if line.hasPrefix("diff --git ") {
                finish()
                if let m = line.wholeMatch(of: /diff --git a\/(.+) b\/(.+)/) { path = String(m.2) }
            } else if line.hasPrefix("@@") {
                finish()
                if let m = line.prefixMatch(of: /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/), let o = Int(m.1), let n = Int(m.2) {
                    open = (line, o, n)
                }
            } else if open != nil, line.hasPrefix("+") || line.hasPrefix("-") || line.hasPrefix(" ") {
                lines.append(line)
            } else if open != nil, line.isEmpty {
                lines.append(" ")
            }
        }
        finish()
        return hunks
    }

    /// generateHunkId: a 32-bit `(h << 5) - h + c` hash over UTF-16 units, in hex.
    static func hunkId(path: String, oldStart: Int, newStart: Int, content: String) -> String {
        var hash: Int32 = 0
        for unit in "\(path):\(oldStart)-\(newStart):\(content)".utf16 {
            hash = (hash &<< 5) &- hash &+ Int32(unit)
        }
        return "hunk-" + String(abs(Int64(hash)), radix: 16)
    }

    /// buildGitDiffCommand (diffParser.ts): the same refs and flags as the desktop Review panel.
    /// The base is quoted (it is user text), except the two keywords the web gives meaning to.
    /// `paths` is a file's, both of a rename's so `-M` can pair them.
    static func command(base: String, includeUncommitted: Bool, output: Output, paths: [String] = []) -> String {
        let flags = switch output {
        case .patch: " -M"
        case .numstat: " -M --numstat -z"
        case .names: " -M --name-only -z"
        }
        let filter = paths.isEmpty ? "" : " --" + paths.map { " " + WorkspaceInfoStore.shellQuoted($0) }.joined()
        switch base {
        case "--staged":
            return "git diff --staged\(flags)\(filter)" + (includeUncommitted ? " && git diff HEAD\(flags)\(filter)" : "")
        case "HEAD":
            return "git diff HEAD\(flags)\(filter)"
        default:
            let ref = WorkspaceInfoStore.shellQuoted(base)
            return includeUncommitted
                ? "git diff \"$(git merge-base \(ref) HEAD)\"\(flags)\(filter)"
                : "git diff \(ref)...HEAD\(flags)\(filter)"
        }
    }

    enum Output { case patch, numstat, names }

    /// DiffRenderer's inlineReviewsByAnchor: each note shows after the last line of the hunk its
    /// range covers (parseReviewLineRange: `-a-b` old lines, `+c-d` new lines, a bare range both).
    static func noteAnchors(_ lines: [ReviewDiffLine], notes: [ReviewNote]) -> [Int: [ReviewNote]] {
        var anchored: [Int: [ReviewNote]] = [:]
        for note in notes {
            guard let range = lineRange(note.lineRange) else { continue }
            let anchor = lines.indices.last { i in
                range.old.map { r in lines[i].oldLine.map(r.contains) ?? false } == true
                    || range.new.map { r in lines[i].newLine.map(r.contains) ?? false } == true
            }
            if let anchor { anchored[anchor, default: []].append(note) }
        }
        return anchored
    }

    static func lineRange(_ text: String) -> (old: ClosedRange<Int>?, new: ClosedRange<Int>?)? {
        func numbers(_ s: Substring) -> ClosedRange<Int>? {
            guard let m = s.wholeMatch(of: /(\d+)(?:-(\d+))?/), let a = Int(m.1) else { return nil }
            let b = m.2.flatMap { Int($0) } ?? a
            return min(a, b)...max(a, b)
        }
        var old: ClosedRange<Int>?, new: ClosedRange<Int>?
        for token in text.split(whereSeparator: \.isWhitespace) {
            if token.hasPrefix("-"), token.count > 1 {
                if let r = numbers(token.dropFirst()) { old = r }
            } else if token.hasPrefix("+"), token.count > 1 {
                if let r = numbers(token.dropFirst()) { new = r }
            } else if let r = numbers(token) {
                old = old ?? r
                new = new ?? r
            }
        }
        return old == nil && new == nil ? nil : (old, new)
    }

    /// A base git would read as an option (other than `--staged`) is refused.
    static func isUsableBase(_ base: String) -> Bool {
        base == "--staged" || (!base.isEmpty && !base.hasPrefix("-") && !base.contains("\0"))
    }

    /// The web's base suggestions (BaseSelectorPopover), offered when they exist in the repo.
    static let suggestedBases = ["HEAD", "--staged", "main", "origin/main", "HEAD~1", "HEAD~2", "develop", "origin/develop"]
}

/// A review note (ReviewNoteData in src/common/types/review.ts). `json` is the record as stored,
/// so fields this app does not know survive a status change.
struct ReviewNote: Identifiable, Hashable, Sendable {
    enum Status: String, Sendable { case attached, pending, checked }

    var id: String
    var status: Status
    var json: JSONValue

    var data: JSONValue { json["data"] ?? .null }
    var filePath: String { data["filePath"]?.string ?? "" }
    var lineRange: String { data["lineRange"]?.string ?? "" }
    var userNote: String { data["userNote"]?.string ?? "" }
    /// Notes on an artifact or plan belong to other screens.
    var isDiffNote: Bool { data["artifact"] == nil && !filePath.isEmpty }

    init?(json: JSONValue) {
        guard let id = json["id"]?.string, let status = json["status"]?.string.flatMap(Status.init(rawValue:)) else { return nil }
        self.id = id
        self.status = status
        self.json = json
    }

    /// formatReviewForModel: the block the agent reads.
    static func forModel(_ data: JSONValue) -> String {
        if let artifact = data["artifact"], artifact != .null { return artifactAnnotation(data, anchor: artifact["anchor"]) }
        // The code is the checkout's text, not the user's: it cannot close its fence or the block.
        // Any tag form a reader could take for the block's own (`</review >`, `< /Review>`, `<review>`).
        let code = (data["selectedCode"]?.string ?? "").replacing(/(?i)<(?=\s*\/?\s*review\b)/, with: "&lt;")
        let longestRun = code.split(whereSeparator: { $0 != "`" }).map(\.count).max() ?? 0
        let fence = String(repeating: "`", count: max(3, longestRun + 1))
        let note = (data["userNote"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return "<review>\nRe \(location(data))\n\(fence)\n\(code)\n\(fence)\n> \(note)\n</review>"
    }

    /// formatReviewForModel's artifact branch: only what the review card shows (the quote, or the
    /// pin position) and the comment, as JSON, so neither can close the tag.
    private static func artifactAnnotation(_ data: JSONValue, anchor source: JSONValue?) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        func json(_ v: JSONValue) -> String { String(decoding: (try? encoder.encode(v)) ?? Data("null".utf8), as: UTF8.self) }
        let kind = source?["kind"] ?? .null
        let anchor = kind.string == "text"
            ? "{\"kind\":\(json(kind)),\"quote\":\(json(source?["quote"] ?? .null))}"
            : "{\"kind\":\(json(kind)),\"x\":\(json(source?["x"] ?? .null)),\"y\":\(json(source?["y"] ?? .null))}"
        let comment = (data["userNote"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let body = "{\"anchor\":\(anchor),\"comment\":\(json(.string(comment)))}".replacingOccurrences(of: "<", with: "\\u003c")
        let path = (data["filePath"]?.string ?? "").replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;").replacingOccurrences(of: "'", with: "&apos;")
        return "<artifact_annotation artifact=\"\(path)\">\(body)</artifact_annotation>"
    }

    /// Where the note points, as the `Re` line gives it: a path from the checkout cannot close
    /// the block with markup either.
    static func location(_ data: JSONValue) -> String {
        let path = data["filePath"]?.string ?? "", range = data["lineRange"]?.string ?? ""
        let raw = isPlanPath(path) ? "Plan:" + planRange(range) : "\(path):\(range)"
        return oneLine(raw).replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }

    /// normalizePlanFilePath != nil: a plan under a Xum home (`~/.xum/plans/`, legacy `.mux`,
    /// suffixed dev homes, Docker `/var/mux/plans/`). A relative path is a project file.
    /// A port of the regexes in src/common/types/review.ts; both sides test against
    /// src/common/types/planFilePathCases.json, so change them together.
    static func isPlanPath(_ path: String) -> Bool {
        let p = path.replacingOccurrences(of: "\\", with: "/")
        if p.contains(/^~\/\.(?:xum|mux)(?:-[^\/]+)?\/plans\/./) || p.hasPrefix(".mux/plans/") { return true }
        guard p.hasPrefix("/") || p.contains(/^[A-Za-z]:\//) else { return false }
        return p.contains(/\/\.(?:xum|mux)(?:-[^\/]+)?\/plans\/./) || p.contains(/\/var\/mux\/plans\/./)
    }

    /// formatPlanLineRange: `L` and the new lines, else the old, else a bare range.
    private static func planRange(_ range: String) -> String {
        let t = range.trimmingCharacters(in: .whitespacesAndNewlines)
        let match = t.firstMatch(of: /\+(\d+(?:-\d+)?)/)?.1 ?? t.firstMatch(of: /(?:^|\s)-(\d+(?:-\d+)?)(?=\s|$)/)?.1
            ?? t.wholeMatch(of: /(\d+(?:-\d+)?)/)?.1
        return match.map { "L" + $0 } ?? range
    }

    /// formatReviewLocationLabel: the card's label, `path:L10-12` (new lines, else old), or the
    /// artifact's path. The message keeps the raw range (formatReviewForModel).
    static func label(_ data: JSONValue) -> String {
        let path = oneLine(data["filePath"]?.string ?? "")
        if let artifact = data["artifact"], artifact != .null { return path }
        let range = data["lineRange"]?.string ?? ""
        let compact = (range.firstMatch(of: /(?:^|\s)\+(\d+(?:-\d+)?)/)?.1 ?? range.firstMatch(of: /(?:^|\s)-(\d+(?:-\d+)?)/)?.1)
            .map(String.init) ?? oneLine(range)
        return "\(path):L\(compact)"
    }

    /// The header line takes a file path as data: a newline or other control character in a path
    /// would otherwise end the line and let the path write its own lines of the message.
    /// A bidi control would reorder what the reviewer sees of it, not what the agent reads.
    static func oneLine(_ s: String) -> String {
        s.unicodeScalars.map { c -> String in
            switch c {
            case "\n": "\\n"
            case "\r": "\\r"
            case "\t": "\\t"
            case _ where c.properties.generalCategory == .control || c == "\u{2028}" || c == "\u{2029}" || c.value == 0x061C
                || (0x200E...0x200F).contains(c.value) || (0x202A...0x202E).contains(c.value) || (0x2066...0x2069).contains(c.value):
                String(format: "\\u{%04X}", c.value)
            default: String(c)
            }
        }.joined()
    }

    /// prepareUserMessageForSend: the reviews, then the typed text.
    static func message(_ reviews: [JSONValue], text: String) -> String {
        guard !reviews.isEmpty else { return text }
        let blocks = reviews.map(forModel).joined(separator: "\n\n")
        return text.isEmpty ? blocks : blocks + "\n\n" + text
    }

    /// The typed text of a sent message whose metadata carries `reviews`. A message the desktop
    /// sent formats some notes its own way (plans, artifacts), so those blocks go as the desktop's
    /// stripReviewBlocksForDisplay removes them.
    static func typedText(_ sent: String, reviews: [JSONValue]) -> String {
        guard !reviews.isEmpty else { return sent }
        let blocks = message(reviews, text: "")
        guard sent.hasPrefix(blocks) else {
            return sent.replacing(/<review>[\s\S]*?<\/review>\s*/, with: "")
                .replacing(/<artifact_annotation\b[^>]*>[\s\S]*?<\/artifact_annotation>\s*/, with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let rest = sent.dropFirst(blocks.count)
        return String(rest.hasPrefix("\n\n") ? rest.dropFirst(2) : rest)
    }

    /// The DiffRenderer comment form's ReviewNoteData for lines of one hunk.
    static func data(filePath: String, lines: [ReviewDiffLine], note: String) -> JSONValue {
        let olds = lines.compactMap(\.oldLine), news = lines.compactMap(\.newLine)
        func range(_ n: [Int]) -> String? {
            guard let lo = n.min(), let hi = n.max() else { return nil }
            return lo == hi ? "\(lo)" : "\(lo)-\(hi)"
        }
        let lineRange = [range(olds).map { "-" + $0 }, range(news).map { "+" + $0 }].compactMap { $0 }.joined(separator: " ")
        let oldWidth = max(1, olds.map { String($0).count }.max() ?? 1)
        let newWidth = max(1, news.map { String($0).count }.max() ?? 1)
        func pad(_ n: Int?, _ width: Int) -> String {
            let s = n.map(String.init) ?? ""
            return String(repeating: " ", count: max(0, width - s.count)) + s
        }
        var code = lines.map { "\(pad($0.oldLine, oldWidth)) \(pad($0.newLine, newWidth)) \($0.indicator) \($0.raw.dropFirst())" }
        if code.count > 20 { code = Array(code.prefix(10)) + ["    (\(code.count - 20) lines omitted)"] + Array(code.suffix(10)) }
        return [
            "filePath": .string(filePath),
            "lineRange": .string(lineRange),
            "selectedCode": .string(code.joined(separator: "\n")),
            "selectedDiff": .string(lines.map(\.raw).joined(separator: "\n")),
            "oldStart": .number(Double(olds.min() ?? 1)),
            "newStart": .number(Double(news.min() ?? 1)),
            "userNote": .string(note.trimmingCharacters(in: .whitespacesAndNewlines)),
        ]
    }
}

/// The workspace's review notes and hunk read marks, which the backend keeps
/// (`workspace.reviewState`), so the desktop and this app share them.
@Observable
final class ReviewStateStore {
    let workspaceId: String
    private let client: APIClient

    private(set) var reviews: [String: ReviewNote] = [:]
    private(set) var readHunks: Set<String> = []
    private(set) var error: String?
    /// Revisions order the feed and write replies within one subscription; nil until its first event.
    private var revision: Double?
    /// Whether this subscription's first snapshot has arrived; until then `attached` is not the backend's.
    private(set) var hydrated = false
    private var hydrationWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]

    init(workspaceId: String, client: APIClient) {
        self.workspaceId = workspaceId
        self.client = client
    }

    /// Attached notes, oldest first: what the next send carries. Any attached note, diff or not
    /// (getAttachedReviews), so an artifact or plan note attached on the desktop is not left out.
    var attached: [ReviewNote] { byAge(reviews.values.filter { $0.status == .attached }) }
    /// The diff notes, for the Changes tab.
    var notes: [ReviewNote] { byAge(reviews.values.filter(\.isDiffNote)) }

    private func byAge(_ notes: some Sequence<ReviewNote>) -> [ReviewNote] {
        notes.sorted { ($0.json["createdAt"]?.double ?? 0) < ($1.json["createdAt"]?.double ?? 0) }
    }

    /// A file's notes, done ones included: the diff keeps them on their lines (DiffRenderer).
    func notes(for path: String) -> [ReviewNote] { notes.filter { $0.filePath == path } }
    /// The notes still to act on, which the file's row counts.
    func openNotes(for path: String) -> [ReviewNote] { notes(for: path).filter { $0.status != .checked } }

    /// A subscription's first snapshot sets the base whatever its revision; anything later that is
    /// older than what was seen is stale (ReviewStateStore.ts).
    func apply(_ snapshot: JSONValue, revision: Double?, first: Bool = false) {
        if !first, let revision, let seen = self.revision, revision < seen { return }
        self.revision = revision ?? self.revision
        let sections = snapshot["sections"]
        reviews = Dictionary((sections?["reviews"]?.object ?? [:]).values.compactMap(ReviewNote.init(json:)).map { ($0.id, $0) },
                             uniquingKeysWith: { _, b in b })
        readHunks = Set((sections?["readState"]?.object ?? [:]).filter { $0.value["isRead"]?.bool == true }.keys)
    }

    /// Follows the review state until the calling task is cancelled, reconnecting with backoff.
    func follow() async {
        var backoff: UInt64 = 1
        while !Task.isCancelled {
            revision = nil
            hydrated = false
            var first = true
            do {
                for try await event in client.subscribe("workspace/reviewState/subscribe", ["workspaceId": .string(workspaceId)]) {
                    backoff = 1
                    guard event["type"]?.string == "snapshot", let snapshot = event["snapshot"] else { continue }
                    apply(snapshot, revision: event["revision"]?.double, first: first)
                    if first { markHydrated() }
                    first = false
                }
            } catch {}
            try? await Task.sleep(nanoseconds: backoff * 1_000_000_000)
            backoff = min(backoff * 2, 15)
        }
    }

    /// readReviewsForSend: the attached notes once the first snapshot is in, waiting up to `timeout`
    /// for it; nil if it did not come, so a send does not drop notes it never saw.
    func attachedForSend(timeout: Duration = .seconds(3)) async -> [ReviewNote]? {
        if !hydrated {
            let id = UUID()
            await withCheckedContinuation { continuation in
                hydrationWaiters[id] = continuation
                Task {
                    try? await Task.sleep(for: timeout)
                    self.hydrationWaiters.removeValue(forKey: id)?.resume()
                }
            }
        }
        return hydrated ? attached : nil
    }

    private func markHydrated() {
        hydrated = true
        let waiters = hydrationWaiters.values
        hydrationWaiters = [:]
        waiters.forEach { $0.resume() }
    }

    @discardableResult
    private func update(_ delta: JSONValue) async -> Bool {
        do {
            let r = try await client.call("workspace/reviewState/update", ["workspaceId": .string(workspaceId), "delta": delta])
            error = nil
            apply(r, revision: r["revision"]?.double)
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    private static var now: Double { (Date().timeIntervalSince1970 * 1000).rounded() }

    /// addReview: a new note goes straight to the composer. It shows only once the backend has it,
    /// since the next snapshot would drop an unsaved one; false leaves the comment with the caller.
    func add(_ data: JSONValue) async -> Bool {
        let suffix = String((0..<7).map { _ in "0123456789abcdefghijklmnopqrstuvwxyz".randomElement()! })
        let id = "review-\(Int(Self.now))-\(suffix)"
        let review: JSONValue = ["id": .string(id), "data": data, "status": "attached", "createdAt": .number(Self.now)]
        return await update(["reviews": ["set": [id: review]]])
    }

    /// Status changes and deletes, like `add`, show only once the backend has them: a change the
    /// backend lost would come back with the next snapshot, and a note shown as detached could then
    /// ride along with an unrelated message. False: nothing changed, and `error` says why. The
    /// write's reply (or a newer snapshot, which includes the write) is what shows it: a reply
    /// older than the feed must not overwrite what the feed has since shown.
    @discardableResult
    func setStatus(_ ids: [String], _ status: ReviewNote.Status) async -> Bool {
        var changed: [String: ReviewNote] = [:]
        for id in ids {
            guard var note = reviews[id], note.status != status, case .object(var o) = note.json else { continue }
            o["status"] = .string(status.rawValue)
            o["statusChangedAt"] = .number(Self.now)
            note.json = .object(o)
            note.status = status
            changed[id] = note
        }
        guard !changed.isEmpty else { return true }
        return await update(["reviews": ["set": .object(changed.mapValues(\.json))]])
    }

    @discardableResult
    func delete(_ id: String) async -> Bool {
        return await update(["reviews": ["delete": [.string(id)]]])
    }

    /// A read mark, like a note, shows only once the backend has it: one it lost would fold the
    /// hunk until the next snapshot silently unfolded it. False: nothing changed, and `error` says why.
    @discardableResult
    func setRead(_ hunkId: String, _ read: Bool) async -> Bool {
        guard read else { return await update(["readState": ["delete": [.string(hunkId)]]]) }
        return await update(["readState": ["set": [hunkId: ["hunkId": .string(hunkId), "isRead": true, "timestamp": .number(Self.now)]]]])
    }
}
