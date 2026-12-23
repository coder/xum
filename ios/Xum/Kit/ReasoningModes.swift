import Foundation

/// Route-aware Pro and Cyber availability: src/common/utils/ai/proMode.ts, cyberMode.ts,
/// openaiProviderOptionsAvailability.ts and providers/codexOauthRouting.ts. The UI never offers
/// a mode the send path would drop.
enum ReasoningModes {
    /// cyberMode.ts CYBER_ACCESS_PROGRAM_BY_MODEL_ID: exact request model ids from OpenAI's Daybreak
    /// guide, no snapshots or patterns. iosRoutingMirror.test.ts pins it to the web table.
    static let cyberAccessProgramByModelId: [String: String] = [
        "openai:gpt-6-astra": "daybreak_blue",
        "openai:gpt-6.1-sol": "daybreak_blue",
    ]

    /// codexOAuth.ts CODEX_OAUTH_ALLOWED_MODELS (pinned by the same test).
    static let codexOauthAllowedModels: Set<String> = [
        "gpt-6-astra", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra",
    ]

    /// proMode.ts openaiProModeAvailable with the caller's effective route.
    static func proAvailable(_ model: String, routing: ProviderRouting) -> Bool {
        let providers = routing.providers
        let route = routing.resolveEffectiveRoute(model)
        if route == "coder" {
            if ModelIdentity.isCustomProvider(providers?["coder"]) { return false }
            // Coder forwards native Responses bodies: the instance type decides, not the OpenAI wire format.
            guard let id = routing.coderRouteGatewayModelId(model),
                  let wire = ModelIdentity.coderWireCanonical(id, coder: providers?["coder"]),
                  wire.providerType == "openai" else { return false }
            return ThinkingPolicy.openaiSupportsProMode(
                ModelIdentity.resolveModelForMetadata(model.hasPrefix("coder:") ? model : "openai:\(wire.modelId)", providers: providers))
        }
        if (providers?["openai"]?["wireFormat"]?.string ?? "responses") == "chatCompletions" { return false }
        let normalized = model.hasPrefix("coder:")
            ? ModelIdentity.coderGatewayMetadataModel(model, providers: providers) ?? model
            : ModelIdentity.normalizeToCanonical(model)
        guard normalized.split(separator: ":", maxSplits: 1).first == "openai" else { return false }
        // Mapped aliases inherit capabilities from their target.
        guard ThinkingPolicy.openaiSupportsProMode(ModelIdentity.resolveModelForMetadata(normalized, providers: providers)) else { return false }
        return directProviderOptionsAvailable(normalized, providers: providers, resolvedRoute: route)
    }

    /// cyberMode.ts openaiCyberAccessProgram: the `access_programs.cyber` value, or nil when
    /// Cyber is unavailable. MODEL_ABBREVIATIONS resolves first, as on the web.
    static func cyberAccessProgram(_ model: String, routing: ProviderRouting) -> String? {
        let providers = routing.providers
        guard providers?["openai"]?["cyberModelEnabled"]?.bool == true,
              (providers?["openai"]?["wireFormat"]?.string ?? "responses") == "responses" else { return nil }
        let normalized = ModelIdentity.normalizeToCanonical(ModelIdentity.resolveAlias(model.trimmingCharacters(in: .whitespacesAndNewlines)))
        guard let program = cyberAccessProgramByModelId[normalized] else { return nil }
        return directProviderOptionsAvailable(normalized, providers: providers, resolvedRoute: routing.resolveEffectiveRoute(model))
            ? program : nil
    }

    /// openaiProviderOptionsAvailability.ts resolveProviderOptionsRoute: an explicit gateway wins
    /// when it is usable for the model, else the caller's resolved route.
    static func providerOptionsRoute(_ model: String, providers: JSONValue?, resolvedRoute: String?) -> String {
        let origin = ModelIdentity.normalizeToCanonical(model).split(separator: ":", maxSplits: 1).first.map(String.init) ?? ""
        if let gateway = ModelIdentity.explicitGatewayPrefix(model), let def = ProviderDefinitions.all[gateway] {
            let config = providers?[gateway]
            let gatewayModelId = model.firstIndex(of: ":").map { String(model[model.index(after: $0)...]) } ?? ""
            let wins = providers == nil
                || (config?["isConfigured"]?.bool == true && config?["isEnabled"]?.bool != false && def.kind == .gateway
                    && (origin == gateway || def.routes.contains(origin))
                    && (gateway != "coder" || ProviderRouting.catalogAccessible(gateway, gatewayModelId, config: config)))
            if wins { return gateway }
        }
        return resolvedRoute ?? "direct"
    }

    /// openaiDirectProviderOptionsAvailable: direct OpenAI without a Codex OAuth route, which
    /// strips these fields for the ChatGPT backend.
    static func directProviderOptionsAvailable(_ model: String, providers: JSONValue?, resolvedRoute: String?) -> Bool {
        let normalized = ModelIdentity.normalizeToCanonical(model)
        guard normalized.split(separator: ":", maxSplits: 1).first == "openai",
              providerOptionsRoute(model, providers: providers, resolvedRoute: resolvedRoute) == "direct" else { return false }
        return !(providers != nil && wouldRouteThroughCodexOauth(normalized, providers: providers))
    }

    // MARK: codexOauthRouting.ts

    static func wouldRouteThroughCodexOauth(_ model: String, providers: JSONValue?) -> Bool {
        let openai = providers?["openai"]
        guard codexOauthAllowed(model, providers: providers), hasCodexOauthTokens(openai) else { return false }
        if openai?["wireFormat"]?.string == "chatCompletions", hasOpenAIApiKey(openai) { return false }
        guard hasOpenAIApiKey(openai) else { return true }
        return openai?["codexOauthDefaultAuth"]?.string != "apiKey"
    }

    static func hasCodexOauthTokens(_ config: JSONValue?) -> Bool {
        guard let config, config.object != nil else { return false }
        if config["codexOauthSet"]?.bool == true { return true }
        let o = config["codexOauth"]
        return o?["type"]?.string == "oauth" && nonEmpty(o?["access"]) && nonEmpty(o?["refresh"])
            && (o?["expires"]?.double).map(\.isFinite) == true
    }

    static func hasOpenAIApiKey(_ config: JSONValue?) -> Bool {
        guard let config, config.object != nil else { return false }
        if ["config", "file", "env"].contains(config["apiKeySource"]?.string ?? "") { return true }
        return config["apiKeySet"]?.bool == true || nonEmpty(config["apiKey"])
    }

    private static func nonEmpty(_ v: JSONValue?) -> Bool {
        !(v?.string?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    /// codexOAuth.ts isCodexOauthAllowedModel over getCodexOauthCompatibilityModelId.
    static func codexOauthAllowed(_ model: String, providers: JSONValue?) -> Bool {
        guard let runtime = normalizeOpenAIModelString(model),
              model.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("openai:") else { return false }
        let compat = normalizeOpenAIModelString(ModelIdentity.resolveModelForMetadata(runtime, providers: providers)) ?? runtime
        let bare = compat.firstIndex(of: ":").map { String(compat[compat.index(after: $0)...]) } ?? compat
        return codexOauthAllowedModels.contains(bare)
    }

    private static func normalizeOpenAIModelString(_ id: String) -> String? {
        let t = id.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return nil }
        if t.hasPrefix("openai:") { return t.count > "openai:".count ? t : nil }
        if t.hasPrefix("openai/") { return t.count > "openai/".count ? "openai:\(t.dropFirst("openai/".count))" : nil }
        return t.contains(":") || t.contains("/") ? nil : "openai:\(t)"
    }

    /// The composer's Pro row wiring (ThinkingSelector.tsx's Pro row): the route decides whether
    /// the row shows, the chat's own reasoning mode is what it marks, and tapping the shown mode
    /// again saves standard (toggleReasoningModeFromPalette).
    struct ProRows {
        let available: Bool
        let shownMode: String

        init(providers: JSONValue?, serverConfig: JSONValue?, modelId: String, chatMode: String) {
            available = ReasoningModes.proAvailable(modelId, routing: ProviderRouting(providers: providers, config: serverConfig))
            shownMode = chatMode
        }
    }

    /// toggleReasoningModeFromPalette: tapping the shown mode again saves standard.
    static func toggledMode(from shown: String, target: String) -> String {
        shown == target ? "standard" : target
    }
}
