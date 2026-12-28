import SwiftUI

/// A quiet centered "Interrupted" line under a cut-short turn, with Continue on the tail when
/// the server can resume it (the web's InterruptedBarrier).
struct InterruptedMarker: View {
    var canContinue: Bool
    var busy = false
    var error: String?
    var onContinue: () -> Void = {}

    var body: some View {
        VStack(spacing: 6) {
            HStack(spacing: 10) {
                Rectangle().fill(XumColor.border).frame(height: 1)
                Text("Interrupted").textStyle(.caption).foregroundStyle(XumColor.warning)
                if canContinue {
                    Button(action: onContinue) {
                        Text("Continue").textStyle(.rowTitle, size: 13).foregroundStyle(XumColor.contentPrimary)
                            .frame(minHeight: 32)
                            .contentShape(ComposerHitShape(outset: 6))
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                    .accessibilityLabel("Continue interrupted response")
                }
                Rectangle().fill(XumColor.border).frame(height: 1)
            }
            if canContinue, let error {
                Text("Couldn't continue: \(error)").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    .multilineTextAlignment(.center)
            }
        }
        .padding(.vertical, 4)
    }
}

/// H9: a stream error as a card: title by type, the server's message, then what can be done.
/// Only the newest one, once the turn is over, carries actions.
struct StreamErrorCard: View {
    let failure: StreamFailure?
    var retry: AutoRetryStatus?
    var actionable: Bool
    var busy = false
    var retryError: String?
    var onRetry: () -> Void = {}
    var onStopRetrying: () -> Void = {}
    var onCompact: () -> Void = {}

    var body: some View {
        ErrorAlertBox(message: failure?.title ?? "Something went wrong") {
            if let body = bodyText {
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    Text(body(ctx.date)).textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if let retryError, actionable {
                Text("Retry failed: \(retryError)").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
            if actionable {
                HStack(spacing: 10) { actions }
                    .disabled(busy)
            }
        }
    }

    private var bodyText: ((Date) -> String)? {
        let message = failure?.message
        guard message != nil || retry != nil else { return nil }
        return { now in
            [message, retry.map { $0.line(now: now) }].compactMap { $0 }.joined(separator: " ")
        }
    }

    @ViewBuilder private var actions: some View {
        if failure?.isContextFull == true {
            DockButton(title: "Compact & retry", primary: true, action: onCompact)
        } else if retry?.isActive == true {
            // RetryBarrier offers no manual Retry while an automatic one is armed: it would race it.
            DockButton(title: "Stop Retrying", action: onStopRetrying)
        } else {
            DockButton(title: "Retry", primary: true, action: onRetry)
        }
    }
}

/// History replay failed: a card in an otherwise empty transcript, or under the one kept from
/// memory when a reconnect's replay fails.
struct ReplayFailedCard: View {
    var onTryAgain: () -> Void

    var body: some View {
        ErrorAlertBox(message: "This chat's history could not be loaded.") {
            DockButton(title: "Try Again", primary: true, action: onTryAgain)
        }
    }
}
