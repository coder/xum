import Foundation

nonisolated extension String {
    var capitalizingFirst: String { prefix(1).uppercased() + dropFirst() }
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    var nilIfEmpty: String? { isEmpty ? nil : self }
    /// The last segment of a path of any platform; the text itself when it has none.
    var lastPathSegment: String { split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? self }
}

nonisolated extension CharacterSet {
    /// The characters encodeURIComponent leaves as they are.
    static let uriComponentAllowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
}
