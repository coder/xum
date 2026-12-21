import SwiftUI
import UIKit

/// Assistant message text, one view per top-level block. A streaming message re-splits only its
/// growing tail, and finished blocks compare equal, so SwiftUI skips their bodies.
struct AssistantTextView: View {
    let text: String

    @State private var splitter = MarkdownSplitter()

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(splitter.blocks(text)) { block in
                MarkdownBlockView(block: block).equatable()
            }
        }
        .textSelection(.enabled)
        .textStyle(.body)
        .foregroundStyle(XumColor.contentPrimary)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Growth of the streaming tail must not animate the rows above it.
        .transaction { $0.animation = nil }
    }
}

struct MarkdownBlockView: View, Equatable {
    let block: MarkdownBlock

    var body: some View {
        switch block.kind {
        case .prose: MarkdownProse(text: block.text)
        case .code(let info, _): CodeBlock(code: block.text, language: SyntaxLanguage(fence: info))
        }
    }
}

/// Fenced code block: the web's Geist Mono 12/20 on `surface-primary` in a `border` frame,
/// horizontally scrollable, highlighted when the fence names a language, with the web's copy
/// button over the top right corner.
struct CodeBlock: View {
    let code: String
    var language: SyntaxLanguage?

    @State private var copied = false

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Group {
                if let language { Text(Syntax.highlight(code, language: language)) } else { Text(code) }
            }
            .textStyle(.markdownCode)
            .foregroundStyle(XumColor.contentPrimary)
            .textSelection(.enabled)
            .padding(.vertical, 8)
            .padding(.leading, 12)
            .padding(.trailing, 40)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous).fill(XumColor.surfacePrimary))
        .overlay(RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous).strokeBorder(XumColor.border))
        .overlay(alignment: .topTrailing) { copyButton }
    }

    private var copyButton: some View {
        Button {
            UIPasteboard.general.string = code
            copied = true
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(XumColor.contentSecondary)
                .frame(width: 26, height: 26)
                .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: XumMetrics.tileSmallRadius))
                .contentShape(ComposerHitShape(outset: 9))
        }
        .buttonStyle(.plain)
        .padding(5)
        .accessibilityLabel(copied ? "Copied" : "Copy code")
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(2))
            copied = false
        }
    }
}

/// Markdown prose: headings and list items get their own lines (AttributedString's inline
/// parsing leaves `#` and `-` as literal text); everything else is inline markdown.
struct MarkdownBlocks: View {
    let text: String

    private enum Block {
        case heading(Int, String)
        case bullet(String, String)
        case paragraph(String)
    }

    var body: some View {
        let blocks = parse()
        VStack(alignment: .leading, spacing: 6) {
            ForEach(blocks.indices, id: \.self) { i in
                switch blocks[i] {
                case .heading(let level, let t):
                    MarkdownInline(text: t, size: level == 1 ? 20 : level == 2 ? 18 : 16)
                        .font(.geist(level == 1 ? 20 : level == 2 ? 18 : 16, weight: .semibold))
                        .padding(.top, i == 0 ? 0 : 6)
                case .bullet(let marker, let t):
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(marker).foregroundStyle(XumColor.contentSecondary)
                        MarkdownInline(text: t)
                    }
                    .padding(.leading, 4)
                case .paragraph(let t):
                    MarkdownInline(text: t)
                }
            }
        }
    }

    private func parse() -> [Block] {
        var out: [Block] = []
        var para: [String] = []
        func flush() {
            if !para.isEmpty { out.append(.paragraph(para.joined(separator: "\n"))) }
            para = []
        }
        for raw in text.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if let m = line.wholeMatch(of: /(#{1,6})\s+(.*)/) {
                flush()
                out.append(.heading(m.1.count, String(m.2)))
            } else if let m = line.wholeMatch(of: /[-*+]\s+(.*)/) {
                flush()
                out.append(.bullet("•", String(m.1)))
            } else if let m = line.wholeMatch(of: /(\d+[.)])\s+(.*)/) {
                flush()
                out.append(.bullet(String(m.1), String(m.2)))
            } else if line.isEmpty {
                flush()
            } else {
                para.append(raw)
            }
        }
        flush()
        return out
    }
}
