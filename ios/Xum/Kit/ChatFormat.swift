import Foundation

/// Formatting helpers shared by the chat screens.
enum ChatFormat {
    /// `42s`, `1m 12s`
    static func duration(_ t: TimeInterval) -> String {
        let s = max(0, Int(t))
        if s < 60 { return "\(s)s" }
        return "\(s / 60)m \(s % 60)s"
    }

    /// "8 s", "1 min 12 s": the thinking row's duration.
    static func spacedDuration(_ seconds: Int) -> String {
        seconds < 60 ? "\(seconds) s" : "\(seconds / 60) min \(seconds % 60) s"
    }

    static let time: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "h:mm a"
        return f
    }()

    static func lineCount(_ s: String?) -> Int {
        guard let s, !s.isEmpty else { return 0 }
        return s.components(separatedBy: "\n").count
    }

    static func firstLine(_ s: String) -> String {
        String(s.prefix { $0 != "\n" })
    }

    /// Best-effort text of a tool result; the server's result shape varies per tool.
    static func outputText(_ output: JSONValue?) -> String {
        guard let output, !output.isNull else { return "" }
        if let t = output["text"]?.string { return t }
        if let t = output["stdout"]?.string { return t }
        if let c = output["content"]?.string { return c }
        return output.prettyString
    }
}
