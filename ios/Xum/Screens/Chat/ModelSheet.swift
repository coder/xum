import SwiftUI

/// H4: the searchable model list grouped by provider, with Thinking pinned under it. Picking a
/// model keeps the sheet open so Thinking can follow it (docs/02 §5.2).
struct ModelSheet: View {
    @Binding var modelId: String
    @Binding var thinking: ThinkingLevel
    let catalog: [String]
    /// Models hidden in Settings > Models: listed only after "Show all models", as on the web.
    var hidden: [String] = []
    let defaultModel: String

    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var recent = RecentModels.list
    @State private var windowHeight: CGFloat = 800
    @State private var showAll = false

    private var shownCatalog: [String] { showAll ? catalog + hidden : catalog }

    private var sections: [ModelCatalog.Section] {
        ModelCatalog.sections(shownCatalog, query: query, display: { ModelName.display($0) })
    }

    var body: some View {
        NavigationStack {
            List {
                if query.isEmpty {
                    let shown = ModelCatalog.recent(recent, catalog: shownCatalog, limit: windowHeight < 700 ? 2 : 3)
                    if !shown.isEmpty {
                        Section("Recent") {
                            ForEach(shown, id: \.self) { row($0, subtitle: ModelCatalog.providerName(ModelName.provider($0))) }
                        }
                    }
                }
                ForEach(sections) { section in
                    Section {
                        ForEach(section.models, id: \.self) { row($0) }
                    } header: {
                        HStack {
                            Text(section.title)
                            Spacer()
                            Text("\(section.models.count)").monospacedDigit()
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel(section.title)
                    }
                }
                if !hidden.isEmpty {
                    Section {
                        Button(showAll ? "Show fewer models" : "Show all models…") {
                            showAll.toggle()
                            query = ""
                        }
                        .foregroundStyle(XumColor.contentSecondary)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .overlay {
                if sections.isEmpty { ContentUnavailableView("No models found.", systemImage: "magnifyingglass") }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search \(shownCatalog.count) models")
            .navigationTitle("Model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                ThinkingControl(modelId: modelId, thinking: $thinking)
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { windowHeight = $0 }
    }

    private func row(_ id: String, subtitle: String? = nil) -> some View {
        let selected = id == modelId
        return Button {
            modelId = id
            RecentModels.record(id)
            recent = RecentModels.list
            thinking = ThinkingPolicy.clamp(thinking, for: id)
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(ModelName.display(id)).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                    if let subtitle { Text(subtitle).textStyle(.caption).foregroundStyle(XumColor.contentSecondary) }
                }
                Spacer(minLength: 8)
                if id == defaultModel {
                    Text("Default")
                        .textStyle(.meta)
                        .foregroundStyle(XumColor.contentPrimary)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(XumColor.surfaceQuaternary, in: Capsule())
                }
                Image(systemName: "checkmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(XumColor.contentPrimary)
                    .opacity(selected ? 1 : 0)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// The Thinking block under the model list: only the levels the model allows.
struct ThinkingControl: View {
    let modelId: String
    @Binding var thinking: ThinkingLevel

    private var allowed: [ThinkingLevel] { ThinkingPolicy.allowedLevels(for: modelId) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Thinking").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Spacer()
                Text("For \(ModelName.display(modelId))").textStyle(.label).foregroundStyle(XumColor.contentSecondary)
            }
            if allowed.count > 1 {
                Picker("Thinking", selection: Binding(get: { ThinkingPolicy.clamp(thinking, for: modelId) }, set: { thinking = $0 })) {
                    ForEach(allowed, id: \.self) { Text($0.shortLabel).tag($0) }
                }
                .pickerStyle(.segmented)
                if !allowed.contains(.off) {
                    Text("\(ModelName.display(modelId)) cannot turn thinking off. Each model shows only the levels it supports.")
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                }
            } else if let only = allowed.first {
                Text("\(ModelName.display(modelId)) always thinks at \(only.shortLabel).")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.bar)
    }
}
