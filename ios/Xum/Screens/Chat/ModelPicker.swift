import SwiftUI

struct ModelPicker: View {
    @Binding var modelId: String
    @Binding var thinking: ThinkingLevel
    let catalog: [String]
    /// Models hidden in Settings > Models: listed only after "Show all models", as on the web.
    var hidden: [String] = []
    let defaultModel: String
    /// The auto model routing experiment is on: the picker pins an Auto row above the models.
    var autoRouting: Bool = false
    /// Auto routing is active for the model dimension: the Auto row is marked selected.
    var autoActive: Bool = false
    var onPickAuto: (() -> Void)? = nil
    var isSheet = false
    var dismissPicker: () -> Void = {}

    /// Nil hides the speed rows: this model's route cannot send a premium tier.
    var onPickSpeed: ((String) -> Void)? = nil
    /// Whether this route sends Ultrafast as well as Fast.
    var ultrafast = false
    /// The tier the chat shows: its own pick, else the provider's preference.
    var shownTier: String? = nil

    /// Nil hides the Pro row: this model's route cannot send Pro (Responses-only).
    var onPickPro: (() -> Void)? = nil
    /// Whether the chat's reasoning mode is Pro: the row marks it.
    var proActive = false
    /// A deliberate thinking tap marks the chat's thinking pick (issue #8502 item 4).
    var onPickThinking: ((ThinkingLevel) -> Void)? = nil

    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @FocusState private var searchFocused: Bool
    @State private var query = ""
    @State private var showAll = false
    // The popover hugs its content up to the 480 pt cap: a fixed 480 pt once pushed the pinned
    // speed rows' lower halves past the popover's bottom edge, where taps missed.
    @State private var searchHeight: CGFloat = 0
    @State private var listHeight: CGFloat = 0
    @State private var controlsHeight: CGFloat = 0

    private var shownCatalog: [String] { showAll ? catalog + hidden : catalog }

    /// Content height once measured; 0 before the first layout keeps today's 480 pt first frame.
    private var fittedHeight: CGFloat {
        let content = searchHeight + listHeight + controlsHeight
        return content > 0 ? min(480, content) : 480
    }

    /// One row of the picker's list in display order: the Auto entry pinned above the models while
    /// the routing experiment is on, then the models. `selected` is the checkmark the user sees.
    enum Row: Equatable, Identifiable {
        case auto(active: Bool)
        case model(id: String, selected: Bool)

        var id: String? {
            if case .model(let id, _) = self { return id }
            return nil
        }
    }

    var rows: [Row] {
        var result: [Row] = []
        if autoRouting { result.append(.auto(active: autoActive)) }
        for id in ModelCatalog.filtered(shownCatalog, query: query) {
            result.append(.model(id: id, selected: id == modelId && !autoActive))
        }
        return result
    }

    /// A model row tap: the model pick rides the send (the chat's setter marks model intent), but
    /// the clamp is not a deliberate thinking pick (web's setWorkspaceModelWithOrigin,
    /// modelChange.ts:86-101, marks only model intent).
    func pickModel(_ id: String) {
        modelId = id
        let clamped = ThinkingPolicy.clamp(thinking, for: id)
        if clamped != thinking { thinking = clamped }
        finishPick()
    }

    private func finishPick() {
        if isSheet { searchFocused = false } else { dismissPicker() }
    }

    var body: some View {
        let short = isSheet && verticalSizeClass == .compact
        let controlLimit: DynamicTypeSize = isSheet ? .xxxLarge : .accessibility5
        let layout = short ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
        layout {
            VStack(spacing: 0) {
                searchField
                    .dynamicTypeSize(...controlLimit)
                    .padding(.horizontal, isSheet ? XumMetrics.space16 : XumMetrics.space12)
                    .padding(.top, isSheet && !short ? XumMetrics.space24 : XumMetrics.space12)
                    .padding(.bottom, XumMetrics.space8)
                    .onHeightChange { searchHeight = $0 }
                ScrollViewReader { proxy in
                    ScrollView {
                        list.onHeightChange { height in
                            if query.isEmpty { listHeight = height }
                        }
                    }
                    .scrollDismissesKeyboard(.immediately)
                    .onAppear {
                        if query.isEmpty { proxy.scrollTo(Optional(modelId), anchor: .center) }
                    }
                }
                .id(query)
            }
            VStack(spacing: 0) {
                ThinkingControl(modelId: modelId, thinking: $thinking, onPick: onPickThinking, compact: short)
                if !isSheet || !searchFocused {
                    if let onPickPro {
                        ProControl(active: proActive, onPick: onPickPro)
                    }
                    if let onPickSpeed {
                        SpeedControl(ultrafast: ultrafast, shownTier: shownTier, onPick: onPickSpeed)
                    }
                }
                if isSheet {
                    Button(action: dismissPicker) { ActionLabel(title: "OK") }
                        .buttonStyle(PrimaryActionButtonStyle())
                        .controlSize(.large)
                        .padding(.horizontal, XumMetrics.space16)
                        .padding(.vertical, short ? XumMetrics.space4 : XumMetrics.space8)
                }
            }
            .dynamicTypeSize(...controlLimit)
            .frame(maxHeight: short ? .infinity : nil, alignment: .bottom)
            .onHeightChange { controlsHeight = $0 }
        }
        .frame(width: isSheet ? nil : 340)
        .frame(idealHeight: isSheet ? nil : fittedHeight, maxHeight: isSheet ? nil : fittedHeight)
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(XumColor.contentSecondary)
            TextField("Search \(shownCatalog.count) models", text: $query)
                .textStyle(.body)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .focused($searchFocused)
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(XumColor.contentSecondary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 12)
        .frame(height: 40)
        .background(XumColor.overlay(0.08), in: Capsule())
    }

    private var list: some View {
        let results = rows
        let models = results.compactMap(\.id)
        let shared = ModelCatalog.sharedNames(models)
        let hasHiddenMatch = !showAll && !query.isEmpty && !ModelCatalog.filtered(hidden, query: query).isEmpty
        return LazyVStack(spacing: 0) {
            ForEach(results) { result in
                Group {
                    switch result {
                    case .auto(let active):
                        autoRow(active: active)
                    case .model(let id, let selected):
                        row(id, selected: selected, showProvider: shared.contains(ModelName.modelPart(id)))
                    }
                }
                .overlay(alignment: .bottom) { Divider().padding(.leading, 16) }
            }
            if models.isEmpty && !hasHiddenMatch {
                Text("No matching models")
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentSecondary)
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
            if !hidden.isEmpty && (query.isEmpty || showAll || hasHiddenMatch) {
                Button {
                    showAll.toggle()
                } label: {
                    Text(hasHiddenMatch ? "Show hidden matches" : showAll ? "Show fewer models" : "Show all models…")
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentSecondary)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .padding(.horizontal, 16)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    /// The web pins an Auto row above the models (ModelSelector): routes each prompt by difficulty,
    /// with the picker's model as its fallback. A concrete pick below ends Auto (the owner clears it).
    private func autoRow(active: Bool) -> some View {
        Button {
            onPickAuto?()
            finishPick()
        } label: {
            HStack(spacing: 10) {
                Text("Auto").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                Text("Route by difficulty").textStyle(.caption).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
                Spacer(minLength: 8)
                Image(systemName: "checkmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(XumColor.contentPrimary)
                    .opacity(active ? 1 : 0)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("model-picker-auto")
        .accessibilityLabel("Auto, route by difficulty")
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func row(_ id: String, selected: Bool, showProvider: Bool) -> some View {
        Button {
            pickModel(id)
        } label: {
            HStack(spacing: 10) {
                Text(ModelName.display(id)).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary).lineLimit(isSheet ? 2 : 1)
                if showProvider {
                    Text(ProviderDefinitions.displayName(ModelName.provider(id)))
                        .textStyle(.caption).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
                }
                Spacer(minLength: 8)
                if id == defaultModel {
                    Text("Default")
                        .textStyle(.meta)
                        .dynamicTypeSize(...(isSheet ? DynamicTypeSize.xxxLarge : .accessibility5))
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
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // The web dims a hidden model shown through "Show all models".
        .opacity(hidden.contains(id) ? 0.5 : 1)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// Thinking pinned under the model list: only the levels the model allows, a segmented control
/// for up to four and a stepped slider past that, and one line on what the level does.
struct ThinkingControl: View {
    let modelId: String
    @Binding var thinking: ThinkingLevel
    /// A deliberate tap (slider or segmented picker) marks the thinking pick even when the level
    /// did not change, as the web's setThinkingLevel does (ThinkingContext.tsx:86-96); the
    /// automatic clamp a model row applies must not reach this. The callback carries the picked
    /// (already allowed) level, so observers see the new value even though the binding write and
    /// the callback happen in one call.
    var onPick: ((ThinkingLevel) -> Void)? = nil
    var compact = false

    private var allowed: [ThinkingLevel] { ThinkingPolicy.allowedLevels(for: modelId) }
    private var level: ThinkingLevel { ThinkingPolicy.clamp(thinking, for: modelId) }

    func pick(_ next: ThinkingLevel) {
        if next != level { thinking = next }
        onPick?(next)
    }

    /// The slider's touch ended. SwiftUI's Slider calls its setter only when the value changes,
    /// so a tap on the thumb that leaves it in place reaches only this.
    func sliderEditingChanged(_ editing: Bool) {
        if !editing { onPick?(level) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Thinking").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Spacer()
                Text("For \(ModelName.display(modelId))").textStyle(.label).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
            }
            if allowed.count > 4 {
                HStack(spacing: 14) {
                    Slider(value: Binding(
                        get: { Double(allowed.firstIndex(of: level) ?? 0) },
                        set: { value in
                            pick(allowed[min(max(Int(value.rounded()), 0), allowed.count - 1)])
                        }
                    ), in: 0...Double(allowed.count - 1), step: 1, onEditingChanged: sliderEditingChanged)
                    .tint(XumColor.contentPrimary)
                    .accessibilityLabel("Thinking")
                    .accessibilityValue(level.label)
                    Text(level.label).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                        .frame(minWidth: 64, alignment: .trailing)
                }
            } else if allowed.count > 1 {
                Picker("Thinking", selection: Binding(get: { level }, set: { pick($0) })) {
                    ForEach(allowed, id: \.self) { Text($0.shortLabel).tag($0) }
                }
                .pickerStyle(.segmented)
            }
            if !compact || allowed.count == 1 {
                Text(allowed.count > 1 ? level.explanation : "\(ModelName.display(modelId)) always thinks at \(level.shortLabel).")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
        }
        .padding(.horizontal, XumMetrics.space16)
        .padding(.vertical, compact ? XumMetrics.space4 : XumMetrics.space16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .top) { Divider() }
    }
}

/// The composer's speed rows (ThinkingSelector.tsx's Fast and Ultrafast): the chat's own pick
/// with the provider's preference filled in, and tapping the shown tier again turns speed off.
struct SpeedControl: View {
    let ultrafast: Bool
    let shownTier: String?
    let onPick: (String) -> Void

    private func row(_ title: String, detail: String, tier: String) -> some View {
        let selected = shownTier == tier
        return Button {
            onPick(tier)
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                    Text(detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
                }
                Spacer(minLength: 8)
                Image(systemName: "checkmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(XumColor.contentPrimary)
                    .opacity(selected ? 1 : 0)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    var body: some View {
        VStack(spacing: 0) {
            row("Fast mode", detail: "Faster responses at higher cost", tier: "priority")
            if ultrafast {
                Divider().padding(.leading, 16)
                row("Ultrafast mode", detail: "Fastest responses, highest cost", tier: "ultrafast")
            }
        }
        .overlay(alignment: .top) { Divider() }
    }
}

/// The composer's Pro row (ThinkingSelector.tsx's ProModeToggle): the chat's own reasoning mode is
/// what it marks, and tapping the shown mode again saves standard. A pick keeps the popover open,
/// like a speed pick does.
struct ProControl: View {
    let active: Bool
    let onPick: () -> Void

    var body: some View {
        Button {
            onPick()
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Pro mode").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                    Text("More reliable on difficult tasks").textStyle(.caption).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
                }
                Spacer(minLength: 8)
                Image(systemName: "checkmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(XumColor.contentPrimary)
                    .opacity(active ? 1 : 0)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityLabel("Pro mode, more reliable on difficult tasks")
    }
}

private extension View {
    /// Reports the view's laid-out height to the popover's fit-to-content height.
    func onHeightChange(_ action: @escaping (CGFloat) -> Void) -> some View {
        onGeometryChange(for: CGFloat.self, of: { $0.size.height }, action: action)
    }
}
