import SwiftUI
import UIKit

/// Names and dot colors of agents when the server's list does not say (or has not loaded).
enum AgentOption {
    static let all: [(id: String, label: String, color: Color)] = [
        ("exec", "Exec", XumColor.contentPrimary),
        ("plan", "Plan", XumColor.contentLink),
        ("ask", "Ask", XumColor.agentAsk),
        ("explore", "Explore", XumColor.agentExplore),
    ]

    static func label(_ id: String) -> String { all.first { $0.id == id }?.label ?? id.capitalized }
    static func color(_ id: String) -> Color { all.first { $0.id == id }?.color ?? XumColor.contentSecondary }

    /// `uiColor` when the server sends a hex color, else the built-in color.
    static func color(_ id: String, descriptor: AgentDescriptor?) -> Color {
        if let hex = descriptor?.colorHex, let v = Int(hex.trimmingCharacters(in: CharacterSet(charactersIn: "#")), radix: 16) {
            return Color(uiColor: UIColor(hex: v))
        }
        return color(id)
    }
}

/// H3: the agent chip's system menu, built from `agents.list` (AgentModePicker shows the agents
/// marked `uiSelectable`). Built-ins first, then custom agents tagged by where they live.
struct AgentMenu<Label: View>: View {
    @Binding var agent: String
    let agents: [AgentDescriptor]?
    @ViewBuilder var label: Label
    @Environment(\.colorScheme) private var colorScheme

    /// A system menu draws its icons as templates in the label color, dropping any
    /// `foregroundStyle`; a dot baked with its color and drawn as original keeps it.
    static func dot(_ color: Color, scheme: ColorScheme) -> UIImage {
        let traits = UITraitCollection(userInterfaceStyle: scheme == .dark ? .dark : .light)
        let tint = UIColor(color).resolvedColor(with: traits)
        let config = UIImage.SymbolConfiguration(pointSize: 10, weight: .regular)
        let image = UIImage(systemName: "circle.fill", withConfiguration: config) ?? UIImage()
        return image.withTintColor(tint, renderingMode: .alwaysOriginal)
    }

    var body: some View {
        let sections = AgentDescriptor.menuSections(agents)
        Menu {
            Picker("Agent", selection: $agent) {
                Section {
                    ForEach(sections.builtIn) { row($0) }
                }
                if !sections.custom.isEmpty {
                    Section {
                        ForEach(sections.custom) { row($0) }
                    }
                }
            }
            .pickerStyle(.inline)
        } label: {
            label
        }
    }

    private func row(_ a: AgentDescriptor) -> some View {
        let subtitle = [a.tag, a.description].compactMap { $0 }.joined(separator: " · ")
        return SwiftUI.Label {
            Text(a.name)
            if !subtitle.isEmpty { Text(subtitle) }
        } icon: {
            Image(uiImage: Self.dot(AgentOption.color(a.id, descriptor: a), scheme: colorScheme))
        }
        .tag(a.id)
    }
}
