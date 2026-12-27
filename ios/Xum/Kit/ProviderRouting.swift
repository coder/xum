import Foundation

/// Ports of the web's model identity and route resolution, over `providers.getConfig` and the
/// `routePriority`/`routeOverrides` of `config.getConfig`. Each function names the TypeScript one
/// it mirrors; where the two disagree, the web is the reference.
nonisolated enum ProviderKind: Sendable { case direct, gateway, local, custom }

nonisolated struct ProviderDefinition: Sendable {
    let displayName: String
    let kind: ProviderKind
    var routes: [String] = []
    var toGateway: (@Sendable (String, String) -> String)?
    var fromGateway: (@Sendable (String) -> (origin: String, modelId: String)?)?
}

/// src/common/constants/providers.ts PROVIDER_DEFINITIONS (order is the display order).
nonisolated enum ProviderDefinitions {
    static let order = [
        "anthropic", "openai", "google", "google-vertex", "xai", "meta", "deepseek", "moonshotai", "zai",
        "openrouter", "trustedrouter", "github-copilot", "coder", "bedrock", "ollama",
    ]

    static let all: [String: ProviderDefinition] = {
        func direct(_ name: String) -> ProviderDefinition { ProviderDefinition(displayName: name, kind: .direct) }
        let slash: @Sendable (String, String) -> String = { "\($0)/\($1)" }
        return [
            "anthropic": direct("Anthropic"), "openai": direct("OpenAI"), "google": direct("Google"),
            "google-vertex": direct("Google Vertex AI"), "xai": direct("xAI"), "meta": direct("Meta"),
            "deepseek": direct("DeepSeek"), "moonshotai": direct("Moonshot AI"), "zai": direct("Z.ai"),
            "openrouter": ProviderDefinition(displayName: "OpenRouter", kind: .gateway,
                                             routes: ["anthropic", "openai", "google", "xai", "deepseek", "moonshotai"],
                                             toGateway: slash, fromGateway: { split($0, "/") }),
            "trustedrouter": ProviderDefinition(displayName: "TrustedRouter", kind: .gateway,
                                                routes: ["anthropic", "openai", "google", "xai", "meta", "deepseek", "moonshotai", "zai"],
                                                toGateway: toTrustedRouter, fromGateway: fromTrustedRouter),
            // No fromGateway: github-copilot:* strings are canonical identities.
            "github-copilot": ProviderDefinition(displayName: "GitHub Copilot", kind: .gateway,
                                                 routes: ["openai", "anthropic", "google"], toGateway: { $1 }),
            // Only the default-named anthropic/openai instances canonicalize (CODER_CANONICAL_GATEWAY_ROUTES).
            "coder": ProviderDefinition(displayName: "Coder", kind: .gateway, routes: ["anthropic", "openai"],
                                        toGateway: slash,
                                        fromGateway: { id in split(id, "/").flatMap { ["anthropic", "openai"].contains($0.origin) ? $0 : nil } }),
            "bedrock": ProviderDefinition(displayName: "Bedrock", kind: .gateway, routes: ["anthropic"],
                                          toGateway: { "\($0).\($1)" }, fromGateway: { split($0, ".") }),
            "ollama": ProviderDefinition(displayName: "Ollama", kind: .local),
        ]
    }()

    /// toTrustedRouterModelId.
    private static let toTrustedRouter: @Sendable (String, String) -> String = { origin, modelId in
        switch origin {
        case "anthropic":
            return "anthropic/" + modelId.replacingOccurrences(of: "^(claude-[a-z]+-\\d+)-(\\d{1,2})(?!\\d)", with: "$1.$2", options: .regularExpression)
        case "xai":
            return "x-ai/" + modelId.replacingOccurrences(of: "^grok-4-1-fast", with: "grok-4.1-fast", options: .regularExpression)
        case "zai": return "z-ai/\(modelId)"
        case "meta": return "meta/" + (modelId == "muse-wonder-1.0" ? "muse-wonder" : modelId)
        default: return "\(origin)/\(modelId)"
        }
    }

    /// fromTrustedRouterModelId.
    private static let fromTrustedRouter: @Sendable (String) -> (origin: String, modelId: String)? = { id in
        guard let (origin, modelId) = split(id, "/") else { return nil }
        switch origin {
        case "anthropic":
            return (origin, modelId.replacingOccurrences(of: "^(claude-[a-z]+-\\d+)\\.(\\d{1,2})(?!\\d)", with: "$1-$2", options: .regularExpression))
        case "x-ai":
            return ("xai", modelId.replacingOccurrences(of: "^grok-4\\.1-fast", with: "grok-4-1-fast", options: .regularExpression))
        case "z-ai": return ("zai", modelId)
        case "meta": return (origin, modelId == "muse-wonder" ? "muse-wonder-1.0" : modelId)
        default: return (origin, modelId)
        }
    }

    static func displayName(_ provider: String) -> String { all[provider]?.displayName ?? provider }

    static var gateways: [String] { order.filter { all[$0]?.kind == .gateway } }

    /// Splits at the first separator; nil when either side would be empty.
    static func split(_ s: String, _ sep: Character) -> (origin: String, modelId: String)? {
        guard let i = s.firstIndex(of: sep), i != s.startIndex, s.index(after: i) != s.endIndex else { return nil }
        return (String(s[..<i]), String(s[s.index(after: i)...]))
    }
}

nonisolated enum ModelIdentity {
    /// knownModels.ts MODEL_ABBREVIATIONS (each model's `aliases`); iosRoutingMirror.test.ts keeps them in sync.
    static let compiledAliases: [String: String] = [
        "fable": "anthropic:claude-fable-5-2", "mythos": "anthropic:claude-mythos-5-2", "opus": "anthropic:claude-opus-5-6",
        "sonnet": "anthropic:claude-sonnet-5-6", "haiku": "anthropic:claude-haiku-5-5",
        "gpt": "openai:gpt-6.2-sol", "sol": "openai:gpt-6.2-sol", "luna": "openai:gpt-6-luna",
        "astra": "openai:gpt-6.3-astra", "gpt-6.3-astra": "openai:gpt-6.3-astra",
        "gemini": "google:gemini-3.1-pro-preview", "gemini-pro": "google:gemini-3.1-pro-preview",
        "gemini-flash": "google:gemini-3.8-flash",
        "argon": "google:gemini-4-argon", "gemini-argon": "google:gemini-4-argon", "gemini-4": "google:gemini-4-argon",
        "carbon": "google:gemini-4-carbon", "gemini-carbon": "google:gemini-4-carbon",
        "neon": "google:gemini-4-neon", "gemini-neon": "google:gemini-4-neon",
        "hydrogen": "google:gemini-4-hydrogen", "gemini-hydrogen": "google:gemini-4-hydrogen",
        "grok": "xai:grok-4.7", "grok-4.7": "xai:grok-4.7",
        "deepseek": "deepseek:deepseek-v4-pro", "deepseek-pro": "deepseek:deepseek-v4-pro",
        "deepseek-v4": "deepseek:deepseek-v4-pro", "deepseek-v4-pro": "deepseek:deepseek-v4-pro",
        "deepseek-flash": "deepseek:deepseek-v4-flash", "deepseek-v4-flash": "deepseek:deepseek-v4-flash",
        "kimi": "moonshotai:kimi-k3", "k3": "moonshotai:kimi-k3", "kimi-k3": "moonshotai:kimi-k3",
        "muse": "meta:muse-wonder-1.0", "wonder": "meta:muse-wonder-1.0", "muse-wonder": "meta:muse-wonder-1.0",
        "glm": "zai:glm-5.3-flash", "glm-flash": "zai:glm-5.3-flash", "glm-5.3-flash": "zai:glm-5.3-flash",
    ]

    static var aliases: [String: String] { ModelInfo.shared.facts.aliases }

    static func resolveAlias(_ input: String) -> String { aliases[input] ?? input }

    /// models.ts normalizeToCanonical: a gateway string whose origin is a direct provider.
    static func normalizeToCanonical(_ model: String) -> String {
        guard let (provider, gatewayModelId) = splitColon(model),
              let def = ProviderDefinitions.all[provider], def.kind == .gateway,
              let parsed = def.fromGateway?(gatewayModelId),
              ProviderDefinitions.all[parsed.origin]?.kind == .direct else { return model }
        return "\(parsed.origin):\(parsed.modelId)"
    }

    /// models.ts getExplicitGatewayPrefix.
    static func explicitGatewayPrefix(_ model: String) -> String? {
        let t = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let i = t.firstIndex(of: ":"), i != t.startIndex, t.index(after: i) != t.endIndex else { return nil }
        let p = String(t[..<i])
        return ProviderDefinitions.all[p]?.kind == .gateway ? p : nil
    }

    /// normalizeModelInput.ts: alias, then canonical unless an explicit gateway; nil when invalid.
    static func normalizeModelInput(_ raw: String?) -> String? {
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else { return nil }
        let resolved = resolveAlias(trimmed).trimmingCharacters(in: .whitespacesAndNewlines)
        let selected = explicitGatewayPrefix(resolved) != nil ? resolved : normalizeToCanonical(resolved)
        guard let i = selected.firstIndex(of: ":"), i != selected.startIndex, selected.index(after: i) != selected.endIndex,
              selected[selected.index(after: i)] != ":" else { return nil }
        return selected
    }

    /// The first colon splits provider from model id; nil when either is empty.
    static func splitColon(_ s: String) -> (String, String)? { ProviderDefinitions.split(s, ":") }

    // MARK: Coder AI Gateway (src/common/constants/coderOAuth.ts)

    static let coderProviderTypes = ["anthropic", "openai", "azure", "google", "openai-compat", "openrouter", "vercel", "bedrock", "copilot"]

    struct CoderProvider: Equatable {
        let name: String
        let type: String

        func canRoute(_ origin: String) -> Bool {
            type == origin || (origin == "openai" && type == "bedrock")
        }
    }

    static func coderProviders(_ value: JSONValue?) -> [CoderProvider] {
        (value?.array ?? []).compactMap { e in
            guard let name = e["name"]?.string, !name.isEmpty, let type = e["type"]?.string else { return nil }
            return CoderProvider(name: name, type: type)
        }
    }

    static func coderGatewayProvider(_ name: String, coder: JSONValue?) -> CoderProvider? {
        if let p = coderProviders(coder?["additionalProviders"]).first(where: { $0.name == name })
            ?? coderProviders(coder?["discoveredProviders"]).first(where: { $0.name == name }) { return p }
        return coderProviderTypes.contains(name) ? CoderProvider(name: name, type: name) : nil
    }

    static func bedrockOpenAIModelId(_ modelId: String) -> String? {
        guard let m = modelId.wholeMatch(of: /(?:[a-z]+(?:-[a-z]+)*\.)?openai\.(.+)/) else { return nil }
        return String(m.1)
    }

    enum CoderWire { case anthropic, openaiResponses, openaiChat }

    static func coderWireProtocol(_ type: String, modelId: String?) -> CoderWire? {
        switch type {
        case "anthropic": .anthropic
        case "bedrock": modelId.flatMap(bedrockOpenAIModelId) != nil ? .openaiResponses : .anthropic
        case "openai": .openaiResponses
        case "copilot": nil
        default: .openaiChat
        }
    }

    /// resolveCoderWireCanonicalModel.
    static func coderWireCanonical(_ gatewayModelId: String, coder: JSONValue?) -> (origin: String, modelId: String, providerType: String)? {
        guard let (name, modelId) = ProviderDefinitions.split(gatewayModelId, "/"),
              let provider = coderGatewayProvider(name, coder: coder),
              let wire = coderWireProtocol(provider.type, modelId: modelId) else { return nil }
        return (wire == .anthropic ? "anthropic" : "openai", modelId, provider.type)
    }

    /// resolveCoderMetadataCanonicalModel.
    static func coderMetadataCanonical(_ gatewayModelId: String, coder: JSONValue?) -> String? {
        guard let (name, modelId) = ProviderDefinitions.split(gatewayModelId, "/"),
              let provider = coderGatewayProvider(name, coder: coder) else { return nil }
        if provider.type == "bedrock", let m = bedrockOpenAIModelId(modelId) { return "openai:\(m)" }
        switch provider.type {
        case "anthropic", "openai", "google", "azure", "bedrock", "openrouter": return "\(provider.type):\(modelId)"
        case "vercel": return ProviderDefinitions.split(modelId, "/").map { "\($0.origin):\($0.modelId)" }
        default: return nil
        }
    }

    /// resolveCoderCanonicalRouteInstance.
    static func coderCanonicalRouteInstance(_ origin: String, coder: JSONValue?) -> CoderProvider? {
        guard ["anthropic", "openai", "google"].contains(origin) else { return nil }
        guard let mapped = coder?["canonicalRoutes"]?[origin]?.string, !mapped.isEmpty else {
            return origin == "google" ? nil : CoderProvider(name: origin, type: origin)
        }
        let provider = coderProviders(coder?["additionalProviders"]).first { $0.name == mapped }
            ?? coderProviders(coder?["discoveredProviders"]).first { $0.name == mapped }
        return provider?.canRoute(origin) == true ? provider : nil
    }

    /// coderGatewayMetadata.ts resolveCoderGatewayMetadataModel.
    static func coderGatewayMetadataModel(_ fullModelId: String, providers: JSONValue?) -> String? {
        guard fullModelId.hasPrefix("coder:"), !isCustomProvider(providers?["coder"]) else { return nil }
        return coderMetadataCanonical(String(fullModelId.dropFirst("coder:".count)), coder: providers?["coder"])
    }

    /// customProviders.ts isCustomProviderConfig.
    static func isCustomProvider(_ config: JSONValue?) -> Bool {
        ["openai-compatible", "openai-responses", "anthropic-messages"].contains(config?["providerType"]?.string ?? "")
    }

    // MARK: Model entries (src/common/utils/providers/modelEntries.ts)

    static func modelEntryId(_ entry: JSONValue) -> String? {
        let raw = entry.string ?? entry["id"]?.string
        let t = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return t.isEmpty ? nil : t
    }

    private static func findEntry(_ providers: JSONValue?, _ provider: String, _ modelId: String) -> JSONValue? {
        providers?[provider]?["models"]?.array?.first { modelEntryId($0) == modelId }
    }

    /// findProviderModelEntryScoped: the raw (possibly gateway-scoped) block first, then the
    /// canonical identity; a coder identity falls back only to its type-derived upstream.
    private static func findEntryScoped(_ fullModelId: String, _ providers: JSONValue?) -> JSONValue? {
        if let (p, m) = splitColon(fullModelId), let e = findEntry(providers, p, m) { return e }
        let fallback = fullModelId.hasPrefix("coder:")
            ? coderGatewayMetadataModel(fullModelId, providers: providers)
            : normalizeToCanonical(fullModelId)
        guard let fallback, fallback != fullModelId, let (p, m) = splitColon(fallback) else { return nil }
        return findEntry(providers, p, m)
    }

    /// resolveModelForMetadata: a "Treat as" mapping wins, then a Coder instance's upstream.
    static func resolveModelForMetadata(_ fullModelId: String, providers: JSONValue?) -> String {
        if let mapped = findEntryScoped(fullModelId, providers)?["mappedToModel"]?.string { return mapped }
        return coderGatewayMetadataModel(fullModelId, providers: providers) ?? fullModelId
    }
}

/// useRouting.ts + routing/resolve.ts + gatewayModelCatalog.ts over one server's configs.
nonisolated struct ProviderRouting {
    let providers: JSONValue?
    var routePriority: [String] = ["direct"]
    var routeOverrides: [String: String] = [:]

    init(providers: JSONValue?, config: JSONValue? = nil) {
        self.providers = providers
        if let p = config?["routePriority"]?.array?.compactMap(\.string) { routePriority = p }
        if let o = config?["routeOverrides"]?.object { routeOverrides = o.compactMapValues(\.string) }
    }

    func isConfigured(_ provider: String) -> Bool {
        providers?[provider]?["isConfigured"]?.bool == true && providers?[provider]?["isEnabled"]?.bool != false
    }

    // MARK: gatewayModelCatalog.ts

    /// isProviderModelAccessibleFromAuthoritativeCatalog.
    static func catalogAccessible(_ provider: String, _ modelId: String, config: JSONValue?) -> Bool {
        let models = config?["models"]?.array
        if provider == "coder" {
            if config?["removedModels"]?.array?.compactMap(\.string).contains(modelId) == true { return false }
            guard let discovered = config?["discoveredModels"]?.array?.compactMap(\.string) else { return true }
            if coderCatalogLists(discovered, modelId) { return true }
            return models?.contains { ModelIdentity.modelEntryId($0) == modelId } ?? false
        }
        guard provider == "github-copilot", let models, !models.isEmpty else { return true }
        let target = normalizeCopilotModelId(modelId)
        var foundValid = false
        for entry in models {
            guard let id = ModelIdentity.modelEntryId(entry) else { continue }
            foundValid = true
            if normalizeCopilotModelId(id) == target { return true }
        }
        return !foundValid
    }

    /// copilot/modelRouting.ts normalizeCopilotModelId.
    static func normalizeCopilotModelId(_ id: String) -> String {
        let bare = id.firstIndex(of: ":").map { String(id[id.index(after: $0)...]) } ?? id
        guard bare.hasPrefix("claude-") else { return bare }
        return bare.replacing(/(\d+)\.(\d+)/) { "\($0.1)-\($0.2)" }
    }

    private static func coderCatalogLists(_ discovered: [String], _ modelId: String) -> Bool {
        if discovered.contains(modelId) { return true }
        let afterSlash = modelId.firstIndex(of: "/").map { String(modelId[modelId.index(after: $0)...]) } ?? modelId
        if afterSlash.hasPrefix("claude-"),
           discovered.contains(where: { id in
               id.count == modelId.count + 9 && id.hasPrefix("\(modelId)-")
                   && id.dropFirst(modelId.count + 1).allSatisfy(\.isASCII) && id.dropFirst(modelId.count + 1).allSatisfy(\.isNumber)
           }) { return true }
        if let (instance, model) = ProviderDefinitions.split(modelId, "/"), discovered.contains("\(instance)/models/\(model)") { return true }
        return false
    }

    func isGatewayModelAccessible(_ gateway: String, _ gatewayModelId: String) -> Bool {
        Self.catalogAccessible(gateway, gatewayModelId, config: providers?[gateway])
    }

    func resolveGatewayModelId(_ gateway: String, _ origin: String, _ originModelId: String) -> String? {
        if gateway == "coder" {
            guard let instance = ModelIdentity.coderCanonicalRouteInstance(origin, coder: providers?["coder"]) else { return nil }
            let needsNamespace = instance.type == "bedrock" && ModelIdentity.bedrockOpenAIModelId(originModelId) == nil
            let modelId = needsNamespace ? "openai.\(originModelId)" : originModelId
            return "\(instance.name)/\(modelId)"
        }
        guard let def = ProviderDefinitions.all[gateway], def.kind == .gateway, def.routes.contains(origin) else { return nil }
        return def.toGateway?(origin, originModelId)
    }

    /// resolveCoderRouteGatewayModelId.
    func coderRouteGatewayModelId(_ model: String) -> String? {
        if model.hasPrefix("coder:") { return String(model.dropFirst("coder:".count)) }
        guard let (origin, id) = ModelIdentity.splitColon(ModelIdentity.normalizeToCanonical(model)) else { return nil }
        return resolveGatewayModelId("coder", origin, id)
    }

    // MARK: routing/resolve.ts

    struct Parsed { let origin: String; let originModelId: String; let explicitGateway: String?; let explicitGatewayModelId: String? }

    static func parse(_ input: String) -> Parsed {
        let gateway = ModelIdentity.explicitGatewayPrefix(input)
        let gatewayModelId = gateway == nil ? nil : input.firstIndex(of: ":").map { String(input[input.index(after: $0)...]) }
        let canonical = ModelIdentity.normalizeToCanonical(input)
        if let i = canonical.firstIndex(of: ":") {
            return Parsed(origin: String(canonical[..<i]), originModelId: String(canonical[canonical.index(after: i)...]),
                          explicitGateway: gateway, explicitGatewayModelId: gatewayModelId)
        }
        return Parsed(origin: canonical, originModelId: canonical, explicitGateway: gateway, explicitGatewayModelId: gatewayModelId)
    }

    /// The provider that serves the request: the origin itself (direct) or a gateway.
    private func direct(_ p: Parsed) -> String? {
        guard isConfigured(p.origin) else { return nil }
        if ProviderDefinitions.all[p.origin]?.kind == .gateway, !isGatewayModelAccessible(p.origin, p.originModelId) { return nil }
        return p.origin
    }

    private func viaGateway(_ p: Parsed, _ gateway: String) -> String? {
        guard ProviderDefinitions.all[gateway]?.kind == .gateway,
              let id = resolveGatewayModelId(gateway, p.origin, p.originModelId), isConfigured(gateway),
              isGatewayModelAccessible(gateway, id) else { return nil }
        return gateway
    }

    /// findActiveRouteContext's route provider, or nil when nothing configured serves the model.
    private func findActive(_ p: Parsed, overrides: [String: String]) -> String? {
        if let g = p.explicitGateway, let id = p.explicitGatewayModelId, isConfigured(g), isGatewayModelAccessible(g, id) { return g }
        let override = overrides["\(p.origin):\(p.originModelId)"]
        if override == "direct" || override == p.origin, let d = direct(p) { return d }
        if let override, let g = viaGateway(p, override) { return g }
        for route in routePriority {
            if route == "direct" {
                if let d = direct(p) { return d }
                continue
            }
            if let g = viaGateway(p, route) { return g }
        }
        return nil
    }

    /// resolve.ts resolveRoute's routeProvider (the origin when nothing is configured).
    func resolveRouteProvider(_ model: String, overrides: [String: String]? = nil) -> (provider: String, origin: String) {
        let p = Self.parse(model)
        return (findActive(p, overrides: overrides ?? routeOverrides) ?? p.origin, p.origin)
    }

    /// useRouting.resolveEffectiveRoute: "direct" or the gateway that serves the raw selection.
    func resolveEffectiveRoute(_ model: String) -> String {
        if let prefix = model.split(separator: ":", maxSplits: 1).first, ModelIdentity.isCustomProvider(providers?[String(prefix)]) {
            return "direct"
        }
        var routeModel = model
        if model.hasPrefix("coder:") {
            if isConfigured("coder"), isGatewayModelAccessible("coder", String(model.dropFirst("coder:".count))) { return "coder" }
            routeModel = ModelIdentity.coderGatewayMetadataModel(model, providers: providers) ?? model
        }
        let r = resolveRouteProvider(routeModel)
        return r.provider == r.origin ? "direct" : r.provider
    }

    struct AvailableRoute: Equatable { let route: String; let displayName: String; let isConfigured: Bool }

    /// resolve.ts availableRoutes.
    func availableRoutes(_ model: String) -> [AvailableRoute] {
        let p = Self.parse(model)
        var routes: [AvailableRoute] = ProviderDefinitions.gateways.compactMap { g in
            guard let id = resolveGatewayModelId(g, p.origin, p.originModelId), isGatewayModelAccessible(g, id) else { return nil }
            return AvailableRoute(route: g, displayName: ProviderDefinitions.displayName(g), isConfigured: isConfigured(g))
        }
        if let def = ProviderDefinitions.all[p.origin], def.kind != .gateway || isGatewayModelAccessible(p.origin, p.originModelId) {
            routes.append(AvailableRoute(route: "direct", displayName: "Direct (\(def.displayName))", isConfigured: isConfigured(p.origin)))
        }
        return routes
    }
}
