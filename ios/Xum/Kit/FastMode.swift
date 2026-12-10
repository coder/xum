import Foundation

/// Route-aware Fast and Ultrafast availability: src/browser/utils/fastModeServiceTier.ts,
/// anthropicFastMode.ts and openaiProviderOptionsAvailability.ts. The UI offers a speed only
/// where the send path would send it.
enum FastMode {
    enum Provider: String { case openai, xai, anthropic }

    /// OPENAI_GPT_TIERS entries with `ultrafast: true` (iosRoutingMirror.test.ts pins it).
    static let ultrafastTiers: Set<String> = ["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol"]

    /// getFastModeProvider over the Settings-resolved route (useRouting.resolveRoute).
    static func provider(_ model: String, routing: ProviderRouting) -> Provider? {
        let providers = routing.providers
        let resolved = resolvedRoute(model, routing: routing)
        if openaiServiceTierAvailable(model, routing: routing, resolvedRoute: resolved) { return .openai }
        if anthropicAvailable(model, routing: routing, resolvedRoute: resolved) { return .anthropic }
        let normalized = ModelIdentity.normalizeToCanonical(model)
        let capability = ModelIdentity.resolveModelForMetadata(normalized, providers: providers)
        guard normalized.split(separator: ":", maxSplits: 1).first == "xai",
              ThinkingPolicy.stripPrefixes(capability).range(of: "^grok-4\\.[567](?:$|-)", options: .regularExpression) != nil
        else { return nil }
        // xAI service_tier is provider-native and cannot survive a gateway route.
        if let gateway = ModelIdentity.explicitGatewayPrefix(model) {
            let config = providers?[gateway]
            let def = ProviderDefinitions.all[gateway]
            let wins = providers == nil
                || (config?["isConfigured"]?.bool == true && config?["isEnabled"]?.bool != false
                    && def?.kind == .gateway && def?.routes.contains("xai") == true)
            if wins { return nil }
        }
        return resolved == "direct" ? .xai : nil
    }

    /// ultrafastModeAvailable: OpenAI's tier reaches the route, and the model and wire accept it.
    static func ultrafastAvailable(_ model: String, routing: ProviderRouting) -> Bool {
        guard provider(model, routing: routing) == .openai else { return false }
        let providers = routing.providers
        let tier = ThinkingPolicy.openaiGptTier(ThinkingPolicy.stripPrefixes(ModelIdentity.resolveModelForMetadata(model, providers: providers)))
        return ultrafastWireAccepted(model, routing: routing, resolvedRoute: resolvedRoute(model, routing: routing))
            && tier.map(ultrafastTiers.contains) == true
    }

    /// resolveChatServiceTier: speed belongs to the chat like its reasoning level, so the chat's
    /// own pick drives Fast for every provider and only a chat without a pick inherits that
    /// provider's default. Anthropic's provider-agnostic Fast choice is "priority", which the
    /// backend maps to the provider's `speed`.
    static func shownTier(_ chatTier: String?, provider: Provider, providers: JSONValue?) -> String? {
        if let chatTier { return chatTier }
        let config = providers?[provider.rawValue]
        if provider == .anthropic { return config?["speed"]?.string == "fast" ? "priority" : nil }
        return config?["serviceTier"]?.string
    }

    /// toggleServiceTier: tapping the shown tier again turns speed off ("default"), so an
    /// inherited premium provider default is not re-inherited on the next shown tier.
    static func toggledTier(from current: String?, target: String) -> String {
        current == target ? "default" : target
    }

    /// The composer's speed wiring ChatView and NewChatView share: the three popover props
    /// (ThinkingSelector.tsx's Fast and Ultrafast rows). A nil provider hides the rows; the shown
    /// tier fills the chat's own pick with the provider's preference behind it.
    struct SpeedRows {
        /// Nil hides the speed rows: this model's route cannot send a premium tier.
        let provider: Provider?
        /// Whether this route sends Ultrafast as well as Fast.
        let ultrafast: Bool
        let shownTier: String?

        init(providers: JSONValue?, serverConfig: JSONValue?, modelId: String, chatTier: String?) {
            let routing = ProviderRouting(providers: providers, config: serverConfig)
            provider = FastMode.provider(modelId, routing: routing)
            ultrafast = provider != nil && FastMode.ultrafastAvailable(modelId, routing: routing)
            shownTier = provider.flatMap { FastMode.shownTier(chatTier, provider: $0, providers: providers) }
        }

        enum SlashToggle: Equatable {
            /// The web's error toast; the typed command stays in the composer.
            case refuse(String)
            /// The chat's next tier and the web's success toast.
            case apply(tier: String, notice: String)
        }

        /// chatCommands.ts speed-mode-toggle: the speed rows' route rules, then the same toggle
        /// as tapping the row.
        func slashToggle(ultrafast wantsUltrafast: Bool, model: String) -> SlashToggle {
            let label = wantsUltrafast ? "Ultrafast" : "Fast"
            guard provider != nil, !wantsUltrafast || ultrafast else {
                return .refuse("\(label) mode is not available for \(model) on its current provider route and wire format.")
            }
            let target = wantsUltrafast ? "ultrafast" : "priority"
            let tier = FastMode.toggledTier(from: shownTier, target: target)
            return .apply(tier: tier, notice: "\(label) mode \(tier == target ? "enabled" : "disabled")")
        }
    }

    private static func resolvedRoute(_ model: String, routing: ProviderRouting) -> String {
        let r = routing.resolveRouteProvider(ModelIdentity.normalizeToCanonical(model))
        return r.provider == r.origin ? "direct" : r.provider
    }

    private static func coderWireType(_ model: String, routing: ProviderRouting) -> String? {
        routing.coderRouteGatewayModelId(model)
            .flatMap { ModelIdentity.coderWireCanonical($0, coder: routing.providers?["coder"]) }?.providerType
    }

    private static func absent(_ v: JSONValue?) -> Bool { v == nil || v?.isNull == true }

    static func openaiServiceTierAvailable(_ model: String, routing: ProviderRouting, resolvedRoute: String) -> Bool {
        let providers = routing.providers
        // A config without this shared preference's write target must not expose Fast.
        if providers != nil, absent(providers?["openai"]) { return false }
        let prefix = String(model.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        if ModelIdentity.isCustomProvider(providers?[prefix]) {
            return providers?[prefix]?["providerType"]?.string == "openai-responses"
        }
        let route = ReasoningModes.providerOptionsRoute(model, providers: providers, resolvedRoute: resolvedRoute)
        if route == "coder" {
            let type = coderWireType(model, routing: routing)
            return type == "openai" || type == "openai-compat"
        }
        let normalized = model.hasPrefix("coder:")
            ? ModelIdentity.coderGatewayMetadataModel(model, providers: providers) ?? model
            : ModelIdentity.normalizeToCanonical(model)
        guard let (origin, modelId) = ModelIdentity.splitColon(normalized) else { return false }
        if origin == "github-copilot" {
            return modelId.range(of: "^(?:gpt-\\d|o[1-9](?:-|$))", options: .regularExpression) != nil
        }
        guard origin == "openai" else { return false }
        return route == "openrouter" || route == "github-copilot" || route == "direct"
    }

    /// Only routes that send OpenAI's own Responses API keep Ultrafast.
    private static func ultrafastWireAccepted(_ model: String, routing: ProviderRouting, resolvedRoute: String) -> Bool {
        let providers = routing.providers
        let prefix = String(model.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        if ModelIdentity.isCustomProvider(providers?[prefix]) {
            return providers?[prefix]?["providerType"]?.string == "openai-responses"
        }
        let route = ReasoningModes.providerOptionsRoute(model, providers: providers, resolvedRoute: resolvedRoute)
        if route == "coder" { return coderWireType(model, routing: routing) == "openai" }
        guard route == "direct" else { return false }
        return (providers?["openai"]?["wireFormat"]?.string ?? "responses") != "chatCompletions"
    }

    /// anthropicFastModeAvailable: the first-party Claude API on a documented model only.
    /// anthropicFastModeAvailable: the request is built with the Anthropic SDK (the only one
    /// that sends `speed`), the model has Fast mode, and beta features are on. The endpoint is
    /// not judged: a base URL proxy, custom provider or Coder instance answers for its upstream.
    static func anthropicAvailable(_ model: String, routing: ProviderRouting, resolvedRoute: String) -> Bool {
        let providers = routing.providers
        let anthropic = providers?["anthropic"]
        if providers != nil, absent(anthropic) { return false }
        // Every Fast request carries a beta header, which ZDR setups disable.
        if anthropic?["disableBetaFeatures"]?.bool == true { return false }
        guard let target = anthropicWireCapabilityModel(model, routing: routing, resolvedRoute: resolvedRoute) else { return false }
        return ThinkingPolicy.stripPrefixes(target)
            .range(of: "^claude-(?:opus-(?:5|5-5)|fable-5-2|mythos-5-2)(?:-\\d{8})?$", options: .regularExpression) != nil
    }

    /// anthropicWireCapabilityModel: the Claude model an Anthropic-wire route reaches, nil on
    /// any other wire (OpenRouter, Vercel, Bedrock and Copilot use their own SDKs).
    private static func anthropicWireCapabilityModel(_ model: String, routing: ProviderRouting, resolvedRoute: String) -> String? {
        let providers = routing.providers
        let prefix = String(model.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        if ModelIdentity.isCustomProvider(providers?[prefix]) {
            guard providers?[prefix]?["providerType"]?.string == "anthropic-messages" else { return nil }
            let mapped = ModelIdentity.resolveModelForMetadata(model, providers: providers)
            return mapped != model ? mapped : "anthropic:\(model.dropFirst(prefix.count + 1))"
        }
        let route = ReasoningModes.providerOptionsRoute(model, providers: providers, resolvedRoute: resolvedRoute)
        if route == "coder" {
            guard !ModelIdentity.isCustomProvider(providers?["coder"]),
                  let wire = routing.coderRouteGatewayModelId(model)
                      .flatMap({ ModelIdentity.coderWireCanonical($0, coder: providers?["coder"]) }),
                  wire.origin == "anthropic" else { return nil }
            return model.hasPrefix("coder:")
                ? (ModelIdentity.coderGatewayMetadataModel(model, providers: providers) ?? "anthropic:\(wire.modelId)")
                : ModelIdentity.resolveModelForMetadata(ModelIdentity.normalizeToCanonical(model), providers: providers)
        }
        guard route == "direct" else { return nil }
        let normalized = ModelIdentity.normalizeToCanonical(model)
        guard normalized.hasPrefix("anthropic:") else { return nil }
        return ModelIdentity.resolveModelForMetadata(normalized, providers: providers)
    }
}
