import Foundation
import JavaScriptCore

/// Table data for CSV/TSV artifacts and JSON artifacts with the table hint (the web's csv.ts,
/// jsonData.ts and DataTable.tsx). Only the first `maxRows` rows and `maxColumns` columns are
/// kept; the totals count all of them.
struct ArtifactTable: Equatable {
    /// ARTIFACT_TABLE_MAX_ROWS and ARTIFACT_TABLE_MAX_COLUMNS.
    static let maxRows = 1000
    static let maxColumns = 200

    var columns: [String]
    var rows: [[String]]
    var totalRows: Int
    var totalColumns: Int

    /// Every row padded or cut to the shown columns, as the web's table draws ragged rows.
    var markdown: MarkdownTable {
        let width = min(max(totalColumns, columns.count), Self.maxColumns)
        func fit(_ row: [String]) -> [String] { Array((row + Array(repeating: "", count: max(0, width - row.count))).prefix(width)) }
        return MarkdownTable(alignments: Array(repeating: .leading, count: width), header: fit(columns), rows: rows.map(fit))
    }

    /// RFC-4180-style: quoted fields, `""` escapes, delimiters and newlines inside quotes, CRLF,
    /// LF or CR line endings, ragged rows; the first row is the header. nil for an empty file.
    static func delimited(_ text: String, path: String) -> ArtifactTable? {
        let delimiter: Character = path.lowercased().hasSuffix(".tsv") ? "\t" : ","
        var rows: [[String]] = []
        var totalRows = 0, maxWidth = 0, width = 0
        var row: [String] = [], field = "", inQuotes = false, started = false
        func endField() {
            if row.count < maxColumns { row.append(field) }
            width += 1
            field = ""
        }
        func endRow() {
            endField()
            if totalRows < maxRows + 1 { rows.append(row) }
            totalRows += 1
            maxWidth = max(maxWidth, width)
            width = 0
            row = []
            started = false
        }
        var chars = (text.hasPrefix("\u{FEFF}") ? String(text.dropFirst()) : text).unicodeScalars.makeIterator()
        var next = chars.next()
        while let ch = next {
            next = chars.next()
            if inQuotes {
                if ch == "\"" {
                    if next == "\"" { field.append("\""); next = chars.next() } else { inQuotes = false }
                } else {
                    field.unicodeScalars.append(ch)
                }
            } else if ch == "\"" && field.isEmpty {
                inQuotes = true
                started = true
            } else if Character(ch) == delimiter {
                endField()
                started = true
            } else if ch == "\n" || ch == "\r" {
                if ch == "\r" && next == "\n" { next = chars.next() }
                endRow()
            } else {
                field.unicodeScalars.append(ch)
                started = true
            }
        }
        if started || !field.isEmpty { endRow() }
        guard let header = rows.first else { return nil }
        return ArtifactTable(columns: header, rows: Array(rows.dropFirst()), totalRows: totalRows - 1, totalColumns: maxWidth)
    }

    /// `{ "$xum": "table", "columns"?: [String], "rows": [object | array] }`; nil without the hint.
    static func json(_ text: String) -> ArtifactTable? {
        guard let value = JSONValue.parse(Data(text.utf8)), value["$xum"]?.string == "table",
              let source = value["rows"]?.array, source.allSatisfy({ $0.array != nil || $0.object != nil }) else { return nil }
        var columns: [String]
        if let given = value["columns"] {
            guard let names = given.array?.compactMap(\.string), names.count == given.array?.count else { return nil }
            columns = names
        } else {
            let keys = orderedRowKeys(text)
            let width = source.compactMap { $0.array?.count }.max() ?? 0
            columns = !keys.isEmpty ? keys : (0..<min(width, 100)).map { "\($0 + 1)" }
        }
        var totalColumns = columns.count
        let keys = Array(columns.prefix(maxColumns))
        let rows = source.prefix(maxRows).map { row -> [String] in
            guard let cells = row.array else { return keys.map { cell(row[$0]) } }
            totalColumns = max(totalColumns, cells.count)
            return cells.prefix(maxColumns).map(cell)
        }
        return ArtifactTable(columns: keys, rows: rows, totalRows: source.count, totalColumns: totalColumns)
    }

    /// Object rows' keys in first-seen order, at most 100 (MAX_DERIVED_COLUMNS). JSONValue
    /// objects are dictionaries and lose the file's key order, so JavaScriptCore reads it.
    private static func orderedRowKeys(_ text: String) -> [String] {
        guard let context = JSContext() else { return [] }
        context.setObject(text, forKeyedSubscript: "source" as NSString)
        let script = """
        (() => { const keys = new Set();
          for (const row of JSON.parse(source).rows) {
            if (Array.isArray(row)) continue;
            for (const key of Object.keys(row)) { if (keys.size >= 100) break; keys.add(key); }
          }
          return [...keys]; })()
        """
        return context.evaluateScript(script)?.toArray()?.compactMap { $0 as? String } ?? []
    }

    /// JavaScript's `String(value)` for scalars, JSON for objects and arrays.
    private static func cell(_ value: JSONValue?) -> String {
        switch value {
        case nil, .null?: return ""
        case .string(let s)?: return s
        case .bool(let b)?: return b ? "true" : "false"
        case .number(let n)?:
            return n == n.rounded() && abs(n) < 1e15 ? String(Int64(n)) : String(n)
        case let other?:
            let encoder = JSONEncoder()
            encoder.outputFormatting = .withoutEscapingSlashes
            return (try? encoder.encode(other)).map { String(decoding: $0, as: UTF8.self) } ?? ""
        }
    }
}
