import SwiftUI

/// Agent roster for the composer chip and the pickers popover.
enum AgentOption {
    static let all: [(id: String, label: String, color: Color)] = [
        ("exec", "Exec", XumColor.agentExec),
        ("plan", "Plan", XumColor.agentPlan),
        ("ask", "Ask", XumColor.agentAsk),
        ("explore", "Explore", XumColor.agentExplore),
    ]

    static let selectable: Set<String> = ["exec", "plan"]

    static func label(_ id: String) -> String { all.first { $0.id == id }?.label ?? id.capitalized }
    static func color(_ id: String) -> Color { all.first { $0.id == id }?.color ?? XumColor.agentExec }
}

/// Agent / model / thinking picker, opened from the composer chips.
struct PickersPopover: View {
    @Binding var agent: String
    @Binding var modelId: String
    @Binding var thinking: ThinkingLevel

    @Environment(\.dismiss) private var dismiss

    @Environment(AppModel.self) private var app

    /// Every level, as the New Chat picker offers; the server clamps one a model does not support.
    private var levels: [ThinkingLevel] { ThinkingLevel.allCases }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SectionLabel("Agent")
                .padding(.init(top: 12, leading: 18, bottom: 8, trailing: 18))
            HStack(spacing: 6) {
                ForEach(AgentOption.all, id: \.id) { a in
                    // The server has no user-selectable Ask or Explore agent yet (docs/07), so
                    // those pills show the design but stay disabled.
                    agentPill(a)
                        .disabled(!AgentOption.selectable.contains(a.id))
                        .opacity(AgentOption.selectable.contains(a.id) ? 1 : 0.45)
                }
            }
            .padding(.horizontal, 12)
            divider
            SectionLabel("Model")
                .padding(.init(top: 10, leading: 18, bottom: 4, trailing: 18))
            ForEach(app.modelChoices, id: \.self) { m in
                modelRow(m)
            }
            divider
            HStack {
                SectionLabel("Thinking")
                Spacer()
                Text(thinking.label).textStyle(.rowTitle, size: 14).foregroundStyle(XumColor.contentPrimary)
            }
            .padding(.init(top: 10, leading: 18, bottom: 0, trailing: 18))
            Slider(value: sliderBinding, in: 0...Double(levels.count - 1), step: 1)
                .tint(XumColor.contentPrimary)
                .padding(.horizontal, 18)
                .padding(.top, 8)
            HStack {
                ForEach(levels, id: \.self) { l in
                    Text(l.chip)
                        .textStyle(.meta)
                        .foregroundStyle(l == thinking ? XumColor.contentPrimary : XumColor.contentSecondary)
                    if l != .max { Spacer() }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 2)
            .padding(.bottom, 14)
        }
        .frame(width: 330)
    }

    private var divider: some View {
        Rectangle().fill(XumColor.border).frame(height: 1)
            .padding(.init(top: 14, leading: 0, bottom: 4, trailing: 0))
    }

    private func agentPill(_ a: (id: String, label: String, color: Color)) -> some View {
        let selected = agent == a.id
        return Button {
            agent = a.id
            dismiss()
        } label: {
            HStack(spacing: 6) {
                StatusDot(color: a.color, size: 8)
                Text(a.label)
            }
            .textStyle(.rowTitle, size: 14)
            .foregroundStyle(selected ? XumColor.contentInvert : XumColor.contentPrimary)
            .frame(maxWidth: .infinity)
            .frame(height: 40)
            .background(selected ? XumColor.surfaceInvertPrimary : XumColor.surfaceSecondary, in: Capsule())
            .overlay(Capsule().strokeBorder(selected ? .clear : XumColor.border, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    private func modelRow(_ m: String) -> some View {
        let selected = modelId == m
        return Button {
            modelId = m
            dismiss()
        } label: {
            HStack(spacing: 10) {
                Text(ModelName.display(m)).lineLimit(1)
                Spacer(minLength: 8)
                Text(ModelName.provider(m)).textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
                Image(systemName: "checkmark")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(XumColor.contentPrimary)
                    .opacity(selected ? 1 : 0)
                    .accessibilityHidden(true)
            }
            .textStyle(.callout)
            .foregroundStyle(selected ? XumColor.contentPrimary : XumColor.contentSecondary)
            .padding(.horizontal, XumMetrics.space8)
            .frame(minHeight: XumMetrics.touchTarget)
            .background(selected ? XumColor.surfaceSecondary : .clear, in: RoundedRectangle(cornerRadius: 6))
            .padding(.horizontal, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var sliderBinding: Binding<Double> {
        Binding(
            get: { Double(levels.firstIndex(of: thinking) ?? 2) },
            set: { thinking = levels[Int($0)] }
        )
    }
}