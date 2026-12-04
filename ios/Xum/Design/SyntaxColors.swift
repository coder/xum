import SwiftUI

/// Token colors for code, from the kit's syntax and git tokens. Plain text keeps the
/// surrounding foreground.
nonisolated enum Syntax {
    static func color(_ kind: SyntaxToken.Kind) -> Color? {
        switch kind {
        case .plain: nil
        case .keyword, .tag: XumColor.syntaxKey
        case .string: XumColor.syntaxString
        case .comment: XumColor.contentSecondary
        case .number, .inserted: XumColor.gitAdded
        case .type, .property, .variable, .meta: XumColor.highlightSky
        case .deleted: XumColor.gitDeleted
        }
    }

    static func highlight(_ code: String, language: SyntaxLanguage) -> AttributedString {
        let key = "\(language.rawValue)\u{0}\(code)" as NSString
        if let hit = highlights.object(forKey: key) { return hit.value }
        var out = AttributedString()
        for t in SyntaxHighlighter.tokenize(code, language: language) {
            var piece = AttributedString(t.text)
            if let c = color(t.kind) { piece.foregroundColor = c }
            out += piece
        }
        highlights.setObject(Highlighted(out), forKey: key)
        return out
    }

    /// A code block is highlighted again each time its row's cell is created (opening a chat,
    /// scrolling back to it); its colors are dynamic, so one result serves both appearances.
    /// NSCache is thread-safe, which its Swift overlay does not declare.
    private nonisolated(unsafe) static let highlights: NSCache<NSString, Highlighted> = {
        let cache = NSCache<NSString, Highlighted>()
        cache.countLimit = 500
        return cache
    }()

    private final class Highlighted: Sendable {
        let value: AttributedString
        init(_ value: AttributedString) { self.value = value }
    }

    /// A diff line's text: in its file's language, else as TypeScript (the most common case).
    static func highlight(_ line: String, path: String? = nil) -> AttributedString {
        highlight(line, language: path.flatMap(SyntaxLanguage.init(path:)) ?? .typescript)
    }
}
