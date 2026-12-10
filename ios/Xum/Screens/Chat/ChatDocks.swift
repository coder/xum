import SwiftUI

// MARK: - Dock frame

/// A rounded row above the composer (docs/05 §4: radius 18, padding 10 by 14).
struct DockFrame<Content: View>: View {
    var tint: Color?
    @ViewBuilder var content: Content

    var body: some View {
        content
            .padding(.vertical, 10)
            .padding(.horizontal, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tint.map { $0.opacity(0.08) } ?? XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(tint.map { $0.opacity(0.34) } ?? XumColor.border))
    }
}

/// The capsule action inside a dock or card (36 pt high, 44 pt hit area).
struct DockButton: View {
    let title: String
    var primary = false
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .textStyle(.rowTitle, size: 15)
                .lineLimit(1)
                .fixedSize()
                .foregroundStyle(primary ? XumColor.contentInvert : XumColor.contentPrimary)
                .padding(.horizontal, 14)
                .frame(height: 36)
                .background(primary ? XumColor.contentPrimary : XumColor.surfaceQuaternary, in: Capsule())
                .contentShape(ComposerHitShape(outset: 0))
        }
        .buttonStyle(.plain)
    }
}

private struct DockCloseButton: View {
    let label: String
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(XumColor.contentPrimary)
                .frame(width: 32, height: 32)
                .contentShape(ComposerHitShape(outset: 6))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

private struct DockCaption: View {
    let text: String
    var color = XumColor.contentSecondary

    var body: some View {
        Text(text).textStyle(.label).foregroundStyle(color).lineLimit(2).multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// "+2" on the right of the one dock a short window shows.
struct HiddenDocksBadge: View {
    let count: Int

    var body: some View {
        Text("+\(count)")
            .textStyle(.meta)
            .monospacedDigit()
            .foregroundStyle(XumColor.contentSecondary)
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(XumColor.surfaceTertiary, in: Capsule())
            .accessibilityLabel("\(count) more")
    }
}

// MARK: - Connection

/// H9: "Reconnecting to <server>", `attempt n · next in n s`, Try Now.
struct ConnectionDock: View {
    let serverName: String
    let attempt: Int
    let nextAttemptAt: Date?
    var hidden = 0
    var onTryNow: () -> Void

    var body: some View {
        DockFrame {
            HStack(spacing: 12) {
                ProgressView().controlSize(.small)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Reconnecting to \(serverName)")
                        .textStyle(.rowTitle, size: 15)
                        .foregroundStyle(XumColor.contentPrimary)
                        .lineLimit(1)
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in
                        Text(detail(now: ctx.date)).textStyle(.code).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
                    }
                }
                .layoutPriority(1)
                Spacer(minLength: 4)
                if hidden > 0 { HiddenDocksBadge(count: hidden) }
                DockButton(title: "Try Now", action: onTryNow)
            }
        }
        .accessibilityElement(children: .contain)
    }

    private func detail(now: Date) -> String {
        guard let at = nextAttemptAt else { return "attempt \(attempt)" }
        let s = Int(max(0, at.timeIntervalSince(now)).rounded(.up))
        return s > 0 ? "attempt \(attempt) · next in \(s) s" : "attempt \(attempt)"
    }
}

// MARK: - Queued

/// H2: the queued follow-up (QueuedMessage.tsx). Caption with its dispatch mode, the text (the
/// web shows all of it; a few lines here keep the composer in view), Send Now and remove. The
/// caption opens the mode switch and Edit.
struct QueuedDock: View {
    let queued: QueuedMessage
    var error: String?
    var sendingNow: Bool
    var canSendNow: Bool
    var hidden = 0
    var onSendNow: () -> Void
    var onRemove: () -> Void
    var onEdit: () -> Void
    /// While a sent message is open for editing.
    var editDisabled = false
    var onMode: (QueuedMessage.DispatchMode) -> Void

    var body: some View {
        DockFrame {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    Menu {
                        Picker("Send", selection: Binding(get: { queued.dispatchMode }, set: onMode)) {
                            ForEach(QueuedMessage.DispatchMode.allCases, id: \.self) { mode in
                                Text(mode.menuLabel).tag(mode)
                            }
                        }
                        if !queued.isArtifactSend {
                            Divider()
                            Button(action: onEdit) { Label("Edit", systemImage: "pencil") }
                                .disabled(editDisabled)
                        }
                    } label: {
                        DockCaption(text: "Queued · \(queued.dispatchMode.statusLabel)")
                    }
                    .accessibilityLabel("Queued, \(queued.dispatchMode.statusLabel.lowercased())")
                    if !queued.reviews.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(Array(queued.reviews.enumerated()), id: \.offset) { _, r in ReviewNoteChip(data: r) }
                            }
                        }
                    }
                    Text(queued.preview)
                        .textStyle(.body)
                        .foregroundStyle(XumColor.contentPrimary)
                        .lineLimit(3)
                    if let error {
                        Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive).lineLimit(2)
                    }
                }
                .layoutPriority(1)
                Spacer(minLength: 4)
                if hidden > 0 { HiddenDocksBadge(count: hidden) }
                if canSendNow {
                    if sendingNow {
                        ProgressView().controlSize(.small).frame(width: 44)
                    } else {
                        DockButton(title: "Send Now", action: onSendNow)
                    }
                }
                DockCloseButton(label: "Remove queued message", action: onRemove)
            }
        }
    }
}

// MARK: - Not sent

/// H9: a message the server did not take. A held input offers Send Again and discard; a refused
/// send (its text is back in the field) shows the reason and can be dismissed.
struct NotSentDock: View {
    var reason: String?
    var text: String?
    var hidden = 0
    var onSendAgain: (() -> Void)?
    var onDiscard: () -> Void
    var discardLabel = "Discard unsent message"

    var body: some View {
        DockFrame {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    DockCaption(text: "Not sent", color: XumColor.destructive)
                    if let reason, !reason.isEmpty {
                        Text(reason).textStyle(.caption).foregroundStyle(XumColor.contentSecondary).lineLimit(2)
                    }
                    if let text {
                        Text(text.isEmpty ? "No text" : text)
                            .textStyle(.body)
                            .foregroundStyle(XumColor.contentPrimary)
                            .lineLimit(1)
                    }
                }
                .layoutPriority(1)
                Spacer(minLength: 4)
                if hidden > 0 { HiddenDocksBadge(count: hidden) }
                if let onSendAgain { DockButton(title: "Send Again", action: onSendAgain) }
                DockCloseButton(label: discardLabel, action: onDiscard)
            }
        }
    }
}

// MARK: - Status line

/// H2: spinner, phrase, then `elapsed · model` in mono. Announced politely as it changes.
struct StatusLineView: View {
    let phrase: String
    var startedAt: Date?
    var model: String?

    var body: some View {
        HStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text(phrase)
                .textStyle(.body)
                .foregroundStyle(XumColor.contentSecondary)
                .lineLimit(1)
            Spacer(minLength: 8)
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                Text(trailing(now: ctx.date))
                    .textStyle(.code, size: 14)
                    .monospacedDigit()
                    .foregroundStyle(XumColor.contentSecondary)
                    .lineLimit(1)
            }
            .accessibilityHidden(true)
        }
        .frame(minHeight: 28)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.updatesFrequently)
        .onChange(of: phrase) { _, new in
            AccessibilityNotification.Announcement(new).post()
        }
    }

    private func trailing(now: Date) -> String {
        let elapsed = startedAt.map { ChatFormat.duration(max(0, now.timeIntervalSince($0))) }
        let name = model.map { ModelName.display($0) }
        return [elapsed, name].compactMap { $0 }.joined(separator: " · ")
    }
}
