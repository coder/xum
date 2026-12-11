import Testing
@testable import Xum

/// Pro/Cyber availability and route resolution, ported case by case from cyberMode.test.ts,
/// providerOptions.test.ts and useRouting.test.ts.
@MainActor
struct ReasoningModesTests {
    private static let openai: JSONValue = ["apiKeySet": true, "isEnabled": true, "isConfigured": true, "cyberModelEnabled": true]
    private static let providers: JSONValue = [
        "openai": openai,
        "openrouter": ["apiKeySet": true, "isEnabled": true, "isConfigured": true],
        "coder": ["apiKeySet": false, "isEnabled": true, "isConfigured": true,
                  "discoveredProviders": [["name": "openai", "type": "openai"], ["name": "prod", "type": "openai-compat"]]],
        "team": ["apiKeySet": true, "isEnabled": true, "isConfigured": true, "providerType": "openai-responses"],
    ]

    private func routing(_ providers: JSONValue = Self.providers, priority: [String] = ["direct"],
                         overrides: [String: String] = [:]) -> ProviderRouting {
        ProviderRouting(providers: providers, config: [
            "routePriority": .array(priority.map { .string($0) }),
            "routeOverrides": .object(overrides.mapValues { .string($0) }),
        ])
    }

    private func with(_ base: JSONValue, _ key: String, _ patch: JSONValue) -> JSONValue {
        base.mergePatched(with: [key: patch])
    }

/// The composer's Pro row wiring (ThinkingSelector.tsx's Pro row): the route decides whether the
/// row shows, the chat's own reasoning mode is what it marks, and tapping the shown mode again
/// saves standard (toggleReasoningModeFromPalette).
struct ReasoningModesProRowTests {
    private let routingConfig: JSONValue = ["routePriority": .array(["direct"].map { .string($0) })]

    private func rows(_ modelId: String, mode: String) -> ReasoningModes.ProRows {
        ReasoningModes.ProRows(providers: ["openai": ["apiKeySet": true, "isEnabled": true, "isConfigured": true]],
                               serverConfig: routingConfig, modelId: modelId, chatMode: mode)
    }

    @Test func theProRowFollowsTheRouteAndMarksTheChatMode() {
        #expect(rows("openai:gpt-6.2-sol", mode: "standard").available)
        #expect(rows("openai:gpt-6.2-sol", mode: "standard").shownMode == "standard")
        #expect(rows("openai:gpt-6.2-sol", mode: "pro").shownMode == "pro")
        #expect(!rows("anthropic:claude-opus-5-5", mode: "standard").available,
                "a non-OpenAI route cannot send Pro")
    }

    @Test func tappingTheShownProModeSavesStandard() {
        #expect(ReasoningModes.toggledMode(from: "standard", target: "pro") == "pro")
        #expect(ReasoningModes.toggledMode(from: "pro", target: "pro") == "standard")
    }

    /// The web chip's proModeActive also requires the route's availability, so a pro preference
    /// retained over a model switch to a route that cannot send Pro shows no PRO badge.
    @Test func theProBadgeNeedsTheRoutesAvailabilityNotJustTheShownMode() {
        func active(_ modelId: String, mode: String) -> Bool {
            let proRows = rows(modelId, mode: mode)
            return proRows.available && proRows.shownMode == "pro"
        }
        #expect(active("openai:gpt-6.2-sol", mode: "pro"))
        #expect(!active("anthropic:claude-opus-5-5", mode: "pro"),
                "a retained pro preference on an unsupported route is not the effective request")
    }
}

    @Test func cyberMapsOnlyTheDaybreakModelIdsOnDirectResponses() {
        for model in [" openai:gpt-6.1-sol ", "openai:gpt-6.1-sol", "openai:gpt-6-astra"] {
            #expect(ReasoningModes.cyberAccessProgram(model, routing: routing()) == "daybreak_blue")
        }
        for model in ["gpt", "sol", "astra", "openai:gpt-6.2-sol", "openai:gpt-6.2-astra", "openai:gpt-6.3-astra", "gpt-6-astra", "openai:gpt",
                      "openai:gpt-6.1-sol-2026-09-29", "luna", "openai:gpt-6-luna", "openai:gpt-6-sol",
                      "anthropic:claude-opus-5-5", "openrouter:openai/gpt-6.1-sol", "coder:openai/gpt-6.1-sol", "team:gpt-6.1-sol"] {
            #expect(ReasoningModes.cyberAccessProgram(model, routing: routing()) == nil, "\(model)")
        }
    }

    @Test func cyberNeedsTheOptInResponsesAndNoCodexOauth() {
        let model = "openai:gpt-6.1-sol"
        #expect(ReasoningModes.cyberAccessProgram(model, routing: routing(with(Self.providers, "openai", ["cyberModelEnabled": false]))) == nil)
        #expect(ReasoningModes.cyberAccessProgram(model, routing: routing(with(Self.providers, "openai", .null))) == nil)
        #expect(ReasoningModes.cyberAccessProgram(model, routing: routing(with(Self.providers, "openai", ["wireFormat": "chatCompletions"]))) == nil)
        #expect(ReasoningModes.cyberAccessProgram(model, routing: routing(with(Self.providers, "openai", ["apiKeySet": false, "codexOauthSet": true]))) == nil)
        // A gateway that wins the route by priority or override takes the request off direct OpenAI.
        #expect(ReasoningModes.cyberAccessProgram(model, routing: routing(priority: ["openrouter", "direct"])) == nil)
        #expect(ReasoningModes.cyberAccessProgram(model, routing: routing(overrides: [model: "coder"])) == nil)
    }

    @Test func proFollowsTheModelFamilyWireFormatAndAuthRoute() {
        let r = routing()
        #expect(ReasoningModes.proAvailable("openai:gpt-6.2-sol", routing: r))
        #expect(ReasoningModes.proAvailable("openai:gpt-5.6-terra-2026-01-01", routing: r))
        #expect(!ReasoningModes.proAvailable("openai:gpt-5.5", routing: r))
        #expect(!ReasoningModes.proAvailable("openai:gpt-6.2-sol-mini", routing: r))
        #expect(!ReasoningModes.proAvailable("anthropic:claude-opus-5-5", routing: r))
        #expect(!ReasoningModes.proAvailable("openai:gpt-6.2-sol", routing: routing(with(Self.providers, "openai", ["wireFormat": "chatCompletions"]))))
        #expect(!ReasoningModes.proAvailable("openrouter:openai/gpt-6.2-sol", routing: r))
        #expect(!ReasoningModes.proAvailable("openai:gpt-6.2-sol", routing: routing(priority: ["openrouter", "direct"])))

        // Codex OAuth strips the mode unless the API key is the chosen auth for allowed models.
        let oauthOnly = with(Self.providers, "openai", ["apiKeySet": false, "codexOauthSet": true])
        #expect(!ReasoningModes.proAvailable("openai:gpt-6.2-sol", routing: routing(oauthOnly)))
        let both = with(Self.providers, "openai", ["codexOauthSet": true])
        #expect(!ReasoningModes.proAvailable("openai:gpt-6.2-sol", routing: routing(both)))
        #expect(ReasoningModes.proAvailable("openai:gpt-6.2-sol", routing: routing(with(both, "openai", ["codexOauthDefaultAuth": "apiKey"]))))
        // gpt-5.6 is not a Codex OAuth model, so the API key serves it and Pro stays.
        #expect(ReasoningModes.proAvailable("openai:gpt-5.6", routing: routing(both)))
    }

    @Test func proInheritsAMappedAliasesTargetCapabilities() {
        let mapped = with(Self.providers, "openai", ["models": [["id": "house", "mappedToModel": "openai:gpt-6.2-sol"]]])
        #expect(ReasoningModes.proAvailable("openai:house", routing: routing(mapped)))
        #expect(!ReasoningModes.proAvailable("openai:house", routing: routing()))
    }

    @Test func proOnCoderDependsOnTheInstanceType() {
        let r = routing()
        #expect(ReasoningModes.proAvailable("coder:openai/gpt-6.2-sol", routing: r))
        #expect(!ReasoningModes.proAvailable("coder:prod/gpt-6.2-sol", routing: r))
        #expect(!ReasoningModes.proAvailable("coder:anthropic/claude-opus-5-5", routing: r))
        // Coder speaks native Responses: the direct OpenAI wire format does not govern it.
        #expect(ReasoningModes.proAvailable("coder:openai/gpt-6.2-sol",
                                            routing: routing(with(Self.providers, "openai", ["wireFormat": "chatCompletions"]))))
        // A Coder route chosen by priority for a canonical OpenAI model.
        #expect(ReasoningModes.proAvailable("openai:gpt-6.2-sol", routing: routing(priority: ["coder", "direct"])))
        #expect(!ReasoningModes.proAvailable("coder:openai/gpt-6.2-sol",
                                             routing: routing(with(Self.providers, "coder", ["providerType": "openai-compatible"]))))
    }

    @Test func routesWalkOverridesThenPriorityAndSkipUnconfiguredGateways() {
        let opus = "anthropic:claude-opus-5-5"
        let configured: JSONValue = [
            "anthropic": ["isConfigured": true],
            "openrouter": ["isConfigured": true],
            "bedrock": ["isConfigured": false],
        ]
        #expect(routing(configured).resolveEffectiveRoute(opus) == "direct")
        #expect(routing(configured, priority: ["openrouter", "direct"]).resolveEffectiveRoute(opus) == "openrouter")
        #expect(routing(configured, priority: ["openrouter", "direct"], overrides: [opus: "direct"]).resolveEffectiveRoute(opus) == "direct")
        #expect(routing(configured, priority: ["bedrock", "direct"]).resolveEffectiveRoute(opus) == "direct")
        #expect(routing(configured, priority: ["direct"]).resolveEffectiveRoute("openrouter:anthropic/claude-opus-5-5") == "openrouter")
        let disabled = with(configured, "openrouter", ["isEnabled": false])
        #expect(routing(disabled, priority: ["openrouter", "direct"]).resolveEffectiveRoute(opus) == "direct")
        #expect(routing(configured).resolveEffectiveRoute("team:any") == "direct")

        #expect(routing(configured).availableRoutes(opus).map(\.route) == ["openrouter", "github-copilot", "coder", "bedrock", "direct"])
        #expect(routing(configured).availableRoutes(opus).last == .init(route: "direct", displayName: "Direct (Anthropic)", isConfigured: true))
        #expect(routing(configured).availableRoutes("google:gemini-4-neon").map(\.route) == ["openrouter", "github-copilot", "direct"])
    }

    @Test func gatewayCatalogsDecideAccessibility() {
        let copilot: JSONValue = ["github-copilot": ["isConfigured": true, "models": ["claude-opus-5.5", "gpt-6.2-sol"]]]
        let r = routing(copilot, priority: ["github-copilot", "direct"])
        #expect(r.resolveEffectiveRoute("anthropic:claude-opus-5-5") == "github-copilot")
        #expect(r.resolveEffectiveRoute("anthropic:claude-haiku-5-5") == "direct")

        let coder: JSONValue = ["coder": [
            "isConfigured": true, "discoveredModels": ["anthropic/claude-opus-5-5-20261101", "openai/models/gpt-6.2-sol"],
            "removedModels": ["anthropic/claude-haiku-5-5"],
        ]]
        let c = routing(coder, priority: ["coder", "direct"])
        #expect(c.resolveEffectiveRoute("anthropic:claude-opus-5-5") == "coder")
        #expect(c.resolveEffectiveRoute("openai:gpt-6.2-sol") == "coder")
        #expect(c.resolveEffectiveRoute("anthropic:claude-haiku-5-5") == "direct")
        // google has no default instance; a canonical route must name a google-typed one.
        #expect(c.resolveEffectiveRoute("google:gemini-4-neon") == "direct")
        let mappedGoogle = with(coder, "coder", ["discoveredModels": .null, "canonicalRoutes": ["google": "vertex"],
                                                 "discoveredProviders": [["name": "vertex", "type": "google"]]])
        #expect(routing(mappedGoogle, priority: ["coder", "direct"]).resolveEffectiveRoute("google:gemini-4-neon") == "coder")
    }

    @Test func modelIdentityCanonicalizesOnlyKnownDirectOrigins() {
        #expect(ModelIdentity.normalizeToCanonical("openrouter:openai/gpt-6.2-sol") == "openai:gpt-6.2-sol")
        #expect(ModelIdentity.normalizeToCanonical("openrouter:meta-llama/llama-3") == "openrouter:meta-llama/llama-3")
        #expect(ModelIdentity.normalizeToCanonical("coder:prod/gpt-6.2-sol") == "coder:prod/gpt-6.2-sol")
        #expect(ModelIdentity.normalizeToCanonical("bedrock:anthropic.claude-opus-5-5") == "anthropic:claude-opus-5-5")
        #expect(ModelIdentity.normalizeToCanonical("github-copilot:gpt-6.2-sol") == "github-copilot:gpt-6.2-sol")
        #expect(ModelIdentity.normalizeModelInput(" sonnet ") == "anthropic:claude-sonnet-5-5")
        #expect(ModelIdentity.normalizeModelInput("openrouter:openai/gpt-6.2-sol") == "openrouter:openai/gpt-6.2-sol")
        #expect(ModelIdentity.normalizeModelInput("nonsense") == nil)
        #expect(ModelIdentity.normalizeModelInput("ollama::x") == nil)
        #expect(ModelIdentity.coderGatewayMetadataModel("coder:bed/global.openai.gpt-6.2-sol",
                                                        providers: ["coder": ["discoveredProviders": [["name": "bed", "type": "bedrock"]]]])
                == "openai:gpt-6.2-sol")
    }

    @Test func agentCardsGateOnTheModelARunInherits() {
        let defaults: JSONValue = ["exec": ["modelString": "openai:gpt-6.2-sol"], "base": ["modelString": "anthropic:claude-haiku-5-5"]]
        var agent = AgentDescriptor(id: "child", name: "Child")
        #expect(AgentDefaults.effectiveModel(defaults, agentId: "child", agent: agent, bases: [:], defaultModel: "x:y") == "openai:gpt-6.2-sol")
        #expect(AgentDefaults.effectiveModel(defaults, agentId: "child", agent: agent, bases: ["child": "base"], defaultModel: "x:y")
                == "anthropic:claude-haiku-5-5")
        agent.definitionModel = "opus"
        #expect(AgentDefaults.effectiveModel(defaults, agentId: "child", agent: agent, bases: [:], defaultModel: "x:y") == "anthropic:claude-opus-5-5")
        // Layers rank the target definition, then each base's Settings, then its definition.
        agent.aiLayers = .init(targetModel: nil, ancestors: [.init(agentId: "base", model: "luna"), .init(agentId: "exec", model: nil)])
        #expect(AgentDefaults.effectiveModel(defaults, agentId: "child", agent: agent, bases: [:], defaultModel: "x:y") == "anthropic:claude-haiku-5-5")
        agent.aiLayers = .init(targetModel: nil, ancestors: [.init(agentId: "other", model: "luna")])
        #expect(AgentDefaults.effectiveModel(defaults, agentId: "child", agent: agent, bases: [:], defaultModel: "x:y") == "openai:gpt-6-luna")
        agent.aiLayers = .init(targetModel: nil, ancestors: [])
        #expect(AgentDefaults.effectiveModel(defaults, agentId: "child", agent: agent, bases: [:], defaultModel: "x:y") == "x:y")
        #expect(AgentDefaults.effectiveModel(["child": ["modelString": "zai:glm-5.3-flash"]], agentId: "child", agent: agent, bases: [:],
                                             defaultModel: "x:y") == "zai:glm-5.3-flash")
        // A deferred sub-agent model allows Pro but never Cyber.
        let deferred = AgentDefaults.reasoningModes(model: nil, routing: routing())
        #expect(deferred.pro && !deferred.cyber)
    }
}
