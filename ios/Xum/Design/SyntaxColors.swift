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
        var out = AttributedString()
        for t in SyntaxHighlighter.tokenize(code, language: language) {
            var piece = AttributedString(t.text)
            if let c = color(t.kind) { piece.foregroundColor = c }
            out += piece
        }
        return out
    }

    /// A diff line's text: in its file's language, else as TypeScript (the most common case).
    static func highlight(_ line: String, path: String? = nil) -> AttributedString {
        highlight(line, language: path.flatMap(SyntaxLanguage.init(path:)) ?? .typescript)
    }
}
