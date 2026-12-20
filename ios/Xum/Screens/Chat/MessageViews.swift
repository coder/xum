import SwiftUI
import UIKit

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
        String(s.split(separator: "\n", omittingEmptySubsequences: false).first ?? "")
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

/// Inline markdown (bold, links, inline code). Code runs render mono on `surface-tertiary`.
struct MarkdownInline: View {
    let text: String
    var size: CGFloat = 16

    /// Links take the accent, as the web's `.markdown-content a`; the app's tint is the text colour.
    var body: some View { Text(styled).tint(XumColor.contentLink) }

    private var styled: AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var s = (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
        for run in Array(s.runs) {
            guard let intent = run.inlinePresentationIntent, intent.contains(.code) else { continue }
            s[run.range].foregroundColor = XumColor.contentPrimary
            s[run.range].backgroundColor = XumColor.surfaceTertiary
            s[run.range].font = XumTextStyle.code.font(size: size * 0.88)
        }
        return s
    }
}

struct UserBubble: View {
    let text: String
    /// Not on the server yet: muted, with a clock beside it that takes no space, so the server's
    /// row replaces it in place.
    var sending = false
    /// Sending, but the status lookups ran out without an answer (#8338).
    var unconfirmed = false
    /// Nil for a row that cannot be edited.
    var onEdit: (() -> Void)?
    /// While compacting, loading or sending another edit.
    var editDisabled = false

    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var rowWidth: CGFloat = 0

    private var maxWidth: CGFloat {
        guard sizeClass == .regular, rowWidth > 0 else { return 300 }
        return XumMetrics.userBubbleWidth(in: rowWidth)
    }

    var body: some View {
        Text(text)
            .textStyle(.body)
            .foregroundStyle(sending ? XumColor.contentSecondary : XumColor.contentPrimary)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(XumColor.surfaceTertiary, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(alignment: .bottomLeading) {
                if sending {
                    Image(systemName: unconfirmed ? "exclamationmark.circle" : "clock")
                        .font(.system(size: 12))
                        .foregroundStyle(unconfirmed ? XumColor.warning : XumColor.contentSecondary)
                        .padding(.trailing, 6)
                        .padding(.bottom, 12)
                        .frame(width: 0, alignment: .trailing)
                        .accessibilityHidden(true)
                }
            }
            .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 18, style: .continuous))
            .contextMenu {
                Button { UIPasteboard.general.string = text } label: { Label("Copy", systemImage: "doc.on.doc") }
                if let onEdit {
                    Button(action: onEdit) { Label("Edit", systemImage: "pencil") }
                        .disabled(editDisabled)
                }
            }
            .accessibilityValue(unconfirmed ? "Not confirmed" : sending ? "Sending" : "")
            .frame(maxWidth: maxWidth, alignment: .trailing)
            .frame(maxWidth: .infinity, alignment: .trailing)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { rowWidth = $0 }
    }
}

/// Under a sending row whose lookups ran out. The backend still holds the send; Retry looks it
/// up again, and an unknown one goes out again under the same send id, which the server never
/// accepts twice.
struct UnconfirmedSendFooter: View {
    var onRetry: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Text("Couldn't confirm it was sent")
                .textStyle(.caption)
                .foregroundStyle(XumColor.warning)
            Button(action: onRetry) {
                Text("Retry")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentPrimary)
                    .padding(.horizontal, 12)
                    .frame(height: 28)
                    .background(XumColor.surfaceQuaternary, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Checks again whether the server got this message")
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// A user message's attachment, by name and type, under its bubble.
struct AttachmentChip: View {
    let file: AttachedFile

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: file.mediaType.hasPrefix("image/") ? "photo" : "paperclip")
                .font(.system(size: 13))
                .foregroundStyle(XumColor.contentSecondary)
            Text(file.name)
                .textStyle(.callout)
                .foregroundStyle(XumColor.contentPrimary)
                .lineLimit(1)
                .truncationMode(.middle)
            if !file.mediaType.isEmpty {
                Text(file.mediaType).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: 300, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: XumMetrics.tileRadius).fill(XumColor.surfaceTertiary))
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .combine)
    }
}

/// Reasoning as one quiet line, "Thought for 8 s" (live: "Thinking… 8 s" with a spinner), that
/// expands in place to the text with a left rule (docs/02 §3.1).
struct ThinkingBlock: View {
    let text: String
    let startedAt: Date?
    let endedAt: Date?
    let isStreaming: Bool
    let replayVersion: Int
    var inActivity = false

    @State private var expanded = false
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            header
            if expanded {
                if isStreaming {
                    // Live reasoning shows only its newest lines in a fixed-height window, so the
                    // block does not grow past the screen while it is still being written.
                    StreamingText(text: text, liveReplayVersion: replayVersion) { Text($0) }
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .frame(maxHeight: Self.liveHeight, alignment: .bottom)
                        .clipped()
                        .padding(.leading, 12)
                        .overlay(alignment: .leading) { Rectangle().fill(XumColor.border).frame(width: 2) }
                } else {
                    Text(text)
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .padding(.leading, 12)
                        .overlay(alignment: .leading) { Rectangle().fill(XumColor.border).frame(width: 2) }
                }
            }
        }
    }

    private static let liveHeight: CGFloat = 132

    /// One reasoning part as plain text: trimmed, with runs of blank lines kept to one. Models pad
    /// their reasoning (GLM opens and closes it with newlines and sends a lone newline after each
    /// tool call); the web renders it as Markdown, which drops that, but `Text` showed it as
    /// blank space above and below the thoughts.
    static func tidy(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacing(/\n(?:[ \t]*\n){2,}/, with: "\n\n")
    }

    private var header: some View {
        Button {
            layoutIntent?()
            expanded.toggle()
        } label: {
            HStack(spacing: 8) {
                if inActivity {
                    Image(systemName: "sparkle").frame(width: XumMetrics.space20)
                } else {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                if isStreaming {
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in Text(title(now: ctx.date)) }
                    ProgressView().controlSize(.mini)
                } else {
                    Text(title(now: Date()))
                }
                Spacer(minLength: 0)
                if inActivity { Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption) }
            }
            .textStyle(inActivity ? .callout : .body)
            .foregroundStyle(XumColor.contentSecondary)
            .frame(minHeight: inActivity ? XumMetrics.touchTarget : XumMetrics.space32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(expanded ? "Hides the reasoning" : "Shows the reasoning")
    }

    private func title(now: Date) -> String {
        let seconds = startedAt.map { Int(max(0, (isStreaming ? now : (endedAt ?? now)).timeIntervalSince($0))) }
        if isStreaming { return seconds.map { "Thinking… \(ChatFormat.spacedDuration($0))" } ?? "Thinking…" }
        guard let seconds, seconds >= 1 else { return "Thinking" }
        return "Thought for " + (inActivity ? ChatFormat.duration(TimeInterval(seconds)) : ChatFormat.spacedDuration(seconds))
    }
}

/// Under the last reply of a finished turn: Copy, Fork from here, More (Start Here, Show
/// Markdown source), then `model · time` (AssistantMessage.tsx's buttons).
struct MessageFooter: View {
    let message: ChatMessage
    /// AssistantMessage's response fork; nil where the web hides it (scratch chats).
    var onFork: (() -> Void)?
    var forkDisabled = false
    var onStartHere: (() -> Void)?
    var startHereDisabled = false
    @Binding var showSource: Bool

    var body: some View {
        HStack(spacing: 4) {
            iconButton("doc.on.doc", "Copy reply") { UIPasteboard.general.string = message.text }
            if let onFork {
                iconButton("arrow.triangle.branch", "Fork from here", action: onFork)
                    .accessibilityHint("Fork a new workspace from this response")
                    .disabled(forkDisabled)
            }
            Menu {
                if let onStartHere {
                    Button(action: onStartHere) { Label("Start Here", systemImage: "text.line.first.and.arrowtriangle.forward") }
                        .disabled(startHereDisabled)
                }
                Toggle(isOn: $showSource) { Label("Show Markdown source", systemImage: "doc.plaintext") }
            } label: {
                Image(systemName: "ellipsis").font(.system(size: 13))
                    .frame(width: 36, height: 36)
                    .contentShape(ComposerHitShape(outset: 4))
            }
            .accessibilityLabel("More actions")
            Spacer(minLength: 8)
            Text(footerText)
                .textStyle(.meta)
                .foregroundStyle(XumColor.contentSecondary)
                .lineLimit(1)
        }
        .padding(.leading, -8)
        .foregroundStyle(XumColor.contentSecondary)
    }

    private var footerText: String {
        let model = ModelName.display(message.model)
        let time = message.timestamp.map { ChatFormat.time.string(from: $0) } ?? ""
        return time.isEmpty ? model : "\(model) · \(time)"
    }

    private func iconButton(_ symbol: String, _ label: String, action: @escaping () -> Void = {}) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 13))
                .frame(width: 36, height: 36)
                .contentShape(ComposerHitShape(outset: 4))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// Show Markdown source: the reply as typed, in mono.
struct MarkdownSourceView: View {
    let text: String

    var body: some View {
        Text(text)
            .textStyle(.codeBlock)
            .foregroundStyle(XumColor.contentPrimary)
            .textSelection(.enabled)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

/// The `/compact` request row: a short centered marker instead of the long summarization prompt.
struct CompactionRequestMarker: View {
    let command: String

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.down.right.and.arrow.up.left").font(.system(size: 11, weight: .semibold))
            Text(command).textStyle(.meta)
        }
        .foregroundStyle(XumColor.contentSecondary)
        .padding(.horizontal, 12)
        .frame(height: 28)
        .background(Capsule().strokeBorder(XumColor.border))
        .frame(maxWidth: .infinity)
    }
}

/// Compaction summary: what the agent keeps of the history before it. Collapsed to a few lines,
/// with a live "Compacting" state while the summary streams.
struct CompactionCard: View {
    let message: ChatMessage
    let source: String
    let replayVersion: Int

    @State private var expanded = false
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    private var title: String {
        if message.isStreaming { return "Compacting conversation" }
        switch source {
        case "idle": return "Idle-compacted"
        case "auto": return "Auto-compacted"
        case "heartbeat": return "Compacted by heartbeat"
        default: return "Conversation compacted"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                layoutIntent?()
                expanded.toggle()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "arrow.down.right.and.arrow.up.left").font(.system(size: 13, weight: .semibold))
                    Text(title).textStyle(.rowTitle, size: 14)
                    if message.isStreaming { ProgressView().controlSize(.mini) }
                    Spacer(minLength: 8)
                    if let t = message.timestamp {
                        Text(ChatFormat.time.string(from: t)).textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
                    }
                    Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.system(size: 10, weight: .semibold))
                }
                .foregroundStyle(XumColor.contentPrimary)
                .frame(minHeight: 28)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Text("Earlier messages were summarized so the agent can keep going with a smaller context.")
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary)
            if !message.text.isEmpty {
                StreamingText(text: message.text, liveReplayVersion: message.isStreaming ? replayVersion : nil) { text in
                    if expanded {
                        AssistantTextView(text: text)
                    } else {
                        Text(text)
                            .textStyle(.callout)
                            .foregroundStyle(XumColor.contentPrimary)
                            .lineLimit(4)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(XumColor.surfacePrimary, in: RoundedRectangle(cornerRadius: XumMetrics.tileRadius, style: .continuous))
                if !expanded, message.text.count > 240 || ChatFormat.lineCount(message.text) > 4 {
                    Button("Show summary") {
                        layoutIntent?()
                        expanded = true
                    }
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentLink)
                }
            }
        }
        .padding(14)
        .card()
    }
}

/// Top-of-transcript control for the rows before the oldest loaded one.
struct LoadOlderButton: View {
    let loading: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if loading { ProgressView().controlSize(.mini) } else { Image(systemName: "clock.arrow.circlepath") }
                Text(loading ? "Loading…" : "Earlier messages")
            }
            .textStyle(.caption)
            .foregroundStyle(XumColor.contentSecondary)
            .padding(.horizontal, 14)
            .frame(height: 32)
            .background(Capsule().strokeBorder(XumColor.border))
        }
        .buttonStyle(.plain)
        .disabled(loading)
        .frame(maxWidth: .infinity)
    }
}

/// Floats over the transcript above the composer while the reader is off the end, like the
/// web's Jump to bottom chip.
struct JumpToEndButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label("Jump to bottom", systemImage: "arrow.down")
                .composerChip(floating: true)
        }
        .buttonStyle(.plain)
        .keyboardShortcut("g", modifiers: [.control, .option])
    }
}
