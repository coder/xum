import SwiftUI

/// Glass composer above the tab bar, shared by Chat and NewChat.
struct Composer: View {
    @Binding var text: String
    @Binding var agent: String
    @Binding var modelId: String
    @Binding var thinking: ThinkingLevel
    var placeholder: String
    var isStreaming: Bool
    var contextFraction: Double?
    /// False while the chat cannot take a send yet (transcript or models still loading).
    var ready = true
    var onSend: () -> Void
    var onStop: () -> Void

    @FocusState private var focused: Bool
    @State private var showPicker = false

    private var canSend: Bool {
        ready && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            TextField(placeholder, text: $text, axis: .vertical)
                .textStyle(.body)
                .foregroundStyle(XumColor.contentPrimary)
                .lineLimit(1...6)
                .padding(.horizontal, 2)
                .focused($focused)
            HStack(spacing: ComposerMetrics.spacing) {
                // Clipped, not clip-disabled: on narrow widths (Duo cover) the chips scroll under
                // their own edge instead of drawing over the attach button.
                ScrollView(.horizontal, showsIndicators: false) { chips }
                    .layoutPriority(-1)
                Spacer(minLength: 0)
                contextChip
                attachButton
                sendStopButton
            }
        }
        .padding(.init(top: 12, leading: 16, bottom: 8, trailing: 10))
        .glassRect(26)
        .popover(isPresented: $showPicker, arrowEdge: .bottom) {
            PickersPopover(agent: $agent, modelId: $modelId, thinking: $thinking)
                .presentationCompactAdaptation(.popover)
                .presentationBackground(XumColor.surfacePrimary)
        }
    }

    private var chips: some View {
        HStack(spacing: ComposerMetrics.spacing) {
            chip {
                HStack(spacing: 6) {
                    StatusDot(color: AgentOption.color(agent), size: 8)
                    Text(AgentOption.label(agent))
                }
            }
            chip {
                HStack(spacing: 6) {
                    Text(ModelName.display(modelId))
                    EffortBars(fraction: EffortBars.fraction(of: thinking))
                    Text(thinking.chip)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(XumColor.contentSecondary)
                        .rotationEffect(.degrees(showPicker ? 180 : 0))
                }
            }
        }
    }

    private func chip<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        Button { showPicker = true } label: {
            content()
                .fixedSize()
                .composerChip(isPresented: showPicker)
        }
        .buttonStyle(.plain)
    }

    private var contextChip: some View {
        ContextRing(fraction: contextFraction ?? 0, color: ContextRing.color(contextFraction ?? 0))
            .frame(width: ComposerMetrics.roundButton, height: ComposerMetrics.roundButton)
            .accessibilityElement()
            .accessibilityLabel(contextFraction.map { "Context \(Int(($0 * 100).rounded()))% used" } ?? "Context usage")
    }

    private var attachButton: some View {
        Button { } label: {
            Image(systemName: "paperclip")
                .composerRoundButton()
        }
        .buttonStyle(.plain)
        .disabled(true)
        .opacity(0.5)
        .accessibilityLabel("Attach")
    }

    /// Send; while streaming with an empty field, Stop replaces it.
    @ViewBuilder private var sendStopButton: some View {
        if isStreaming, !canSend {
            Button(action: onStop) {
                Image(systemName: "stop.fill")
                    .font(.system(size: 12, weight: .bold))
                    .composerRoundButton(prominent: true)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop")
        } else {
            Button(action: onSend) {
                Image(systemName: "arrow.up")
                    .composerRoundButton(prominent: true)
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .opacity(canSend ? 1 : 0.32)
            .accessibilityLabel("Send")
        }
    }
}
