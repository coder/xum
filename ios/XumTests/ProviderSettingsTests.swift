import Testing
@testable import Xum

/// Providers page rules, ported from ProvidersSection.tsx, sessionHeader.ts and customProviders.ts.
@MainActor
struct ProviderSettingsTests {
    @Test func writeAwaitsReconciliationAndDropsAnOlderRead() async throws {
        let held = HeldCalls()
        let fresh: JSONValue = ["openai": ["isEnabled": false]]
        var published: [JSONValue] = []
        let store = ServerSettingsStore(callRaw: { procedure, body in
            if procedure != ProviderCalls.getConfig.procedure { return .null }
            if held.sent.isEmpty { return try await held.call(procedure, body) }
            return fresh
        }, onProvidersLoaded: { published.append($0) })
        let model = ProvidersModel()
        let previous = Task { await model.load(store) }
        try await held.waitFor(server: "A", "providers/getConfig")
        try #require(!held.pending.isEmpty)
        let ok = await model.write(ProviderCalls.setEnabled("openai", false), store)
        #expect(ok)
        #expect(model.providers == fresh)
        try await held.answer(server: "A", "providers/getConfig", ["openai": ["isEnabled": true]])
        await previous.value
        #expect(model.providers == fresh)
        #expect(published == [fresh])
    }

    @Test func rejectedProviderEditReconcilesAndKeepsTheError() async {
        let saved: JSONValue = ["openai": ["isEnabled": true, "isConfigured": true]]
        var firstRead = true
        let store = ServerSettingsStore(callRaw: { procedure, _ in
            guard procedure == ProviderCalls.getConfig.procedure else { throw APIError.rejected("denied") }
            defer { firstRead = false }
            return firstRead ? ["openai": ["isEnabled": true]] : saved
        })
        let model = ProvidersModel()
        await model.load(store)
        let ok = await model.write(ProviderCalls.setEnabled("openai", false), provider: "openai", patch: ["isEnabled": false], store)
        #expect(!ok)
        #expect(model.providers == saved)
        #expect(model.actionError != nil)
    }

    @Test func customAndBuiltInProvidersEditDifferentFields() {
        let custom: JSONValue = ["isCustom": true, "providerType": "openai-compatible", "baseUrl": "https://x"]
        #expect(ProviderSettings.fields("mine", custom).map(\.key) == ["displayName", "apiKey", "apiKeyFile", "baseUrl", "sessionHeader"])
        #expect(ProviderSettings.fields("bedrock", nil).map(\.key).first == "region")
        #expect(ProviderSettings.fields("github-copilot", nil).isEmpty)
        #expect(ProviderSettings.fields("not-a-provider", nil).isEmpty)
    }

    @Test func nestedValuesAndEnvFallbacksReadFromTheStatusObjects() {
        let vertex: JSONValue = ["googleVertex": ["envProject": "env-proj", "keyFilenameSet": true]]
        let project = ProviderSettings.Field(key: "project", label: "Project", placeholder: "", secret: false)
        #expect(ProviderSettings.value("google-vertex", "project", vertex) == nil)
        #expect(ProviderSettings.displayValue("google-vertex", "project", vertex) == "env-proj")
        #expect(ProviderSettings.sourceNote("google-vertex", project, vertex) == "Set by env vars.")
        let keyFile = ProviderSettings.Field(key: "keyFilename", label: "", placeholder: "", secret: true)
        #expect(ProviderSettings.isSet("google-vertex", keyFile, vertex))
        #expect(ProviderSettings.displayLine("google-vertex", keyFile, vertex) == "••••••••")
    }

    @Test func aKeyFromTheEnvironmentShowsItsSourceButCannotBeCleared() {
        let info: JSONValue = ["isConfigured": true, "apiKeySet": false, "apiKeySource": "env"]
        let key = ProviderSettings.Field(key: "apiKey", label: "API Key", placeholder: "", secret: true)
        #expect(ProviderSettings.keyLinkNote("anthropic", info) == "Set by env vars.")
        // Providers with a key link show the note under the link instead of the field.
        #expect(ProviderSettings.sourceNote("anthropic", key, info) == nil)
        #expect(ProviderSettings.sourceNote("ollama", key, info) == "Set by env vars.")
        #expect(!ProviderSettings.canClear("anthropic", key, info))
        #expect(ProviderSettings.keyLinkNote("openai", ["isConfigured": true, "apiKeySet": false, "apiKeySource": "env", "codexOauthSet": true]) == nil)
    }

    @Test func sessionHeadersMustBeTokensAndNotReserved() {
        #expect(ProviderSettings.fieldError("sessionHeader", "") == nil)
        #expect(ProviderSettings.fieldError("sessionHeader", "x-session-id") == nil)
        #expect(ProviderSettings.fieldError("sessionHeader", "bad header")?.hasPrefix("Session header must be") == true)
        #expect(ProviderSettings.fieldError("sessionHeader", "Authorization")?.contains("reserved") == true)
        #expect(ProviderSettings.fieldError("sessionHeader", "Sec-Foo")?.contains("reserved") == true)
        #expect(ProviderSettings.fieldError("baseUrl", "bad header") == nil)
    }

    @Test func customProviderIdsAndBaseURLsAreValidated() {
        #expect(ProviderSettings.customProviderIdError("") != nil)
        #expect(ProviderSettings.customProviderIdError("anthropic")?.contains("built-in") == true)
        #expect(ProviderSettings.customProviderIdError("a.b")?.contains("must not contain") == true)
        #expect(ProviderSettings.customProviderIdError("Upper")?.contains("lowercase") == true)
        #expect(ProviderSettings.customProviderIdError("my-llm_2") == nil)
        #expect(ProviderSettings.customProviderBaseURLError("ftp://x") == "Custom providers require an HTTP or HTTPS base URL.")
        #expect(ProviderSettings.customProviderBaseURLError("https://x/v1?key=1")?.hasPrefix("Base URL must not contain") == true)
        #expect(ProviderSettings.customProviderBaseURLError(" https://x/v1 ") == nil)
    }

    @Test func openAIRoutesToBedrockUsingTheNamespacedCatalogID() {
        let routing = ProviderRouting(providers: ["coder": [
            "isConfigured": true,
            "discoveredProviders": [["name": "aws-west", "type": "bedrock"]],
            "canonicalRoutes": ["openai": "aws-west"],
            "discoveredModels": ["aws-west/openai.gpt-6-luna"],
        ]], config: ["routePriority": ["coder"]])
        #expect(routing.resolveEffectiveRoute("openai:gpt-6-luna") == "coder")
        #expect(routing.coderRouteGatewayModelId("openai:gpt-6-luna") == "aws-west/openai.gpt-6-luna")
        #expect(routing.coderRouteGatewayModelId("coder:openai/gpt-6-luna") == "openai/gpt-6-luna")
    }

    @Test func routePriorityShowsDirectAndGatewaysAndKeepsHiddenRoutesOnReorder() {
        let all = ["openrouter", "ollama", "direct", "coder"]
        #expect(ProviderSettings.displayedRoutePriority(all) == ["openrouter", "direct", "coder"])
        #expect(ProviderSettings.displayedRoutePriority(["openrouter"]) == ["openrouter", "direct"])
        #expect(ProviderSettings.reorderedRoutePriority(["coder", "direct", "openrouter"], all: all) == ["coder", "direct", "openrouter", "ollama"])
    }

    @Test func fieldWritesPatchTheSnapshotOptimistically() {
        #expect(ProviderSettings.patch(field: "apiKey", value: "") == ["apiKeySet": false, "apiKeySource": .null])
        #expect(ProviderSettings.patch(field: "baseUrl", value: "https://x") == ["baseUrl": "https://x", "baseUrlSource": "config", "baseUrlResolved": "https://x"])
        #expect(ProviderSettings.patch(field: "region", value: "us-east-1") == nil)
        #expect(ProviderCalls.setEnabled("openai", true) == SettingsCall("providers/setProviderConfig", ["provider": "openai", "keyPath": ["enabled"], "value": ""]))
    }
}
