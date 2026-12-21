import Foundation

/// Settings > Models (ModelsSection.tsx, ModelRow.tsx and their hooks) over one server's
/// `providers.getConfig` and `config.getConfig` snapshots.
enum ModelSettings {
    /// ui.ts CUSTOM_MODELS_PAGE_SIZE.
    static let customPageSize = 25
    /// ui.ts MAX_RENDERED_MODELS and MODEL_CATALOG_SUGGESTION_PAGE_SIZE.
    static let maxDiscoveredSuggestions = 200
    static let catalogPageSize = 20
    /// boundedPersistedValue.ts MODEL_KEY_MAX_CHARS: the JSON string of `provider:model`.
    static let modelKeyMaxChars = 128

    struct Row: Identifiable, Equatable {
        let provider: String
        let modelId: String
        let isCustom: Bool
        var contextWindowTokens: Int?
        var mappedToModel: String?
        var aliases: [String] = []
        var fullId: String { "\(provider):\(modelId)" }
        var id: String { fullId }
    }

    /// The custom rows, in each provider's list order (getCustomModels).
    static func customRows(_ providers: JSONValue?) -> [Row] {
        (providers?.object ?? [:]).sorted { $0.key < $1.key }.flatMap { provider, info in
            (info["models"]?.array ?? []).compactMap { entry -> Row? in
                guard let id = ModelIdentity.modelEntryId(entry) else { return nil }
                let ctx = entry["contextWindowTokens"]?.int.flatMap { $0 > 0 ? $0 : nil }
                return Row(provider: provider, modelId: id, isCustom: true, contextWindowTokens: ctx,
                           mappedToModel: entry["mappedToModel"]?.string)
            }
        }
    }

    /// KNOWN_MODELS in their declared order, with their slash-command aliases.
    static func builtInRows(_ builtIns: [String] = ModelName.builtIn) -> [Row] {
        builtIns.compactMap { id in
            guard let (provider, modelId) = ModelIdentity.splitColon(id) else { return nil }
            let aliases = ModelIdentity.aliases.filter { $0.value == id }.keys
                .sorted { ($0.count, $0) < ($1.count, $1) }
            return Row(provider: provider, modelId: modelId, isCustom: false, aliases: aliases)
        }
    }

    static func providerDisplayName(_ provider: String, _ providers: JSONValue?) -> String {
        if ModelIdentity.isCustomProvider(providers?[provider]) { return providers?[provider]?["displayName"]?.string ?? provider }
        return ProviderDefinitions.all[provider]?.displayName ?? provider
    }

    /// getProviderIdsForUi: the built-in providers, then the custom ones.
    static func addProviders(_ providers: JSONValue?) -> [String] {
        let custom = (providers?.object ?? [:]).filter { ModelIdentity.isCustomProvider($0.value) }.keys.sorted()
        return ProviderDefinitions.order + custom.filter { !ProviderDefinitions.order.contains($0) }
    }

    /// modelCatalogSearch.ts tokenizeModelQuery + matchesModelQueryTokens over a row's names.
    static func matches(_ filter: String, _ row: Row, _ providers: JSONValue?) -> Bool {
        let tokens = filter.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        let fields = ([row.fullId, row.provider, providerDisplayName(row.provider, providers), row.modelId] + row.aliases)
            .map { $0.lowercased() }
        return tokens.allSatisfy { t in fields.contains { $0.contains(t) } }
    }

    /// The page of `rows` at `index`, clamped to the last page.
    static func page(_ rows: [Row], _ index: Int) -> (rows: [Row], index: Int, count: Int) {
        let count = max(1, Int((Double(rows.count) / Double(customPageSize)).rounded(.up)))
        let i = min(max(index, 0), count - 1)
        let start = i * customPageSize
        return (Array(rows[min(start, rows.count)..<min(start + customPageSize, rows.count)]), i, count)
    }

    // MARK: Adding and editing custom models

    static func modelIds(_ providers: JSONValue?, _ provider: String) -> [String] {
        (providers?[provider]?["models"]?.array ?? []).compactMap(ModelIdentity.modelEntryId)
    }

    /// Length of `s` as `JSON.stringify` writes it, in UTF-16 units.
    static func jsonLength(_ s: String) -> Int {
        2 + s.utf16.reduce(0) { n, u in
            switch u {
            case 0x22, 0x5C, 0x08, 0x0C, 0x0A, 0x0D, 0x09: n + 2
            case 0..<0x20: n + 6
            default: n + 1
            }
        }
    }

    /// getModelIdLengthError.
    static func lengthError(_ provider: String, _ modelId: String) -> String? {
        guard jsonLength("\(provider):\(modelId)") > modelKeyMaxChars else { return nil }
        let maxId = modelKeyMaxChars - jsonLength("\(provider):")
        let escapes = jsonLength(modelId) - 2 > modelId.utf16.count
        return "Model IDs for \(provider) can be at most \(maxId) characters" + (escapes ? " (quotes and backslashes count twice)" : "")
    }

    /// addModel's checks: the duplicate and length checks the typed and suggested paths share.
    static func addError(_ providers: JSONValue?, _ provider: String, _ modelId: String) -> String? {
        if modelIds(providers, provider).contains(modelId) { return "Model \"\(modelId)\" already exists for this provider" }
        return lengthError(provider, modelId)
    }

    /// handleAddModel: the typed field doubles as a search box, so whitespace is refused.
    static func typedAddError(_ providers: JSONValue?, _ provider: String, _ typed: String) -> String? {
        let id = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        if id.rangeOfCharacter(from: .whitespacesAndNewlines) != nil { return "Model IDs can't contain spaces" }
        return addError(providers, provider, id)
    }

    /// The provider's list with `modelId` appended.
    static func adding(_ providers: JSONValue?, _ provider: String, _ modelId: String) -> [JSONValue] {
        (providers?[provider]?["models"]?.array ?? []) + [.string(modelId)]
    }

    static func removing(_ providers: JSONValue?, _ provider: String, _ modelId: String) -> [JSONValue] {
        (providers?[provider]?["models"]?.array ?? []).filter { ModelIdentity.modelEntryId($0) != modelId }
    }

    /// parseContextWindowTokensInput: nil for empty (inherit), .failure for a bad number.
    static func parseContextWindow(_ text: String) -> Result<Int?, EditError> {
        let t = text.trimmingCharacters(in: .whitespaces)
        if t.isEmpty { return .success(nil) }
        guard let d = Double(t), d.isFinite, d == d.rounded(), d > 0, d < Double(Int.max) else {
            return .failure(EditError("Context window must be a positive integer"))
        }
        return .success(Int(d))
    }

    struct EditError: Error, Equatable {
        let message: String
        init(_ message: String) { self.message = message }
    }

    /// buildProviderModelEntry.
    static func entry(_ modelId: String, contextWindowTokens: Int?, mappedToModel: String?) -> JSONValue {
        guard contextWindowTokens != nil || mappedToModel != nil else { return .string(modelId) }
        var o: [String: JSONValue] = ["id": .string(modelId)]
        if let c = contextWindowTokens { o["contextWindowTokens"] = .number(Double(c)) }
        if let m = mappedToModel { o["mappedToModel"] = .string(m) }
        return .object(o)
    }

    /// handleSaveEdit: validates the edit and returns the provider's replacement list, with the
    /// edited entry in the original's place (appended when the original is gone).
    static func savingEdit(_ providers: JSONValue?, provider: String, originalId: String, newId: String,
                           context: String, mappedTo: String) -> Result<[JSONValue], EditError> {
        let id = newId.trimmingCharacters(in: .whitespacesAndNewlines)
        if id.isEmpty { return .failure(EditError("Model ID cannot be empty")) }
        let ctx: Int?
        switch parseContextWindow(context) {
        case .success(let c): ctx = c
        case .failure(let e): return .failure(e)
        }
        if id != originalId, let e = addError(providers, provider, id) { return .failure(EditError(e)) }
        let mapped = mappedTo.trimmingCharacters(in: .whitespacesAndNewlines)
        let replacement = entry(id, contextWindowTokens: ctx, mappedToModel: mapped.isEmpty ? nil : mapped)
        var replaced = false
        var next: [JSONValue] = (providers?[provider]?["models"]?.array ?? []).map { e in
            if !replaced, ModelIdentity.modelEntryId(e) == originalId { replaced = true; return replacement }
            return e
        }
        if !replaced { next.append(replacement) }
        return .success(next)
    }

    // MARK: Default and hidden models

    static func defaultModel(_ config: JSONValue?) -> String? { config?["defaultModel"]?.string }

    static func hiddenModels(_ config: JSONValue?) -> [String] { config?["hiddenModels"]?.array?.compactMap(\.string) ?? [] }

    /// hideModel appends the id; unhideModel filters it out. Ids compare as exact strings.
    static func togglingHidden(_ hidden: [String], _ fullId: String) -> [String] {
        hidden.contains(fullId) ? hidden.filter { $0 != fullId } : hidden + [fullId]
    }

    // MARK: Routes (useRouting.ts)

    /// shouldAllowRouteOverrideInSettings: explicit gateway rows pin their route in the id.
    static func allowsRouteOverride(_ fullId: String) -> Bool { ModelIdentity.explicitGatewayPrefix(fullId) == nil }

    struct RouteChoice: Equatable {
        let route: String
        let isAuto: Bool
        let displayName: String
    }

    /// useRouting resolveRoute: the route in use and whether an override picked it.
    static func resolveRoute(_ fullId: String, _ routing: ProviderRouting) -> RouteChoice {
        let normalized = ModelIdentity.normalizeToCanonical(fullId)
        let r = routing.resolveRouteProvider(normalized)
        let route = r.provider == r.origin ? "direct" : r.provider
        let overrideUsed: Bool = {
            guard let o = routing.routeOverrides[normalized] else { return false }
            return o == "direct" || o == r.origin ? route == "direct" : route == o
        }()
        return RouteChoice(route: route, isAuto: !overrideUsed, displayName: ProviderSettings.routeDisplayName(route))
    }

    /// useRouting resolveAutoRoute: the priority walk alone.
    static func resolveAutoRoute(_ fullId: String, _ routing: ProviderRouting) -> RouteChoice {
        let r = routing.resolveRouteProvider(ModelIdentity.normalizeToCanonical(fullId), overrides: [:])
        let route = r.provider == r.origin ? "direct" : r.provider
        return RouteChoice(route: route, isAuto: true, displayName: ProviderSettings.routeDisplayName(route))
    }

    /// setRouteOverride: nil clears the canonical key.
    static func settingOverride(_ overrides: [String: String], _ fullId: String, _ route: String?) -> [String: String] {
        var next = overrides
        next[ModelIdentity.normalizeToCanonical(fullId)] = route
        return next
    }

    // MARK: Minimum thinking (useMinThinkingLevels.ts, policy.ts)

    /// models.ts normalizeSelectedModel.
    static func normalizeSelectedModel(_ model: String) -> String {
        let t = model.trimmingCharacters(in: .whitespacesAndNewlines)
        return ModelIdentity.explicitGatewayPrefix(t) != nil ? t : ModelIdentity.normalizeToCanonical(t)
    }

    static func minThinkingMap(_ config: JSONValue?) -> [String: String] {
        config?["minThinkingLevelByModel"]?.object?.compactMapValues(\.string) ?? [:]
    }

    /// lookupMinThinkingLevelOverride: the selected key, then the legacy canonical key.
    static func minOverride(_ map: [String: String], _ fullId: String) -> ThinkingLevel? {
        let selected = normalizeSelectedModel(fullId)
        if let v = map[selected] { return ThinkingLevel(rawValue: v) }
        let legacy = ModelIdentity.normalizeToCanonical(fullId)
        return legacy == selected ? nil : map[legacy].flatMap(ThinkingLevel.init(rawValue:))
    }

    /// The row's selector: shown only for an explicitly recognized model with more than one level.
    static func minThinkingLevels(_ fullId: String, _ providers: JSONValue?) -> [ThinkingLevel]? {
        let metadata = ModelIdentity.resolveModelForMetadata(fullId, providers: providers)
        let capability = ThinkingPolicy.allowedLevels(for: metadata)
        return ThinkingPolicy.hasExplicitPolicy(metadata) && capability.count > 1 ? capability : nil
    }

    /// The effective floor the selector shows.
    static func minFloor(_ fullId: String, _ map: [String: String], _ providers: JSONValue?) -> ThinkingLevel {
        let metadata = ModelIdentity.resolveModelForMetadata(fullId, providers: providers)
        let minimum = minOverride(map, fullId) ?? ThinkingPolicy.defaultMinimum(metadata)
        return ThinkingPolicy.available(metadata, minimum: minimum).first ?? .off
    }

    /// setMinThinkingLevel: an override equal in effect to the default floor is removed, so the
    /// map stays sparse.
    static func settingMinThinking(_ map: [String: String], _ fullId: String, _ level: ThinkingLevel?,
                                   _ providers: JSONValue?) -> [String: String] {
        let metadata = ModelIdentity.resolveModelForMetadata(fullId, providers: providers)
        let defaultFloor = ThinkingPolicy.available(metadata, minimum: ThinkingPolicy.defaultMinimum(metadata)).first
        var next = map
        let key = normalizeSelectedModel(fullId)
        if let level, ThinkingPolicy.available(metadata, minimum: level).first != defaultFloor {
            next[key] = level.rawValue
        } else {
            next[key] = nil
        }
        return next
    }

    // MARK: 1M context (models.ts, ProviderOptionsContext.tsx)

    private static let anthropicBeta1M = [
        "^claude-sonnet-4-5(?:-(?:\\d{8}|\\d{4}-\\d{2}-\\d{2}))?$",
        "^claude-sonnet-4-20250514(?:-(?:\\d{8}|\\d{4}-\\d{2}-\\d{2}))?$",
    ]

    /// supports1MContext: an Anthropic model behind the 1M beta header, on a wire that can carry it.
    /// "Treat as" mappings never confer it.
    static func supports1MContext(_ fullId: String, _ providers: JSONValue?) -> Bool {
        var model = fullId
        if providers != nil, fullId.hasPrefix("coder:") {
            guard let mapped = ModelIdentity.coderGatewayMetadataModel(fullId, providers: providers) else { return false }
            model = mapped
            let wire = ModelIdentity.coderWireCanonical(String(fullId.dropFirst("coder:".count)), coder: providers?["coder"])
            guard wire?.origin == "anthropic" else { return false }
        }
        guard let (provider, name) = ModelIdentity.splitColon(ModelIdentity.normalizeToCanonical(model)),
              provider == "anthropic" else { return false }
        return anthropicBeta1M.contains { name.range(of: $0, options: [.regularExpression, .caseInsensitive]) != nil }
    }

    /// The Anthropic options after migrateGlobalToPerModel: a legacy global switch becomes the
    /// built-ins that take the beta, when there are any.
    static func anthropicOptions(_ preferences: JSONValue) -> (global: Bool, models: [String]) {
        let o = preferences.at(["ai", "providerOptions", "anthropic"])
        let global = o?["use1MContext"]?.bool == true
        let models = o?["use1MContextModels"]?.array?.compactMap(\.string) ?? []
        if global, models.isEmpty {
            let supported = ModelName.builtIn.filter { supports1MContext($0, nil) }
            if !supported.isEmpty { return (false, supported) }
        }
        return (global, models)
    }

    static func has1MContext(_ preferences: JSONValue, _ fullId: String, _ providers: JSONValue?) -> Bool {
        let o = anthropicOptions(preferences)
        return o.models.contains(fullId) || (supports1MContext(fullId, providers) && o.global)
    }

    /// The `providerOptions` the web adds to every send and resume (sendOptions.ts
    /// getProviderOptions): the server reads the 1M switch from the request, not from preferences.
    static func sendProviderOptions(_ preferences: JSONValue) -> JSONValue? {
        let saved = preferences.at(["ai", "providerOptions"])
        var out: [String: JSONValue] = [:]
        if var anthropic = saved?["anthropic"]?.object {
            let o = anthropicOptions(preferences)
            if anthropic["use1MContext"]?.bool == true, !o.global {
                anthropic["use1MContext"] = false
                anthropic["use1MContextModels"] = .array(o.models.map { .string($0) })
            }
            out["anthropic"] = .object(anthropic)
        }
        if let google = saved?["google"], !google.isNull { out["google"] = google }
        return out.isEmpty ? nil : .object(out)
    }

    /// toggle1MContext's preference patch: the explicit list replaces the legacy global switch.
    static func toggling1MContext(_ preferences: JSONValue, _ fullId: String, _ providers: JSONValue?) -> JSONValue {
        let models = anthropicOptions(preferences).models
        let next = has1MContext(preferences, fullId, providers) ? models.filter { $0 != fullId } : models + [fullId]
        return ["use1MContext": false, "use1MContextModels": .array(next.map { .string($0) })]
    }

    // MARK: Model catalogue and discovery

    struct CatalogEntry: Identifiable, Equatable {
        let id: String
        let provider: String
        let providerModelId: String
        let contextWindowTokens: Int?
        let builtIn: Bool
        var aliases: [String] = []
        var thinkingLevels: [String] = []
    }

    struct CatalogPage: Equatable {
        var models: [CatalogEntry]
        var total: Int
        var nextOffset: Int?
        var defaultModel: String?
    }

    static func catalogPage(_ v: JSONValue) -> CatalogPage {
        let models = (v["models"]?.array ?? []).compactMap { m -> CatalogEntry? in
            guard let id = m["id"]?.string, let p = m["provider"]?.string, let pm = m["providerModelId"]?.string else { return nil }
            return CatalogEntry(id: id, provider: p, providerModelId: pm, contextWindowTokens: m["contextWindowTokens"]?.int,
                                builtIn: m["builtIn"]?.bool == true,
                                aliases: m["aliases"]?.array?.compactMap(\.string) ?? [],
                                thinkingLevels: m["thinkingLevels"]?.array?.compactMap(\.string) ?? [])
        }
        return CatalogPage(models: models, total: v["total"]?.int ?? models.count, nextOffset: v["nextOffset"]?.int,
                           defaultModel: v["defaultModel"]?.string)
    }

    enum Discovery: Equatable {
        case ok([String]), unsupported, notConfigured, error(String)
    }

    static func discovery(_ v: JSONValue) -> Discovery {
        switch v["status"]?.string {
        case "ok": .ok(v["modelIds"]?.array?.compactMap(\.string) ?? [])
        case "unsupported": .unsupported
        case "not-configured": .notConfigured
        default: .error(v["reason"]?.string ?? "request-failed")
        }
    }

    /// The add row's suggestions: discovered ids not yet added that match the typed text, then
    /// catalogue rows that are neither built-in, added nor already listed as discovered.
    static func suggestions(providers: JSONValue?, provider: String, typed: String, discovered: [String],
                            catalog: [CatalogEntry]) -> (discovered: [String], more: Bool, catalog: [CatalogEntry]) {
        let q = typed.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let added = Set(modelIds(providers, provider))
        let matching = discovered.filter { !added.contains($0) && (q.isEmpty || $0.lowercased().contains(q)) }
        let shown = Array(matching.prefix(maxDiscoveredSuggestions))
        let offered = catalog.filter { m in
            !m.builtIn && !modelIds(providers, m.provider).contains(m.providerModelId)
                && !(m.provider == provider && shown.contains(m.providerModelId))
        }
        return (shown, matching.count > shown.count, offered)
    }

    /// The add row's one status line (ModelsSection statusMessage).
    static func statusMessage(provider: String, providers: JSONValue?, discovery: Discovery?, hasOptions: Bool,
                              catalogSettled: Bool, queryActive: Bool) -> String? {
        let noMatches = provider.isEmpty
            ? "No matching catalogue models. Choose a provider to add this ID manually."
            : "No matching catalogue models to add."
        let catalogueEmpty = queryActive && catalogSettled && !hasOptions
        if !provider.isEmpty, provider != "coder", providers != nil {
            guard let discovery else { return "Loading models... You can still enter a model ID." }
            if hasOptions { return nil }
            guard case .ok(let ids) = discovery else { return "Suggestions unavailable. Enter a model ID manually." }
            if ids.isEmpty { return "No models found. Enter a model ID manually." }
            return catalogueEmpty ? noMatches : nil
        }
        if provider == "coder", providers != nil, providers?["coder"]?["discoveredModels"] == nil, !hasOptions {
            return "Coder model catalog not loaded. Load it from Settings > Providers > Coder, or enter a model ID."
        }
        return catalogueEmpty ? noMatches : nil
    }
}

/// modelFallbacks.ts and useModelFallbacks.ts: refusal-only fallback chains.
enum ModelFallbackSettings {
    /// MODEL_FALLBACK_CHAIN_LIMIT.
    static let chainLimit = 3

    /// sanitizeFallbackModelString: Coder gateway keys stay gateway-scoped.
    static func sanitize(_ model: String) -> String {
        let t = model.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.hasPrefix("coder:") ? t : ModelIdentity.normalizeToCanonical(t)
    }

    /// normalizeFallbackModelKey: a Coder row keeps its scoped key unless its wire type is the
    /// canonical origin.
    static func key(_ model: String, _ providers: JSONValue?) -> String {
        let t = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard t.hasPrefix("coder:") else { return ModelIdentity.normalizeToCanonical(t) }
        let canonical = ModelIdentity.normalizeToCanonical(t)
        if canonical == t || ModelIdentity.isCustomProvider(providers?["coder"]) { return t }
        let wire = ModelIdentity.coderWireCanonical(String(t.dropFirst("coder:".count)), coder: providers?["coder"])
        let origin = canonical.split(separator: ":", maxSplits: 1).first.map(String.init)
        return wire?.providerType == origin ? canonical : t
    }

    /// sanitizeModelFallbackChain: no self, no duplicates, at most `chainLimit`.
    static func chain(_ source: String, _ models: [String]) -> [String] {
        let s = sanitize(source)
        var out: [String] = []
        for m in models {
            let c = sanitize(m)
            guard !c.isEmpty, c != s, !out.contains(c) else { continue }
            out.append(c)
            if out.count >= chainLimit { break }
        }
        return out
    }

    /// sanitizeModelFallbacks: hand-edited `enabled` and `triggers` survive; empty chains go.
    static func sanitized(_ map: [String: JSONValue]) -> [String: JSONValue] {
        var next: [String: JSONValue] = [:]
        for (source, entry) in map {
            let s = sanitize(source)
            guard !s.isEmpty, let models = entry["models"]?.array else { continue }
            let c = chain(s, models.compactMap(\.string))
            guard !c.isEmpty else { continue }
            var o: [String: JSONValue] = ["models": .array(c.map { .string($0) })]
            if let e = entry["enabled"] { o["enabled"] = e }
            if let t = entry["triggers"] { o["triggers"] = t }
            next[s] = .object(o)
        }
        return next
    }

    static func map(_ config: JSONValue?) -> [String: JSONValue] { config?["modelFallbacks"]?.object ?? [:] }

    static func models(_ map: [String: JSONValue], _ source: String) -> [String] {
        map[source]?["models"]?.array?.compactMap(\.string) ?? []
    }

    /// setFallbackChain: an empty chain removes the entry.
    static func settingChain(_ map: [String: JSONValue], _ source: String, _ models: [String]) -> [String: JSONValue]? {
        let key = sanitize(source)
        guard !key.isEmpty else { return nil }
        var next = map
        if models.isEmpty {
            next[key] = nil
        } else {
            var o = next[key]?.object ?? [:]
            o["models"] = .array(models.map { .string($0) })
            next[key] = .object(o)
        }
        return sanitized(next)
    }

    /// The editor's model candidates: one per fallback key.
    static func candidates(_ models: [String], _ providers: JSONValue?) -> [String] {
        var out: [String] = []
        for m in models {
            let k = key(m, providers)
            if !out.contains(k) { out.append(k) }
        }
        return out
    }
}

/// Auto model routing (types/autoModelRouting.ts, constants/autoModelRouting.ts).
enum AutoRouting {
    static let evaluationProviders = ["typesafe", "openai", "anthropic", "google"]
    static let defaultEvaluationModel = "typesafe:jev-latest"
    static let minTiers = 2
    static let maxTiers = 8
    static let maxLabelChars = 32
    static let maxDescriptionChars = 400
    static let recentMessageLimit = 3

    struct Tier: Equatable, Identifiable {
        var id: String
        var label: String
        var description: String
        var model: String?
        var thinkingLevel: String?

        var json: JSONValue {
            var o: [String: JSONValue] = ["id": .string(id), "label": .string(label), "description": .string(description)]
            if let model { o["model"] = .string(model) }
            if let thinkingLevel { o["thinkingLevel"] = .string(thinkingLevel) }
            return .object(o)
        }
    }

    struct Config: Equatable {
        var tiers: [Tier]
        var evaluationModel: String

        var json: JSONValue { ["tiers": .array(tiers.map(\.json)), "evaluationModel": .string(evaluationModel)] }
    }

    static let defaultTiers = [
        Tier(id: "easy", label: "Easy", description: "Trivial edits, renames, one-line fixes, lookups, or questions answerable from context"),
        Tier(id: "medium", label: "Medium", description: "Small features or bug fixes touching a few files with a clear approach"),
        Tier(id: "hard", label: "Hard", description: "Multi-file features, refactors, or debugging where the cause is unclear"),
        Tier(id: "extreme", label: "Extreme", description: "Architecture or design work, ambiguous requirements, or large cross-cutting changes"),
    ]

    /// models.ts isValidModelFormat: `provider:model` with both parts non-empty.
    static func isValidModel(_ s: String) -> Bool {
        guard let i = s.firstIndex(of: ":") else { return false }
        return i != s.startIndex && s.index(after: i) != s.endIndex
    }

    static func isEvaluationModel(_ s: String) -> Bool {
        isValidModel(s) && evaluationProviders.contains(String(s[..<s.firstIndex(of: ":")!]))
    }

    /// The config the server returns is already normalized; this only reads it, falling back to
    /// the defaults where the snapshot predates the setting.
    static func config(_ app: JSONValue?) -> Config {
        let v = app?["autoModelRouting"]
        let tiers = (v?["tiers"]?.array ?? []).compactMap { t -> Tier? in
            guard let id = t["id"]?.string, let label = t["label"]?.string, let d = t["description"]?.string else { return nil }
            return Tier(id: id, label: label, description: d, model: t["model"]?.string, thinkingLevel: t["thinkingLevel"]?.string)
        }
        return Config(tiers: tiers.count >= minTiers ? tiers : defaultTiers,
                      evaluationModel: v?["evaluationModel"]?.string ?? defaultEvaluationModel)
    }

    /// The editor's text check: required, and labels unique ignoring case.
    static func textError(_ tiers: [Tier], id: String, field: TextField, _ value: String) -> String? {
        let t = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return field == .label ? "Label is required" : "Description is required" }
        if field == .label, tiers.contains(where: { $0.id != id && $0.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == t.lowercased() }) {
            return "Another tier already uses this label"
        }
        return nil
    }

    enum TextField { case label, description }

    static func nextTierId(_ tiers: [Tier]) -> String {
        let taken = Set(tiers.map(\.id))
        var i = tiers.count + 1
        while taken.contains("tier-\(i)") { i += 1 }
        return "tier-\(i)"
    }

    static func addingTier(_ tiers: [Tier]) -> [Tier] {
        guard tiers.count < maxTiers else { return tiers }
        return tiers + [Tier(id: nextTierId(tiers), label: "Tier \(tiers.count + 1)", description: "Describe the work this tier covers")]
    }

    static var evaluationModelError: String { "Enter provider:model using one of \(evaluationProviders.joined(separator: ", "))" }

    /// The status line under the evaluation model, for the typed value.
    static func statusText(typed: String, status: JSONValue?) -> String {
        let v = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isEvaluationModel(v) else { return evaluationModelError }
        guard status?["evaluationModel"]?.string == v else { return "Checking evaluation model..." }
        if status?["available"]?.bool == true { return "Ready to classify prompts" }
        return status?["reason"]?.string ?? "Evaluation model unavailable"
    }

    /// AutoModelRoutingBadge formatPercent.
    static func percent(_ v: Double) -> String { "\(Int((v * 100).rounded()))%" }

    /// The preview's summary line.
    static func previewSummary(_ p: JSONValue) -> String {
        var s = p["tierLabel"]?.string ?? p["tierId"]?.string ?? ""
        if let c = p["confidence"]?.double { s += " (\(percent(c)) confidence)" }
        if let m = p["model"]?.string { s += " on \(ModelName.display(m))" } else { s += " (no model mapped; the composer model would be used)" }
        if let t = p["thinkingLevel"]?.string { s += ", thinking \(t)" }
        return s
    }

    static func previewProbabilities(_ p: JSONValue) -> String? {
        guard let probs = p["probabilities"]?.object else { return nil }
        return probs.compactMap { k, v in v.double.map { (k, $0) } }
            .sorted { $0.1 > $1.1 }
            .map { "\($0.0): \(percent($0.1))" }
            .joined(separator: ", ")
    }
}

/// The Models page's routes.
enum ModelCalls {
    static func setModels(_ provider: String, _ models: [JSONValue]) -> SettingsCall {
        SettingsCall("providers/setModels", ["provider": .string(provider), "models": .array(models)])
    }

    static func discover(_ provider: String) -> SettingsCall {
        SettingsCall("providers/discoverModels", ["provider": .string(provider)])
    }

    /// Servers without the `builtIn` filter list the built-ins first, so one page holds them all.
    static let builtIns = SettingsCall("providers/searchModelCatalog", ["builtIn": true, "limit": 100])

    static func searchCatalog(_ query: String, offset: Int? = nil) -> SettingsCall {
        var body: [String: JSONValue] = ["query": .string(query), "limit": .number(Double(ModelSettings.catalogPageSize))]
        if let offset { body["offset"] = .number(Double(offset)) }
        return SettingsCall("providers/searchModelCatalog", .object(body))
    }

    static func setDefault(_ model: String) -> SettingsCall {
        SettingsCall("config/updateModelPreferences", ["defaultModel": .string(model)])
    }

    static func setHidden(_ hidden: [String]) -> SettingsCall {
        SettingsCall("config/updateModelPreferences", ["hiddenModels": .array(hidden.map { .string($0) })])
    }

    static func minThinking(_ map: [String: String]) -> SettingsCall {
        SettingsCall("config/updateMinThinkingLevels", ["minThinkingLevelByModel": .object(map.mapValues { .string($0) })])
    }

    static func fallbacks(_ map: [String: JSONValue]) -> SettingsCall {
        SettingsCall("config/updateModelFallbacks", ["modelFallbacks": .object(map)])
    }

    static func autoRouting(_ config: AutoRouting.Config) -> SettingsCall {
        SettingsCall("config/updateAutoModelRouting", ["autoModelRouting": config.json])
    }

    static func previewAutoRouting(prompt: String, workspaceId: String, config: AutoRouting.Config) -> SettingsCall {
        SettingsCall("config/previewAutoModelRouting", ["prompt": .string(prompt), "workspaceId": .string(workspaceId), "config": config.json])
    }
}
