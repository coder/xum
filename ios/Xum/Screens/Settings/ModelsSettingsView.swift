import SwiftUI

extension View {
    /// The list chrome of a page pushed from a server settings page.
    func settingsSubpage(_ title: String) -> some View {
        listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(XumColor.surfacePrimary.ignoresSafeArea())
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
    }
}

/// Server > Models (ModelsSection.tsx).
struct ModelsSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var providers = ProvidersModel()
    @State private var filter = ""
    @State private var customPage = 0

    var body: some View {
        ServerSettingsPage(title: "Models", load: { await providers.load(model.serverSettings) }) { s in
            let config = providers.providers
            let custom = ModelSettings.customRows(config).filter { ModelSettings.matches(filter, $0, config) }
            let builtIn = ModelSettings.builtInRows(model.builtInModels).filter { ModelSettings.matches(filter, $0, config) }
            let page = ModelSettings.page(custom, customPage)
            Section {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(XumColor.contentSecondary)
                    TextField("Filter models", text: $filter)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onChange(of: filter) { customPage = 0 }
                }
                .surfaceListRow()
                .settingsAnchor(.modelsFilter)
            }
            if let error = providers.actionError {
                Section { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
            }
            Section {
                NavigationLink { AddModelView(providers: providers) } label: { Label("Add a model", systemImage: "plus") }
                    .surfaceListRow()
                    .settingsAnchor(.addCustomModel)
                if !ModelSettings.customRows(config).isEmpty, custom.isEmpty {
                    SettingsFooter("No custom models match the filter.")
                }
                ForEach(page.rows) { row in modelLink(row, s) }
                if custom.count > ModelSettings.customPageSize {
                    HStack {
                        let start = page.index * ModelSettings.customPageSize
                        Text("\(start + 1)-\(start + page.rows.count) of \(custom.count)")
                            .textStyle(.caption).foregroundStyle(XumColor.contentSecondary).monospacedDigit()
                        Spacer()
                        Button("Previous") { customPage = page.index - 1 }.disabled(page.index == 0)
                        Button("Next") { customPage = page.index + 1 }.disabled(page.index >= page.count - 1)
                    }
                    .buttonStyle(.borderless)
                    .surfaceListRow()
                }
            } header: { SettingsHeader("Custom Models") }
            Section {
                if builtIn.isEmpty {
                    SettingsFooter("No built-in models match the filter.")
                }
                ForEach(builtIn) { row in modelLink(row, s) }
            } header: { SettingsHeader("Built-in Models").settingsAnchor(.builtInModels) }
            Section {
                NavigationLink { ModelFallbacksView(providers: providers) } label: {
                    let count = ModelFallbackSettings.map(s.config).count
                    SettingTitle(title: "Model Fallbacks", detail: count == 0 ? "None" : "\(count) \(count == 1 ? "chain" : "chains")")
                }
                .surfaceListRow(minHeight: 60)
                .settingsAnchor(.modelFallbacks)
                NavigationLink { ModelClassesView(providers: providers) } label: {
                    let set = ModelClassSettings.canonical.filter { ModelClassSettings.map(s.config)[$0] != nil }
                    SettingTitle(title: "Model Classes", detail: set.isEmpty ? "None" : set.joined(separator: ", "))
                }
                .surfaceListRow(minHeight: 60)
                .settingsAnchor(.modelClasses)
            }
            Section {
                SettingsFooter("Agent-specific model defaults and thinking levels (Compact and others) are configured in Settings > Agents.")
                NavigationLink { AgentsSettingsView() } label: { Text("Open Agents settings").foregroundStyle(XumColor.contentLink) }
                    .surfaceListRow()
            }
            Section {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Use model aliases as slash commands for one-shot overrides:").textStyle(.callout)
                    ForEach(Self.shortcuts, id: \.0) { command, note in
                        Text("\(Text(command).foregroundStyle(XumColor.contentLink)) \(note)")
                            .textStyle(.code, size: 13)
                            .foregroundStyle(XumColor.contentSecondary)
                    }
                    Text("Numeric levels are relative to each model (0=lowest allowed, 1=next, etc.). Named levels: off, low, med, high, max.")
                        .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                .padding(.vertical, 6)
                .surfaceListRow()
            } header: { SettingsHeader("Quick Shortcuts") }
            if s.experiment(Experiment.autoModelRouting) {
                Section {
                    NavigationLink { AutoRoutingView(providers: providers) } label: {
                        SettingTitle(title: "Auto routing", detail: "Evaluation model and difficulty tiers")
                    }
                    .surfaceListRow(minHeight: 60)
                    .settingsAnchor(.autoRoutingTiers)
                } header: { SettingsHeader("Auto routing") }
            }
        }
    }

    private static let shortcuts = [
        ("/sonnet", "explain this code: send one message with Sonnet"),
        ("/opus+high", "deep review: Opus with high thinking"),
        ("/haiku+0", "quick answer: Haiku with thinking off"),
        ("/+2", "analyze this: current model, thinking level 2"),
    ]

    private func modelLink(_ row: ModelSettings.Row, _ s: ServerSettingsStore) -> some View {
        NavigationLink { ModelDetailView(fullId: row.fullId, isCustom: row.isCustom, providers: providers) } label: {
            ModelRowLabel(row: row, providers: providers.providers, config: s.config)
        }
        .surfaceListRow(minHeight: 60)
    }
}

/// One model in the list: its id, provider, aliases or mapping, and default and hidden marks.
struct ModelRowLabel: View {
    let row: ModelSettings.Row
    let providers: JSONValue?
    let config: JSONValue?

    var body: some View {
        let hidden = ModelSettings.hiddenModels(config).contains(row.fullId)
        let isDefault = ModelSettings.defaultModel(config) == row.fullId
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(row.modelId).textStyle(.code, size: 14).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                Text(detail(hidden: hidden)).textStyle(.caption).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            if isDefault {
                Image(systemName: "star.fill").foregroundStyle(XumColor.warning).accessibilityLabel("Current default model")
            }
        }
        .opacity(hidden ? 0.5 : 1)
    }

    private func detail(hidden: Bool) -> String {
        var parts = [ModelSettings.providerDisplayName(row.provider, providers)]
        if let mapped = row.mappedToModel { parts.append("Treat as \(ModelName.display(mapped))") }
        if let alias = row.aliases.first { parts.append(alias) }
        if hidden { parts.append("Hidden") }
        return parts.joined(separator: " · ")
    }
}

/// A model's controls (ModelRow.tsx): default, visibility, route, minimum thinking, 1M context,
/// and for a custom model its id, context window, "Treat as" mapping and removal.
struct ModelDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let fullId: String
    let isCustom: Bool
    let providers: ProvidersModel
    @State private var draftId: String?
    @State private var draftContext: String?
    @State private var draftMapped: String?
    @State private var editError: String?

    private var s: ServerSettingsStore { model.serverSettings }

    private var row: ModelSettings.Row? {
        let rows = isCustom ? ModelSettings.customRows(providers.providers) : ModelSettings.builtInRows(model.builtInModels)
        return rows.first { $0.fullId == fullId }
    }

    var body: some View {
        List {
            // Custom-model editor writes report through providers.actionError, not saveError.
            if let error = providers.actionError {
                Section { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
            }
            if let row {
                Section { general(row) } header: { SettingsHeader(ModelSettings.providerDisplayName(row.provider, providers.providers)) }
                if isCustom { Section { editor(row) } header: { SettingsHeader("Edit") } }
            } else {
                SettingsFooter("This model is no longer listed.")
            }
        }
        .settingsSubpage(row?.modelId ?? "Model")
        .saveErrorAlert(s)
    }

    @ViewBuilder private func general(_ row: ModelSettings.Row) -> some View {
        let config = s.config
        let p = providers.providers
        let isDefault = ModelSettings.defaultModel(config) == fullId
        let hidden = ModelSettings.hiddenModels(config)
        Button {
            Task {
                let saved = await s.send(ModelCalls.setDefault(fullId)) { c in c = c.mergePatched(with: ["defaultModel": .string(fullId)]) }
                if saved { model.defaultModel = fullId }
            }
        } label: {
            Label(isDefault ? "Current default model" : "Set as default model", systemImage: isDefault ? "star.fill" : "star")
        }
        .disabled(isDefault)
        .surfaceListRow()
        SettingSwitch(title: "Show in model selector", isOn: !hidden.contains(fullId)) { _ in
            let next = ModelSettings.togglingHidden(hidden, fullId)
            await s.send(ModelCalls.setHidden(next)) { c in c = c.mergePatched(with: ["hiddenModels": .array(next.map { .string($0) })]) }
        }
        contextRow(row)
        routeRow()
        if let levels = ModelSettings.minThinkingLevels(fullId, p) {
            let map = ModelSettings.minThinkingMap(config)
            let label = ModelIdentity.resolveModelForMetadata(fullId, providers: p)
            SettingPicker(title: "Min thinking",
                          options: levels.map { SettingOption(value: $0.rawValue, label: ThinkingPolicy.optionLabel($0, model: label)) },
                          selection: ModelSettings.minFloor(fullId, map, p).rawValue) { v in
                let next = ModelSettings.settingMinThinking(map, fullId, ThinkingLevel(rawValue: v), p)
                await s.send(ModelCalls.minThinking(next)) { c in
                    c = c.mergePatched(with: ["minThinkingLevelByModel": .null]).mergePatched(with: ["minThinkingLevelByModel": .object(next.mapValues { .string($0) })])
                }
            }
        }
    }

    @ViewBuilder private func contextRow(_ row: ModelSettings.Row) -> some View {
        let p = providers.providers
        let base = row.contextWindowTokens ?? ModelName.knownContextWindow(row.mappedToModel ?? fullId)
        if ModelSettings.supports1MContext(fullId, p), base != nil {
            SettingSwitch(title: "1M context (beta)", detail: base.map { "Base window \(Self.tokens($0))" },
                          isOn: ModelSettings.has1MContext(s.preferences, fullId, p)) { _ in
                await s.setPreference(["ai", "providerOptions", "anthropic"], ModelSettings.toggling1MContext(s.preferences, fullId, p))
            }
        } else {
            LabeledContent("Context window", value: base.map(Self.tokens) ?? "Unknown").surfaceListRow()
        }
    }

    @ViewBuilder private func routeRow() -> some View {
        let routing = ProviderRouting(providers: providers.providers, config: s.config)
        let configured = routing.availableRoutes(fullId).filter(\.isConfigured)
        let resolved = ModelSettings.resolveRoute(fullId, routing)
        if configured.count > 1, ModelSettings.allowsRouteOverride(fullId) {
            let auto = ModelSettings.resolveAutoRoute(fullId, routing).displayName
            SettingPicker(title: "Route",
                          options: [SettingOption(value: "auto", label: "Auto (\(auto))")] + configured.map { SettingOption(value: $0.route, label: $0.displayName) },
                          selection: resolved.isAuto ? "auto" : resolved.route) { v in
                let priority = routing.routePriority
                let overrides = ModelSettings.settingOverride(routing.routeOverrides, fullId, v == "auto" ? nil : v)
                await s.send(ProviderCalls.routePreferences(priority: priority, overrides: overrides)) { c in
                    c = c.mergePatched(with: ["routeOverrides": .null]).mergePatched(with: ["routeOverrides": .object(overrides.mapValues { .string($0) })])
                }
            }
        } else {
            LabeledContent("Route", value: resolved.displayName).surfaceListRow()
        }
    }

    @ViewBuilder private func editor(_ row: ModelSettings.Row) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            SettingTitle(title: "Model ID")
            TextField(row.modelId, text: Binding(get: { draftId ?? row.modelId }, set: { draftId = $0 }))
                .textStyle(.code, size: 14).textInputAutocapitalization(.never).autocorrectionDisabled()
        }
        .padding(.vertical, 6).surfaceListRow(minHeight: 64)
        VStack(alignment: .leading, spacing: 6) {
            SettingTitle(title: "Context window", detail: "Tokens; empty uses the model's own metadata")
            TextField("context", text: Binding(get: { draftContext ?? row.contextWindowTokens.map(String.init) ?? "" }, set: { draftContext = $0 }))
                .textStyle(.code, size: 14).keyboardType(.numberPad)
        }
        .padding(.vertical, 6).surfaceListRow(minHeight: 64)
        NavigationLink {
            TreatAsPicker(selection: Binding(get: { draftMapped ?? row.mappedToModel ?? "" }, set: { draftMapped = $0 }))
        } label: {
            SettingTitle(title: "Treat as", detail: (draftMapped ?? row.mappedToModel ?? "").isEmpty ? "None (use own metadata)" : draftMapped ?? row.mappedToModel)
        }
        .surfaceListRow(minHeight: 60)
        if let editError { SettingsFooter(editError).foregroundStyle(XumColor.destructive) }
        HStack {
            Button("Save") { save(row) }.disabled(draftId == nil && draftContext == nil && draftMapped == nil)
            Spacer()
            Button("Remove model", role: .destructive) {
                let next = ModelSettings.removing(providers.providers, row.provider, row.modelId)
                Task { await providers.write(ModelCalls.setModels(row.provider, next), provider: row.provider, patch: ["models": .array(next)], s) }
                dismiss()
            }
        }
        .buttonStyle(.borderless)
        .surfaceListRow()
    }

    private func save(_ row: ModelSettings.Row) {
        let result = ModelSettings.savingEdit(providers.providers, provider: row.provider, originalId: row.modelId,
                                              newId: draftId ?? row.modelId,
                                              context: draftContext ?? row.contextWindowTokens.map(String.init) ?? "",
                                              mappedTo: draftMapped ?? row.mappedToModel ?? "")
        switch result {
        case .failure(let e): editError = e.message
        case .success(let next):
            editError = nil
            let renamed = (draftId ?? row.modelId).trimmed != row.modelId
            draftId = nil; draftContext = nil; draftMapped = nil
            Task { await providers.write(ModelCalls.setModels(row.provider, next), provider: row.provider, patch: ["models": .array(next)], s) }
            if renamed { dismiss() }
        }
    }

    /// formatTokenCount.
    static func tokens(_ n: Int) -> String {
        if n >= 1_000_000 { return n % 1_000_000 == 0 ? "\(n / 1_000_000)M" : String(format: "%.1fM", Double(n) / 1_000_000) }
        if n >= 1_000 { return "\(Int((Double(n) / 1_000).rounded()))K" }
        return "\(n)"
    }
}

/// "Treat as": any model in the server's catalogue, found through `providers.searchModelCatalog`.
struct TreatAsPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Binding var selection: String
    @State private var query = ""
    @State private var results: [ModelSettings.CatalogEntry] = []

    var body: some View {
        List {
            Section {
                TextField("Search the catalogue", text: $query)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().surfaceListRow()
            }
            Section {
                pick("", label: "None (use own metadata)")
                if !selection.isEmpty, !results.contains(where: { $0.id == selection }) { pick(selection, label: selection) }
                ForEach(results) { pick($0.id, label: $0.id) }
            }
        }
        .settingsSubpage("Treat as")
        .task(id: query) {
            let q = query.trimmed
            guard !q.isEmpty, let v = try? await model.serverSettings.perform(ModelCalls.searchCatalog(q)) else {
                if query.trimmed.isEmpty { results = [] }
                return
            }
            results = ModelSettings.catalogPage(v).models
        }
    }

    private func pick(_ value: String, label: String) -> some View {
        Button {
            selection = value
            dismiss()
        } label: {
            HStack {
                Text(label).textStyle(.code, size: 14).foregroundStyle(XumColor.contentPrimary)
                Spacer()
                if selection == value { Image(systemName: "checkmark").foregroundStyle(XumColor.contentLink) }
            }
        }
        .surfaceListRow()
    }
}

/// The add row: a provider, a typed id, and suggestions from the provider's discovery and the
/// catalogue.
struct AddModelView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let providers: ProvidersModel
    /// The web keeps the last provider in browser storage (`lastCustomModelProvider`).
    @AppStorage("xum.lastCustomModelProvider") private var provider = ""
    @State private var typed = ""
    @State private var discovery: ModelSettings.Discovery?
    @State private var catalog: (query: String, page: ModelSettings.CatalogPage)?
    @State private var error: String?

    private var s: ServerSettingsStore { model.serverSettings }

    var body: some View {
        let config = providers.providers
        let ids = ModelSettings.addProviders(config)
        let discovered: [String] = provider == "coder"
            ? config?["coder"]?["discoveredModels"]?.array?.compactMap(\.string) ?? []
            : { if case .ok(let ids) = discovery { return ids }; return [] }()
        let q = typed.trimmed
        let active = q.isEmpty ? nil : catalog
        let sug = ModelSettings.suggestions(providers: config, provider: provider, typed: typed, discovered: discovered,
                                            catalog: active?.page.models ?? [])
        let remaining = active.map { $0.page.nextOffset != nil ? $0.page.total - $0.page.models.count : 0 } ?? 0
        let hasOptions = !sug.discovered.isEmpty || !sug.catalog.isEmpty || remaining > 0
        List {
            Section {
                Picker(selection: $provider) {
                    if provider.isEmpty { Text("Provider").tag("") }
                    ForEach(ids, id: \.self) { Text(ModelSettings.providerDisplayName($0, config)).tag($0) }
                } label: { SettingTitle(title: "Provider") }
                    .pickerStyle(.menu).tint(XumColor.contentSecondary).surfaceListRow()
                HStack {
                    TextField("Model ID", text: $typed)
                        .textStyle(.code, size: 14).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .submitLabel(.done).onSubmit(addTyped)
                    Button("Add", action: addTyped).buttonStyle(.borderless).disabled(provider.isEmpty || q.isEmpty)
                }
                .surfaceListRow()
                if let msg = ModelSettings.statusMessage(provider: provider, providers: config, discovery: discovery, hasOptions: hasOptions,
                                                         catalogSettled: active?.query == q, queryActive: !q.isEmpty) {
                    SettingsFooter(msg)
                }
                if let error { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
            }
            if !sug.discovered.isEmpty {
                Section {
                    ForEach(sug.discovered, id: \.self) { id in
                        Button { add(provider, id) } label: { Text(id).textStyle(.code, size: 14).foregroundStyle(XumColor.contentPrimary) }
                            .surfaceListRow()
                    }
                    if sug.more { SettingsFooter("Keep typing to narrow the list") }
                } header: { SettingsHeader("Discovered models") }
            }
            if !sug.catalog.isEmpty || remaining > 0 {
                Section {
                    ForEach(sug.catalog) { m in
                        Button {
                            if add(m.provider, m.providerModelId) { provider = m.provider }
                        } label: {
                            SettingTitle(title: m.providerModelId, detail: ModelSettings.providerDisplayName(m.provider, config))
                        }
                        .surfaceListRow(minHeight: 60)
                    }
                    if remaining > 0 {
                        Button("Show more (\(remaining))") { Task { await loadMore() } }.surfaceListRow()
                    }
                } header: { SettingsHeader("From catalogue") }
            }
        }
        .settingsSubpage("Add a model")
        .onAppear { if !provider.isEmpty, !ids.contains(provider) { provider = ids.first ?? "" } }
        // Coder already publishes its catalog; discovery must not invoke its writers.
        .task(id: "\(provider)|\(model.servers.currentID ?? "")") {
            discovery = nil
            guard !provider.isEmpty, provider != "coder" else { return }
            let result: ModelSettings.Discovery
            do { result = ModelSettings.discovery(try await s.perform(ModelCalls.discover(provider))) } catch {
                if APIClient.isCancellation(error) { return }
                result = .error("request-failed")
            }
            discovery = result
        }
        .task(id: q) {
            guard !q.isEmpty else { return }
            do { catalog = (q, ModelSettings.catalogPage(try await s.perform(ModelCalls.searchCatalog(q)))) } catch {
                // Suggestions are optional: a failed search retires the previous query's matches.
                if !APIClient.isCancellation(error) { catalog = nil }
            }
        }
    }

    private func addTyped() {
        guard !provider.isEmpty, !typed.trimmed.isEmpty else { return }
        if let e = ModelSettings.typedAddError(providers.providers, provider, typed) { error = e; return }
        add(provider, typed.trimmed)
    }

    @discardableResult
    private func add(_ provider: String, _ id: String) -> Bool {
        if let e = ModelSettings.addError(providers.providers, provider, id) { error = e; return false }
        error = nil
        let next = ModelSettings.adding(providers.providers, provider, id)
        Task { await providers.write(ModelCalls.setModels(provider, next), provider: provider, patch: ["models": .array(next)], s) }
        typed = ""
        catalog = nil
        return true
    }

    private func loadMore() async {
        guard let current = catalog, let offset = current.page.nextOffset,
              let v = try? await s.perform(ModelCalls.searchCatalog(current.query, offset: offset)) else { return }
        // Append only onto the exact result this page continues.
        guard catalog?.query == current.query, catalog?.page == current.page else { return }
        let page = ModelSettings.catalogPage(v)
        catalog = (current.query, ModelSettings.CatalogPage(models: current.page.models + page.models, total: page.total, nextOffset: page.nextOffset))
    }
}

/// Model Fallbacks (ModelFallbacksEditor.tsx).
struct ModelFallbacksView: View {
    @Environment(AppModel.self) private var model
    let providers: ProvidersModel
    @State private var draftSource: String?

    private var s: ServerSettingsStore { model.serverSettings }

    var body: some View {
        let map = ModelFallbackSettings.map(s.config)
        let sources = map.keys.sorted()
        let candidates = ModelFallbackSettings.candidates(model.modelChoices, providers.providers)
        let draftKey = draftSource.map { ModelFallbackSettings.key($0, providers.providers) }
        List {
            Section {
                SettingsFooter("When a model refuses to respond, retry the turn, or continue from partial output, on the next model in its fallback chain. Applies only to refusals, never to quota, auth, or network errors. Up to \(ModelFallbackSettings.chainLimit) fallback models per chain.")
            }
            ForEach(sources, id: \.self) { chainSection($0, map, candidates) }
            if let draftKey, map[draftKey] == nil {
                chainSection(draftKey, map, candidates)
            } else {
                Section {
                    Menu {
                        ForEach(candidates.filter { map[$0] == nil }, id: \.self) { m in Button(m) { draftSource = m } }
                    } label: { Label("Add fallback chain for model...", systemImage: "plus") }
                        .surfaceListRow()
                }
            }
        }
        .settingsSubpage("Model Fallbacks")
        .saveErrorAlert(s)
    }

    private func chainSection(_ source: String, _ map: [String: JSONValue], _ candidates: [String]) -> some View {
        let chain = ModelFallbackSettings.models(map, source)
        let addable = candidates.filter { $0 != source && !chain.contains($0) }
        return Section {
            ForEach(Array(chain.enumerated()), id: \.element) { i, m in
                HStack {
                    Text("\(i + 1). \(m)").textStyle(.code, size: 14).lineLimit(1)
                    Spacer()
                    Menu {
                        Button("Move earlier") { set(source, Self.swapped(chain, i, i - 1)) }.disabled(i == 0)
                        Button("Move later") { set(source, Self.swapped(chain, i, i + 1)) }.disabled(i == chain.count - 1)
                        Button("Remove", role: .destructive) { set(source, chain.enumerated().filter { $0.offset != i }.map(\.element)) }
                    } label: { Image(systemName: "ellipsis.circle").accessibilityLabel("Actions for \(m)") }
                }
                .surfaceListRow()
            }
            if chain.count < ModelFallbackSettings.chainLimit, !addable.isEmpty {
                Menu {
                    ForEach(addable, id: \.self) { m in
                        Button(m) {
                            set(source, chain + [m])
                            draftSource = nil
                        }
                    }
                } label: { Label("Add fallback model...", systemImage: "plus") }
                    .surfaceListRow()
            }
            Button("Remove chain", role: .destructive) {
                set(source, [])
                draftSource = nil
            }
            .surfaceListRow()
        } header: {
            Text("If \(Text(source).font(.system(.caption, design: .monospaced))) refuses, try in order:").textCase(nil)
        }
    }

    static func swapped(_ chain: [String], _ i: Int, _ j: Int) -> [String] {
        guard chain.indices.contains(i), chain.indices.contains(j) else { return chain }
        var c = chain
        c.swapAt(i, j)
        return c
    }

    private func set(_ source: String, _ models: [String]) {
        guard let next = ModelFallbackSettings.settingChain(ModelFallbackSettings.map(s.config), source, models) else { return }
        Task {
            await s.send(ModelCalls.fallbacks(next)) { c in
                c = c.mergePatched(with: ["modelFallbacks": .null]).mergePatched(with: ["modelFallbacks": .object(next)])
            }
        }
    }
}

/// Models > Model Classes (ModelClassesEditor.tsx): the model each size class runs on.
struct ModelClassesView: View {
    @Environment(AppModel.self) private var model
    let providers: ProvidersModel

    private var s: ServerSettingsStore { model.serverSettings }

    var body: some View {
        let map = ModelClassSettings.map(s.config)
        let custom = ModelClassSettings.custom(map)
        List {
            Section {
                SettingsFooter("Size classes for per-skill model routing. A skill bound to a class (frontmatter metadata: model-class, or the skillModelClasses table in config.json) runs on the class's model for that invocation only. When models change, update the class here and every bound skill follows.")
            }
            ForEach(ModelClassSettings.canonical, id: \.self) { classSection($0, map[$0]) }
            if !custom.isEmpty {
                Section {
                    ForEach(custom, id: \.name) { c in
                        LabeledContent(c.name, value: c.value).textStyle(.code, size: 14).surfaceListRow()
                    }
                } header: { SettingsHeader("Custom classes") } footer: { SettingsFooter("Edit these in config.json.") }
            }
        }
        .settingsSubpage("Model Classes")
        .saveErrorAlert(s)
    }

    @ViewBuilder private func classSection(_ name: String, _ raw: String?) -> some View {
        let p = providers.providers
        let target = raw.flatMap(ModelClassSettings.parse)
        Section {
            // Full ids: a model and its gateway form share a display name but are sent differently.
            SettingPicker(title: "Model",
                          options: (target == nil ? [SettingOption(value: "", label: "Not set")] : [])
                            + AutoRoutingView.modelOptions(model.modelChoices, current: target?.model).map { SettingOption(value: $0.value, label: $0.value) },
                          selection: target?.model ?? "") { v in
                if !v.isEmpty { await save(name, ModelClassSettings.pickingModel(raw, v, p)) }
            }
            if let raw, let target {
                let level = ModelClassSettings.level(target, p)
                let levels = ModelClassSettings.levels(target.model, p)
                SettingPicker(title: "Thinking",
                              options: [SettingOption(value: "default", label: "Default")]
                                + (levels + [level].compactMap { $0 }.filter { !levels.contains($0) }).map {
                                    SettingOption(value: $0.rawValue, label: ThinkingPolicy.optionLabel($0, model: target.model))
                                },
                              selection: level?.rawValue ?? "default") { v in
                    await save(name, ModelClassSettings.pickingLevel(raw, ThinkingLevel(rawValue: v)))
                }
                if p != nil, !ProviderRouting(providers: p, config: s.config).canServe(target.model) {
                    SettingsFooter("No configured route can serve this model. Update this class.").foregroundStyle(XumColor.warning)
                }
            } else if let raw {
                SettingsFooter("Invalid value: \(raw)").foregroundStyle(XumColor.destructive)
            }
            if raw != nil {
                Button("Clear", role: .destructive) { Task { await save(name, nil) } }.surfaceListRow()
            }
        } header: { SettingsHeader(name) }
    }

    private func save(_ name: String, _ value: String?) async {
        await s.send(ModelClassSettings.call(name, value)) { c in
            c = c.mergePatched(with: ["modelClasses": .object([name: value.map { .string($0) } ?? .null])])
        }
    }
}

/// Models > Auto routing (AutoModelRoutingExperimentConfig.tsx), shown while the experiment is on.
struct AutoRoutingView: View {
    @Environment(AppModel.self) private var model
    let providers: ProvidersModel
    @State private var evaluationDraft: String?
    @State private var evaluationStatus: JSONValue?
    @State private var samplePrompt = ""
    @State private var preview: JSONValue?
    @State private var previewError: String?
    @State private var classifying = false
    @FocusState private var evaluationFocused: Bool

    private var s: ServerSettingsStore { model.serverSettings }
    private var config: AutoRouting.Config { AutoRouting.config(s.config) }

    /// The preview is a paid evaluator request billed to a workspace: the one last opened here.
    private var billedWorkspace: Workspace? {
        (model.selectedWorkspaceId ?? model.path.last).flatMap { model.list?.workspace($0) }
    }

    var body: some View {
        let cfg = config
        let typed = (evaluationDraft ?? cfg.evaluationModel).trimmed
        List {
            Section {
                SettingsFooter("Choose Auto for the model, the thinking level, or both in the composer. Each prompt (with up to \(AutoRouting.recentMessageLimit) of your previous prompts in the workspace) is sent to the evaluation model, which picks a difficulty tier. The turn then runs on that tier's model and/or thinking level, whichever you set to Auto.")
            }
            Section {
                TextField(AutoRouting.defaultEvaluationModel, text: Binding(get: { evaluationDraft ?? cfg.evaluationModel }, set: { evaluationDraft = $0 }))
                    .textStyle(.code, size: 14).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .focused($evaluationFocused).submitLabel(.done).onSubmit(commitEvaluation)
                    .onChange(of: evaluationFocused) { _, f in if !f { commitEvaluation() } }
                    .surfaceListRow()
                let ok = AutoRouting.isEvaluationModel(typed) && evaluationStatus?["available"]?.bool != false
                SettingsFooter(AutoRouting.statusText(typed: typed, status: evaluationStatus))
                    .foregroundStyle(ok ? XumColor.contentSecondary : XumColor.destructive)
            } header: { SettingsHeader("Evaluation model") } footer: {
                SettingsFooter("provider:model with one of \(AutoRouting.evaluationProviders.joined(separator: ", ")). Credentials come from Providers settings.")
            }
            .task(id: [JSONValue.string(typed), providers.providers ?? .null]) {
                guard AutoRouting.isEvaluationModel(typed) else { return }
                if let v = try? await s.perform(ProviderCalls.evaluationStatus(typed)) { evaluationStatus = v }
            }
            Section {
                SettingsFooter("Ordered easiest to hardest. The evaluation model picks one tier per prompt from these descriptions; each tier maps to a model, a thinking level, or both.")
                Button { replace(AutoRouting.defaultTiers) } label: { Label("Reset to defaults", systemImage: "arrow.counterclockwise") }
                    .surfaceListRow()
            } header: { SettingsHeader("Difficulty tiers") }
            ForEach(Array(cfg.tiers.enumerated()), id: \.element.id) { index, tier in
                tierSection(index, tier, cfg.tiers)
            }
            Section {
                Button { replace(AutoRouting.addingTier(cfg.tiers)) } label: { Label("Add tier", systemImage: "plus") }
                    .disabled(cfg.tiers.count >= AutoRouting.maxTiers)
                    .surfaceListRow()
            }
            testSection(cfg)
        }
        .settingsSubpage("Auto routing")
        .saveErrorAlert(s)
    }

    @ViewBuilder private func tierSection(_ index: Int, _ tier: AutoRouting.Tier, _ tiers: [AutoRouting.Tier]) -> some View {
        Section {
            TierTextField(placeholder: "Label", value: tier.label, maxChars: AutoRouting.maxLabelChars,
                          validate: { AutoRouting.textError(tiers, id: tier.id, field: .label, $0) }) { v in
                update(tier.id) { $0.label = v }
            }
            TierTextField(placeholder: "Description", value: tier.description, maxChars: AutoRouting.maxDescriptionChars, axis: .vertical,
                          validate: { AutoRouting.textError(tiers, id: tier.id, field: .description, $0) }) { v in
                update(tier.id) { $0.description = v }
            }
            SettingPicker(title: "Model",
                          options: [SettingOption(value: "", label: "Use selected composer model")]
                            + Self.modelOptions(model.modelChoices, current: tier.model),
                          selection: tier.model ?? "") { v in update(tier.id) { $0.model = v.isEmpty ? nil : v } }
            SettingPicker(title: "Thinking",
                          options: [SettingOption(value: "inherit", label: "Inherit thinking")]
                            + ThinkingPolicy.allLevels.map { SettingOption(value: $0.rawValue, label: $0.rawValue) },
                          selection: tier.thinkingLevel ?? "inherit") { v in
                update(tier.id) { $0.thinkingLevel = ThinkingLevel(rawValue: v)?.rawValue }
            }
            HStack {
                Button("Move up") { move(index, -1, tiers) }.disabled(index == 0)
                Button("Move down") { move(index, 1, tiers) }.disabled(index == tiers.count - 1)
                Spacer()
                Button("Remove", role: .destructive) { replace(tiers.filter { $0.id != tier.id }) }
                    .disabled(tiers.count <= AutoRouting.minTiers)
            }
            .buttonStyle(.borderless)
            .surfaceListRow()
        } header: { SettingsHeader("Tier \(index + 1)") }
    }

    @ViewBuilder private func testSection(_ cfg: AutoRouting.Config) -> some View {
        Section {
            TextField("Paste a prompt to see which tier the evaluation model would choose", text: $samplePrompt, axis: .vertical)
                .lineLimit(3...10).surfaceListRow()
            Button(classifying ? "Classifying..." : "Classify") { Task { await classify(cfg) } }
                .disabled(classifying || samplePrompt.trimmed.isEmpty || billedWorkspace == nil)
                .surfaceListRow()
            if let previewError { SettingsFooter(previewError).foregroundStyle(XumColor.destructive) }
            if let preview {
                VStack(alignment: .leading, spacing: 4) {
                    Text(AutoRouting.previewSummary(preview)).textStyle(.callout)
                    if let probs = AutoRouting.previewProbabilities(preview) {
                        Text(probs).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                    if let e = preview["evaluationModel"]?.string {
                        Text("Evaluated by \(ModelName.display(e))").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                }
                .padding(.vertical, 6)
                .surfaceListRow()
            }
        } header: { SettingsHeader("Test routing") } footer: {
            SettingsFooter(billedWorkspace.map { "Usage is recorded under \($0.projectName)/\($0.name)." }
                ?? "Open a workspace first: usage is recorded under the last selected workspace.")
        }
    }

    static func modelOptions(_ choices: [String], current: String?) -> [SettingOption] {
        var ids = choices
        if let current, !current.isEmpty, !ids.contains(current) { ids.insert(current, at: 0) }
        return ids.map { SettingOption(value: $0, label: ModelName.display($0)) }
    }

    private func commitEvaluation() {
        guard let draft = evaluationDraft else { return }
        evaluationDraft = nil
        let v = draft.trimmed
        // An invalid draft never reaches the server; the field shows the saved value again.
        guard AutoRouting.isEvaluationModel(v), v != config.evaluationModel else { return }
        var next = config
        next.evaluationModel = v
        save(next)
    }

    private func update(_ id: String, _ edit: (inout AutoRouting.Tier) -> Void) {
        replace(config.tiers.map { t in
            var t = t
            if t.id == id { edit(&t) }
            return t
        })
    }

    private func move(_ index: Int, _ delta: Int, _ tiers: [AutoRouting.Tier]) {
        let target = index + delta
        guard tiers.indices.contains(target) else { return }
        var next = tiers
        next.swapAt(index, target)
        replace(next)
    }

    private func replace(_ tiers: [AutoRouting.Tier]) {
        var next = config
        next.tiers = tiers
        save(next)
    }

    private func save(_ next: AutoRouting.Config) {
        Task { await s.send(ModelCalls.autoRouting(next)) { c in c = c.mergePatched(with: ["autoModelRouting": next.json]) } }
    }

    private func classify(_ cfg: AutoRouting.Config) async {
        guard let ws = billedWorkspace, !samplePrompt.trimmed.isEmpty else { return }
        classifying = true
        preview = nil
        previewError = nil
        defer { classifying = false }
        do {
            // Classify against the tiers on screen: the last write may still be in flight.
            let r = try await s.performResult(ModelCalls.previewAutoRouting(prompt: samplePrompt, workspaceId: ws.id, config: cfg))
            if r["success"]?.bool == false { previewError = r["error"]?.string ?? "Classification failed" } else { preview = r["data"] ?? r }
        } catch {
            if !APIClient.isCancellation(error) { previewError = error.localizedDescription }
        }
    }
}

/// A tier text field: shows its problem while typing and saves on Return or leaving the field;
/// an invalid draft reverts to the saved value.
struct TierTextField: View {
    let placeholder: String
    let value: String
    let maxChars: Int
    var axis: Axis = .horizontal
    let validate: (String) -> String?
    let commit: (String) -> Void
    @State private var draft: String?
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            TextField(placeholder, text: Binding(get: { draft ?? value }, set: { draft = String($0.prefix(maxChars)) }), axis: axis)
                .focused($focused)
                .submitLabel(.done)
                .onSubmit(save)
                .lineLimit(axis == .vertical ? 2...6 : 1...1)
            if let draft, let e = validate(draft) { Text(e).textStyle(.caption).foregroundStyle(XumColor.destructive) }
        }
        .surfaceListRow()
        .onChange(of: focused) { _, f in if !f { save() } }
    }

    private func save() {
        guard let d = draft else { return }
        draft = nil
        guard validate(d) == nil, d.trimmed != value else { return }
        commit(d.trimmed)
    }
}
