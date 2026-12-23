import Testing
@testable import Xum

/// Settings > Models rules, ported from ModelsSection.tsx, useMinThinkingLevels.ts,
/// useRouting.ts, ProviderOptionsContext.tsx, modelFallbacks.ts and autoModelRouting.ts.
@MainActor
struct ModelSettingsTests {
    private static let configured: JSONValue = ["isConfigured": true, "isEnabled": true]
    private static let providers: JSONValue = [
        "anthropic": configured,
        "openrouter": configured,
        "ollama": ["isConfigured": true, "models": ["llama3", ["id": "qwen", "contextWindowTokens": 32000, "mappedToModel": "anthropic:claude-opus-5-5"]]],
    ]

    @Test func addRefusesDuplicatesSpacesAndKeysPastTheStoredLimit() {
        #expect(ModelSettings.typedAddError(Self.providers, "ollama", "llama3") == "Model \"llama3\" already exists for this provider")
        #expect(ModelSettings.typedAddError(Self.providers, "ollama", "two words") == "Model IDs can't contain spaces")
        #expect(ModelSettings.typedAddError(Self.providers, "ollama", "mistral") == nil)
        // JSON of "ollama:<id>" may be 128 chars: 2 quotes + 7 + 119.
        #expect(ModelSettings.lengthError("ollama", String(repeating: "a", count: 119)) == nil)
        #expect(ModelSettings.lengthError("ollama", String(repeating: "a", count: 120)) == "Model IDs for ollama can be at most 119 characters")
        #expect(ModelSettings.lengthError("ollama", String(repeating: "\"", count: 60))
            == "Model IDs for ollama can be at most 119 characters (quotes and backslashes count twice)")
    }

    @Test func savingAnEditReplacesTheEntryInPlaceAndValidatesFirst() {
        let renamed = ModelSettings.savingEdit(Self.providers, provider: "ollama", originalId: "llama3", newId: " llama4 ",
                                               context: "8192", mappedTo: "")
        #expect(renamed == .success([["id": "llama4", "contextWindowTokens": 8192],
                                     ["id": "qwen", "contextWindowTokens": 32000, "mappedToModel": "anthropic:claude-opus-5-5"]]))
        let cleared = ModelSettings.savingEdit(Self.providers, provider: "ollama", originalId: "qwen", newId: "qwen", context: "", mappedTo: " ")
        #expect(cleared == .success(["llama3", "qwen"]))
        #expect(ModelSettings.savingEdit(Self.providers, provider: "ollama", originalId: "qwen", newId: "llama3", context: "", mappedTo: "")
            == .failure(.init("Model \"llama3\" already exists for this provider")))
        #expect(ModelSettings.savingEdit(Self.providers, provider: "ollama", originalId: "qwen", newId: "qwen", context: "1.5", mappedTo: "")
            == .failure(.init("Context window must be a positive integer")))
        #expect(ModelSettings.savingEdit(Self.providers, provider: "ollama", originalId: "qwen", newId: "", context: "", mappedTo: "")
            == .failure(.init("Model ID cannot be empty")))
        let gone = ModelSettings.savingEdit(Self.providers, provider: "ollama", originalId: "removed", newId: "new", context: "", mappedTo: "")
        #expect(gone == .success(["llama3", ["id": "qwen", "contextWindowTokens": 32000, "mappedToModel": "anthropic:claude-opus-5-5"], "new"]))
    }

    @Test func filterMatchesEveryTokenAgainstIdsProviderNamesAndAliases() {
        let opus = ModelSettings.builtInRows().first { $0.fullId == "anthropic:claude-opus-5-6" }!
        #expect(ModelSettings.matches("opus", opus, nil))
        #expect(ModelSettings.matches("ANTHROPIC 5-6", opus, nil))
        #expect(!ModelSettings.matches("opus gpt", opus, nil))
        let kimi = ModelSettings.builtInRows().first { $0.fullId == "moonshotai:kimi-k3" }!
        #expect(ModelSettings.matches("k3", kimi, nil))
    }

    @Test func customPagesClampToTheLastPage() {
        let rows = (0..<30).map { ModelSettings.Row(provider: "ollama", modelId: "m\($0)", isCustom: true) }
        let last = ModelSettings.page(rows, 7)
        #expect(last.index == 1 && last.count == 2 && last.rows.count == 5)
        #expect(ModelSettings.page([], 3).index == 0)
    }

    @Test func minThinkingKeepsTheMapSparseAndShowsTheEffectiveFloor() {
        let opus = "anthropic:claude-opus-5-5"
        #expect(ModelSettings.minFloor(opus, [:], nil) == .medium)
        #expect(ModelSettings.settingMinThinking(["x:y": "high"], opus, .medium, nil) == ["x:y": "high"])
        #expect(ModelSettings.settingMinThinking([opus: "high"], opus, nil, nil) == [:])
        let raised = ModelSettings.settingMinThinking([:], opus, .high, nil)
        #expect(raised == [opus: "high"])
        #expect(ModelSettings.minFloor(opus, raised, nil) == .high)
        // A "Treat as" target supplies the capability of a custom row.
        #expect(ModelSettings.minThinkingLevels("ollama:qwen", Self.providers) != nil)
        #expect(ModelSettings.minThinkingLevels("ollama:llama3", Self.providers) == nil)
    }

    @Test func routeChoiceSaysWhetherAnOverridePickedIt() {
        let opus = "anthropic:claude-opus-5-5"
        let overridden = ProviderRouting(providers: Self.providers, config: ["routePriority": ["direct"], "routeOverrides": [opus: "openrouter"]])
        #expect(ModelSettings.resolveRoute(opus, overridden) == .init(route: "openrouter", isAuto: false, displayName: "OpenRouter"))
        #expect(ModelSettings.resolveAutoRoute(opus, overridden).route == "direct")
        let pinned = ProviderRouting(providers: Self.providers, config: ["routePriority": ["openrouter", "direct"], "routeOverrides": [opus: "direct"]])
        #expect(ModelSettings.resolveRoute(opus, pinned) == .init(route: "direct", isAuto: false, displayName: "Direct"))
        #expect(ModelSettings.settingOverride([opus: "openrouter"], opus, nil) == [:])
        #expect(!ModelSettings.allowsRouteOverride("openrouter:anthropic/claude-opus-5-5"))
    }

    @Test func oneMillionContextOnlyForBetaModelsAndTheTogglePrefersTheList() {
        #expect(ModelSettings.supports1MContext("anthropic:claude-sonnet-4-5", nil))
        #expect(ModelSettings.supports1MContext("anthropic:claude-sonnet-4-5-20250929", nil))
        #expect(!ModelSettings.supports1MContext("anthropic:claude-opus-5-5", nil))
        #expect(!ModelSettings.supports1MContext("openai:gpt-6.2-sol", nil))
        let sonnet = "anthropic:claude-sonnet-4-5"
        let legacy: JSONValue = ["ai": ["providerOptions": ["anthropic": ["use1MContext": true]]]]
        #expect(ModelSettings.has1MContext(legacy, sonnet, nil))
        #expect(ModelSettings.toggling1MContext(legacy, sonnet, nil) == ["use1MContext": false, "use1MContextModels": []])
        #expect(ModelSettings.toggling1MContext(.object([:]), sonnet, nil) == ["use1MContext": false, "use1MContextModels": [.string(sonnet)]])
    }

    /// The Settings 1M switch reaches the server only through each send's options (sendOptions.ts).
    @Test func sendsCarryTheSavedProviderOptions() {
        #expect(ModelSettings.sendProviderOptions(.object([:])) == nil)
        let legacy: JSONValue = ["ai": ["providerOptions": ["anthropic": ["use1MContext": true], "google": ["x": 1]]]]
        // No built-in takes the beta today, so the legacy switch goes out as saved (migrateGlobalToPerModel).
        #expect(ModelSettings.sendProviderOptions(legacy) == legacy["ai"]?["providerOptions"])

        let opts: JSONValue = ["anthropic": ["use1MContextModels": ["anthropic:claude-sonnet-4-5"]]]
        let body: JSONValue = ["workspaceId": "w", "message": "hi", "options": ["model": "m"]]
        let sent = APIClient.withProviderOptions("workspace/sendMessage", body, opts)
        #expect(sent?["options"]?["providerOptions"] == opts)
        #expect(sent?["options"]?["model"] == "m")
        #expect(APIClient.withProviderOptions("workspace/resumeStream", body, opts)?["options"]?["providerOptions"] == opts)
        let workflow: JSONValue = ["workspaceId": "w", "scriptPath": "a.js", "continuationOptions": ["model": "m"]]
        #expect(APIClient.withProviderOptions("workflows/start", workflow, opts)?["continuationOptions"]?["providerOptions"] == opts)
        #expect(APIClient.withProviderOptions("workspace/list", body, opts) == body)
        #expect(APIClient.withProviderOptions("workspace/sendMessage", body, nil) == body)
        let own: JSONValue = ["options": ["providerOptions": ["google": [:]]]]
        #expect(APIClient.withProviderOptions("workspace/sendMessage", own, opts) == own)
    }

    @Test func suggestionsDropAddedBuiltInAndAlreadyDiscoveredRows() {
        let catalog = [
            ModelSettings.CatalogEntry(id: "ollama:mistral", provider: "ollama", providerModelId: "mistral", contextWindowTokens: nil, builtIn: false),
            ModelSettings.CatalogEntry(id: "ollama:llama3", provider: "ollama", providerModelId: "llama3", contextWindowTokens: nil, builtIn: false),
            ModelSettings.CatalogEntry(id: "anthropic:claude-opus-5-5", provider: "anthropic", providerModelId: "claude-opus-5-5", contextWindowTokens: nil, builtIn: true),
            ModelSettings.CatalogEntry(id: "openai:gpt-4o", provider: "openai", providerModelId: "gpt-4o", contextWindowTokens: nil, builtIn: false),
        ]
        let s = ModelSettings.suggestions(providers: Self.providers, provider: "ollama", typed: "",
                                          discovered: ["llama3", "mistral", "phi"], catalog: catalog)
        #expect(s.discovered == ["mistral", "phi"])
        #expect(s.catalog.map(\.id) == ["openai:gpt-4o"])
        #expect(ModelSettings.suggestions(providers: Self.providers, provider: "ollama", typed: "PH", discovered: ["phi", "mistral"], catalog: []).discovered == ["phi"])
    }

    @Test func statusLineFollowsDiscoveryThenTheCatalogue() {
        func status(_ provider: String, _ d: ModelSettings.Discovery?, options: Bool = false, settled: Bool = false, query: Bool = false) -> String? {
            ModelSettings.statusMessage(provider: provider, providers: Self.providers, discovery: d, hasOptions: options,
                                        catalogSettled: settled, queryActive: query)
        }
        #expect(status("ollama", nil) == "Loading models... You can still enter a model ID.")
        #expect(status("ollama", .ok(["a"]), options: true) == nil)
        #expect(status("ollama", .unsupported) == "Suggestions unavailable. Enter a model ID manually.")
        #expect(status("ollama", .ok([])) == "No models found. Enter a model ID manually.")
        #expect(status("ollama", .ok(["a"]), settled: true, query: true) == "No matching catalogue models to add.")
        #expect(status("", nil, settled: true, query: true) == "No matching catalogue models. Choose a provider to add this ID manually.")
        #expect(status("coder", nil)?.hasPrefix("Coder model catalog not loaded.") == true)
    }

    @Test func fallbackChainsDropSelfDuplicatesAndExtrasAndKeepHandEditedFields() {
        let map: [String: JSONValue] = ["anthropic:claude-fable-5-2": ["enabled": false, "models": ["anthropic:claude-opus-5"]]]
        let next = ModelFallbackSettings.settingChain(map, "anthropic:claude-fable-5-2",
                                                      ["anthropic:claude-fable-5-2", "a:1", "a:1", "a:2", "a:3", "a:4"])
        #expect(next == ["anthropic:claude-fable-5-2": ["enabled": false, "models": ["a:1", "a:2", "a:3"]]])
        #expect(ModelFallbackSettings.settingChain(map, "anthropic:claude-fable-5-2", []) == [:])
        #expect(ModelFallbackSettings.settingChain(map, "x:y", ["x:y"]) == map)
        #expect(ModelFallbackSettings.candidates(["openrouter:anthropic/claude-opus-5-5", "anthropic:claude-opus-5-5"], nil)
            == ["anthropic:claude-opus-5-5"])
    }

    /// skillModelClasses.test.ts: the last "+" starts a level only when a level follows it.
    @Test func classValuesParseAsOneShots() {
        typealias Target = ModelClassSettings.Target
        let haiku = ModelIdentity.resolveAlias("haiku")
        #expect(ModelClassSettings.parse(" haiku+0 ") == Target(model: haiku, thinking: .index(0)))
        #expect(ModelClassSettings.parse("haiku+med") == Target(model: haiku, thinking: .level(.medium)))
        #expect(ModelClassSettings.parse("proxy:model+v2") == Target(model: "proxy:model+v2", thinking: nil))
        #expect(ModelClassSettings.parse("proxy:model+2+low") == Target(model: "proxy:model+2", thinking: .level(.low)))
        #expect(ModelClassSettings.parse("no-such-alias") == nil)
        #expect(ModelClassSettings.parse("+high") == nil)
    }

    @Test func classEditsKeepWhatThePickDidNotChange() {
        let opus = "anthropic:claude-opus-5-6"
        // A numeric level is relative to the model, so it survives any model; an alias survives a level pick.
        #expect(ModelClassSettings.pickingModel("haiku+0", opus, nil) == "\(opus)+0")
        #expect(ModelClassSettings.pickingModel("haiku+high", opus, nil) == "\(opus)+high")
        #expect(ModelClassSettings.pickingLevel("haiku+0", .low) == "haiku+low")
        #expect(ModelClassSettings.pickingLevel("haiku+0", nil) == "haiku")
        // A level the new model lacks, and the suffix of an invalid value, are dropped.
        #expect(!ModelClassSettings.levels("ollama:llama3", nil).contains(.max))
        #expect(ModelClassSettings.pickingModel("haiku+max", "ollama:llama3", nil) == "ollama:llama3")
        #expect(ModelClassSettings.pickingModel("no-such-alias+high", opus, nil) == opus)
        #expect(ModelClassSettings.pickingModel(nil, opus, nil) == opus)
    }

    /// A "Treat as" mapping decides what a numeric level means (resolveThinkingInput).
    @Test func aNumericClassLevelReadsOnTheMappedModel() {
        let target = ModelClassSettings.Target(model: "ollama:qwen", thinking: .index(9))
        let mapped = ThinkingPolicy.allowedLevels(for: "anthropic:claude-opus-5-5")
        #expect(ModelClassSettings.level(target, Self.providers) == mapped.last)
        #expect(mapped.last != ModelClassSettings.levels("ollama:qwen", nil).last)
    }

    @Test func aClassWithoutAConfiguredRouteIsNotServed() {
        let direct = ProviderRouting(providers: ["anthropic": Self.configured], config: nil)
        #expect(direct.canServe("anthropic:claude-opus-5-6"))
        #expect(!direct.canServe("openai:gpt-5.5"))
        // A configured gateway outside the priority list does not serve a direct id; its own form does.
        let gateway = ProviderRouting(providers: ["openrouter": Self.configured], config: nil)
        #expect(!gateway.canServe("openai:gpt-5.5"))
        #expect(gateway.canServe("openrouter:openai/gpt-5.5"))
        let routed = ProviderRouting(providers: ["openrouter": Self.configured], config: ["routePriority": ["direct", "openrouter"]])
        #expect(routed.canServe("openai:gpt-5.5"))
        // A send ends on the direct provider even when the priority list leaves "direct" out.
        let gatewayOnly = ProviderRouting(providers: ["anthropic": Self.configured], config: ["routePriority": ["openrouter"]])
        #expect(gatewayOnly.canServe("anthropic:claude-opus-5-6"))
        // An unconfigured Coder gateway falls back to the provider behind its model.
        #expect(direct.canServe("coder:anthropic/claude-opus-5-6"))
        #expect(!direct.canServe("coder:openai/gpt-5.5"))
    }

    @Test func autoRoutingTiersValidateAndNumberLikeTheWeb() {
        let tiers = AutoRouting.defaultTiers
        #expect(AutoRouting.textError(tiers, id: "easy", field: .label, " ") == "Label is required")
        #expect(AutoRouting.textError(tiers, id: "easy", field: .description, "") == "Description is required")
        #expect(AutoRouting.textError(tiers, id: "easy", field: .label, " hard ") == "Another tier already uses this label")
        #expect(AutoRouting.textError(tiers, id: "hard", field: .label, "Hard") == nil)
        let added = AutoRouting.addingTier(tiers)
        #expect(added.last == .init(id: "tier-5", label: "Tier 5", description: "Describe the work this tier covers"))
        #expect(AutoRouting.nextTierId(added) == "tier-6")
        let full = (0..<AutoRouting.maxTiers).reduce(tiers) { t, _ in AutoRouting.addingTier(t) }
        #expect(full.count == AutoRouting.maxTiers)
        #expect(AutoRouting.config(["autoModelRouting": ["tiers": [["id": "a", "label": "A", "description": "d"]]]]).tiers == tiers)
    }

    @Test func evaluationStatusFollowsTheTypedValue() {
        #expect(AutoRouting.statusText(typed: "xai:grok", status: nil) == "Enter provider:model using one of typesafe, openai, anthropic, google")
        #expect(AutoRouting.statusText(typed: "openai:gpt", status: ["evaluationModel": "typesafe:jev-latest", "available": true])
            == "Checking evaluation model...")
        #expect(AutoRouting.statusText(typed: "openai:gpt", status: ["evaluationModel": "openai:gpt", "available": true]) == "Ready to classify prompts")
        #expect(AutoRouting.statusText(typed: "openai:gpt", status: ["evaluationModel": "openai:gpt", "available": false, "reason": "No key"]) == "No key")
        #expect(AutoRouting.previewSummary(["tierLabel": "Hard", "confidence": .number(0.824)]) == "Hard (82% confidence) (no model mapped; the composer model would be used)")
        #expect(AutoRouting.previewProbabilities(["probabilities": ["easy": .number(0.1), "hard": .number(0.9)]]) == "hard: 90%, easy: 10%")
    }

    @Test func thinkingOptionLabelsSplitXhighFromMaxOnlyWhereTheModelDoes() {
        #expect(ThinkingPolicy.optionLabel(.xhigh, model: "openai:gpt-6.2-sol") == "XHigh")
        #expect(ThinkingPolicy.optionLabel(.max, model: "openai:gpt-6.2-sol") == "Max")
        #expect(ThinkingPolicy.optionLabel(.max, model: "openai:gpt-4o") == "XHigh")
        #expect(ThinkingPolicy.optionLabel(.xhigh, model: "anthropic:claude-opus-5-5") == "XHigh")
        #expect(ThinkingPolicy.optionLabel(.xhigh, model: "zai:glm-5.3-flash") == "Max")
    }

    @Test func requestBodiesMatchTheRoutes() {
        #expect(ModelCalls.setHidden(["a:b"]) == SettingsCall("config/updateModelPreferences", ["hiddenModels": ["a:b"]]))
        #expect(ModelCalls.setDefault("a:b") == SettingsCall("config/updateModelPreferences", ["defaultModel": "a:b"]))
        #expect(ModelCalls.searchCatalog("opus", offset: 20) == SettingsCall("providers/searchModelCatalog", ["query": "opus", "limit": 20, "offset": 20]))
        #expect(ModelCalls.setModels("ollama", ["x"]) == SettingsCall("providers/setModels", ["provider": "ollama", "models": ["x"]]))
    }
}
