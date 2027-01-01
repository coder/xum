import Foundation

/// Lenient JSON tree for server payloads: tool args/results and chat events are untyped, and the
/// server adds fields and event types over time, so decoding must never fail on shape.
nonisolated enum JSONValue: Codable, Hashable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    subscript(key: String) -> JSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }
    subscript(index: Int) -> JSONValue? {
        if case .array(let a) = self, a.indices.contains(index) { return a[index] }
        return nil
    }
    var string: String? { if case .string(let s) = self { return s }; return nil }
    var double: Double? { if case .number(let n) = self { return n }; return nil }
    var int: Int? { double.flatMap { $0 >= Double(Int.min) && $0 < Double(Int.max) ? Int($0) : nil } }
    var bool: Bool? { if case .bool(let b) = self { return b }; return nil }
    var array: [JSONValue]? { if case .array(let a) = self { return a }; return nil }
    var object: [String: JSONValue]? { if case .object(let o) = self { return o }; return nil }
    var isNull: Bool { if case .null = self { return true }; return false }

    /// A tool's JSON output part (`{ type: "json", value }`) as its value; any other output as it is.
    var toolValue: JSONValue { self["type"]?.string == "json" ? self["value"] ?? self : self }

    static func parse(_ data: Data) -> JSONValue? { try? JSONDecoder().decode(JSONValue.self, from: data) }

    var prettyString: String {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let d = try? enc.encode(self) else { return "" }
        return String(decoding: d, as: UTF8.self)
    }
}

nonisolated extension JSONValue: ExpressibleByStringLiteral, ExpressibleByDictionaryLiteral, ExpressibleByBooleanLiteral, ExpressibleByArrayLiteral, ExpressibleByIntegerLiteral {
    init(stringLiteral value: String) { self = .string(value) }
    init(dictionaryLiteral elements: (String, JSONValue)...) { self = .object(Dictionary(elements, uniquingKeysWith: { $1 })) }
    init(booleanLiteral value: Bool) { self = .bool(value) }
    init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
    init(integerLiteral value: Int) { self = .number(Double(value)) }
}

nonisolated extension JSONValue {
    /// Stable JSON.stringify for history fingerprints and plugin reviews. JavaScript enumerates
    /// array indices numerically before other names, which stableStringify sorts by UTF-16.
    func jsStringify(pretty: Bool = false) -> String {
        stringify(indent: pretty ? "" : nil)
    }

    private func stringify(indent: String?) -> String {
        let inner = indent.map { $0 + "  " }
        func wrap(_ open: String, _ parts: [String], _ close: String) -> String {
            guard let inner, let indent, !parts.isEmpty else { return open + parts.joined(separator: ",") + close }
            return open + "\n" + inner + parts.joined(separator: ",\n" + inner) + "\n" + indent + close
        }
        switch self {
        case .null: return "null"
        case .bool(let b): return b ? "true" : "false"
        case .number(let n): return Self.jsNumber(n)
        case .string(let s): return Self.jsQuote(s)
        case .array(let a): return wrap("[", a.map { $0.stringify(indent: inner) }, "]")
        case .object(let o):
            let separator = indent == nil ? ":" : ": "
            return wrap("{", Self.memberOrder(o.keys).map { key in
                Self.jsQuote(key) + separator + o[key]!.stringify(indent: inner)
            }, "}")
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

    /// JavaScript's Number to String, from Swift's shortest round-trip digits.
    static func jsNumber(_ d: Double) -> String {
        guard d.isFinite else { return "null" }
        if d == 0 { return "0" }
        let parts = "\(abs(d))".lowercased().split(separator: "e", maxSplits: 1)
        let mantissa = String(parts[0])
        let exponent = parts.count > 1 ? Int(parts[1]) ?? 0 : 0
        let dot = mantissa.firstIndex(of: ".")
        let whole = dot.map { String(mantissa[..<$0]) } ?? mantissa
        let fraction = dot.map { String(mantissa[mantissa.index(after: $0)...]) } ?? ""
        var digits = whole + fraction
        var point = whole.count + exponent
        while digits.count > 1, digits.hasPrefix("0") {
            digits.removeFirst()
            point -= 1
        }
        while digits.count > 1, digits.hasSuffix("0") { digits.removeLast() }
        let k = digits.count
        let s: String
        if k <= point, point <= 21 {
            s = digits + String(repeating: "0", count: point - k)
        } else if point > 0, point <= 21 {
            s = String(digits.prefix(point)) + "." + String(digits.dropFirst(point))
        } else if point > -6, point <= 0 {
            s = "0." + String(repeating: "0", count: -point) + digits
        } else {
            let e = point - 1
            let rest = digits.dropFirst()
            s = String(digits.prefix(1)) + (rest.isEmpty ? "" : "." + rest) + "e" + (e < 0 ? "-" : "+") + String(abs(e))
        }
        return d < 0 ? "-" + s : s
    }

    static func jsQuote(_ s: String) -> String {
        var out = "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if u.value < 0x20 { out += String(format: "\\u%04x", u.value) } else { out.unicodeScalars.append(u) }
            }
        }
        return out + "\""
    }
}
