import Foundation
import Testing
@testable import Xum

/// Fast/Ultrafast availability and the Agents page speed edits, ported from
/// fastModeServiceTier.test.ts and TasksSection's sub-agent speed rules.
@MainActor
struct FastModeTests {
    private static let configured: JSONValue = ["apiKeySet": true, "isEnabled": true, "isConfigured": true]

    private func routing(_ providers: JSONValue, priority: [String] = ["direct"]) -> ProviderRouting {
        ProviderRouting(providers: providers, config: ["routePriority": .array(priority.map { .string($0) })])
    }

    @Test func openaiOffersFastOnDirectAndGatewaysButUltrafastOnlyOnResponses() {
        let direct = routing(["openai": Self.configured])
        #expect(FastMode.provider("openai:gpt-6.1-sol", routing: direct) == .openai)
        #expect(FastMode.ultrafastAvailable("openai:gpt-6.1-sol", routing: direct))
        #expect(FastMode.ultrafastAvailable("openai:gpt-6.2-astra-2026-11-17", routing: direct))
        #expect(!FastMode.ultrafastAvailable("openai:gpt-6-luna", routing: direct))
        // GPT-6.3 Astra has Fast but no Ultrafast (the `astra` alias points at it).
        #expect(FastMode.provider("openai:gpt-6.3-astra", routing: direct) == .openai)
        #expect(!FastMode.ultrafastAvailable("openai:gpt-6.3-astra", routing: direct))
        let chat = routing(["openai": Self.configured.mergePatched(with: ["wireFormat": "chatCompletions"])])
        #expect(FastMode.provider("openai:gpt-6.1-sol", routing: chat) == .openai)
        #expect(!FastMode.ultrafastAvailable("openai:gpt-6.1-sol", routing: chat))
        for gateway in ["openrouter", "github-copilot"] {
            let r = routing(["openai": Self.configured, gateway: Self.configured], priority: [gateway, "direct"])
            #expect(FastMode.provider("openai:gpt-6.1-sol", routing: r) == .openai, "\(gateway)")
            #expect(!FastMode.ultrafastAvailable("openai:gpt-6.1-sol", routing: r), "\(gateway)")
        }
        // A config without the shared preference's write target hides Fast.
        #expect(FastMode.provider("openai:gpt-6.1-sol", routing: routing(["anthropic": Self.configured])) == nil)
    }

    @Test func coderUsesTheInstanceTypeForTheTier() {
        func r(_ type: String?) -> ProviderRouting {
            routing(["openai": ["apiKeySet": false, "isEnabled": true, "isConfigured": false],
                     "coder": ["apiKeySet": false, "isEnabled": true, "isConfigured": true,
                               "discoveredProviders": type.map { t -> JSONValue in [["name": "prod", "type": .string(t)]] } ?? [],
                               "models": [["id": "prod/gpt-6.1-sol", "mappedToModel": "openai:gpt-6.1-sol"]]]],
                    priority: ["coder", "direct"])
        }
        #expect(FastMode.provider("coder:prod/gpt-6.1-sol", routing: r("openai")) == .openai)
        #expect(FastMode.ultrafastAvailable("coder:prod/gpt-6.1-sol", routing: r("openai")))
        #expect(FastMode.provider("coder:prod/gpt-6.1-sol", routing: r("openai-compat")) == .openai)
        #expect(!FastMode.ultrafastAvailable("coder:prod/gpt-6.1-sol", routing: r("openai-compat")))
        for type in ["anthropic", "google", nil] {
            #expect(FastMode.provider("coder:prod/gpt-6.1-sol", routing: r(type)) == nil, "\(type ?? "unknown")")
        }
    }

    @Test func anthropicFastNeedsADocumentedModelOnAnAnthropicWire() {
        let direct = routing(["anthropic": Self.configured])
        for model in ["claude-fable-5-2", "claude-mythos-5-2", "claude-opus-5-5", "claude-opus-5"] {
            #expect(FastMode.provider("anthropic:\(model)", routing: direct) == .anthropic, "\(model)")
        }
        for model in ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-4-8", "claude-opus-4-7",
                      "claude-sonnet-5", "claude-fable-5-1"] {
            #expect(FastMode.provider("anthropic:\(model)", routing: direct) == nil, "\(model)")
        }
        func with(_ patch: JSONValue) -> FastMode.Provider? {
            FastMode.provider("anthropic:claude-opus-5-5", routing: routing(["anthropic": Self.configured.mergePatched(with: patch)]))
        }
        // Any Anthropic endpoint: the endpoint answers for its own Fast support.
        #expect(with(["baseUrl": "https://api.anthropic.com/v1/"]) == .anthropic)
        #expect(with(["baseUrl": "https://llm-proxy.example.com/anthropic"]) == .anthropic)
        #expect(with(["baseUrlResolved": "https://dogfood.example/api/v2/ai-gateway/claude"]) == .anthropic)
        #expect(with(["disableBetaFeatures": true]) == nil)
        let viaOpenRouter = routing(["anthropic": Self.configured, "openrouter": Self.configured], priority: ["openrouter", "direct"])
        #expect(FastMode.provider("anthropic:claude-opus-5-5", routing: viaOpenRouter) == nil)
        #expect(!FastMode.ultrafastAvailable("anthropic:claude-opus-5-5", routing: direct))
    }

    @Test func anthropicFastFollowsTheAnthropicWireOnCustomProvidersAndCoder() {
        let custom = routing(["anthropic": Self.configured,
                              "team-claude": Self.configured.mergePatched(with: ["providerType": "anthropic-messages"]),
                              "team-compat": Self.configured.mergePatched(with: ["providerType": "openai-compatible"])])
        #expect(FastMode.provider("team-claude:claude-opus-5-5", routing: custom) == .anthropic)
        #expect(FastMode.provider("team-claude:claude-haiku-4-5", routing: custom) == nil)
        #expect(FastMode.provider("team-compat:claude-opus-5-5", routing: custom) == nil)
        func coder(_ type: String) -> FastMode.Provider? {
            FastMode.provider("coder:claude/claude-opus-5-5", routing: routing(
                ["anthropic": Self.configured,
                 "coder": ["apiKeySet": false, "isEnabled": true, "isConfigured": true,
                           "discoveredProviders": [["name": "claude", "type": .string(type)]]]],
                priority: ["coder", "direct"]))
        }
        // A bedrock-typed instance speaks the Anthropic wire too; its upstream answers for Fast.
        #expect(coder("anthropic") == .anthropic)
        #expect(coder("bedrock") == .anthropic)
        #expect(coder("openai-compat") == nil)
    }

    @Test func xaiFastIsDirectOnlyForFrontierGrok() {
        #expect(FastMode.provider("xai:grok-4.7", routing: routing(["xai": Self.configured])) == .xai)
        #expect(FastMode.provider("xai:grok-code-fast-1", routing: routing(["xai": Self.configured])) == nil)
        let viaOpenRouter = routing(["xai": Self.configured, "openrouter": Self.configured], priority: ["openrouter", "direct"])
        #expect(FastMode.provider("xai:grok-4.7", routing: viaOpenRouter) == nil)
    }

    /// The composer's speed toggle (ThinkingSelector.tsx's Fast and Ultrafast rows): the shown
    /// tier falls back to the provider's own preference until the chat picks one.
    @Test func chatSpeedFallsBackToTheProviderPreference() {
        // resolveChatServiceTier: the chat's own pick wins; a provider default fills the rest.
        #expect(FastMode.shownTier("ultrafast", provider: .openai, providers: ["openai": ["serviceTier": "priority"]]) == "ultrafast")
        #expect(FastMode.shownTier(nil, provider: .openai, providers: ["openai": ["serviceTier": "ultrafast"]]) == "ultrafast")
        // Anthropic has no provider default: its provider-wide speed is no longer read.
        #expect(FastMode.shownTier(nil, provider: .anthropic, providers: ["anthropic": ["speed": "fast"]]) == nil)
        // Every other provider inherits its own shared tier preference, xAI's included.
        #expect(FastMode.shownTier(nil, provider: .xai, providers: ["xai": ["serviceTier": "priority"]]) == "priority")
        #expect(FastMode.shownTier("default", provider: .openai, providers: ["openai": ["serviceTier": "ultrafast"]]) == "default")
    }

    /// toggleServiceTier: tapping the shown tier again turns speed off, and must not re-inherit
    /// a premium provider default.
    @Test func chatSpeedToggleTurnsTheShownTierOff() {
        #expect(FastMode.toggledTier(from: "priority", target: "priority") == "default")
        #expect(FastMode.toggledTier(from: "ultrafast", target: "ultrafast") == "default")
        #expect(FastMode.toggledTier(from: "ultrafast", target: "priority") == "priority")
        #expect(FastMode.toggledTier(from: "priority", target: "ultrafast") == "ultrafast")
        // An inherited provider default toggles off the same way.
        #expect(FastMode.toggledTier(from: nil, target: "priority") == "priority")
    }

    /// The composer's speed props ChatView and NewChatView share: the route decides the rows and
    /// Ultrafast, the shown tier fills the chat's pick with the provider's preference.
    @Test func speedRowsWireThePopoverFromTheRouteAndTheChatTier() {
        func rows(_ providers: JSONValue, chatTier: String?) -> FastMode.SpeedRows {
            FastMode.SpeedRows(providers: providers, serverConfig: ["routePriority": .array(["direct"].map { .string($0) })],
                               modelId: "openai:gpt-6.1-sol", chatTier: chatTier)
        }
        let openai = rows(["openai": Self.configured], chatTier: nil)
        #expect(openai.provider == .openai)
        #expect(openai.ultrafast)
        #expect(openai.shownTier == nil)
        // The chat's own pick wins; a chat with no pick inherits the provider's preference.
        #expect(rows(["openai": Self.configured], chatTier: "ultrafast").shownTier == "ultrafast")
        #expect(rows(["openai": Self.configured.mergePatched(with: ["serviceTier": "priority"])], chatTier: nil).shownTier == "priority")
        // A route without speed hides the rows entirely.
        let anthropicOnly = FastMode.SpeedRows(providers: ["anthropic": Self.configured], serverConfig: ["routePriority": .array(["direct"].map { .string($0) })],
                                               modelId: "openai:gpt-6.1-sol", chatTier: "priority")
        #expect(anthropicOnly.provider == nil && !anthropicOnly.ultrafast && anthropicOnly.shownTier == nil)
        // Ultrafast on a chatCompletions wire: Fast rows stay, the Ultrafast row does not.
        let chat = rows(["openai": Self.configured.mergePatched(with: ["wireFormat": "chatCompletions"])], chatTier: nil)
        #expect(chat.provider == .openai && !chat.ultrafast)
    }

    /// chatCommands.ts speed-mode-toggle: a route without the speed refuses with the web's toast,
    /// otherwise the command toggles the shown tier like the row does.
    @Test func slashSpeedTogglesTheShownTierOrRefusesTheRoute() {
        func rows(_ openai: JSONValue = Self.configured, chatTier: String? = nil) -> FastMode.SpeedRows {
            FastMode.SpeedRows(providers: ["openai": openai], serverConfig: ["routePriority": .array([.string("direct")])],
                               modelId: "openai:gpt-6.1-sol", chatTier: chatTier)
        }
        let model = "openai:gpt-6.1-sol"
        #expect(rows().slashToggle(ultrafast: false, model: model) == .apply(tier: "priority", notice: "Fast mode enabled"))
        #expect(rows(chatTier: "priority").slashToggle(ultrafast: false, model: model) == .apply(tier: "default", notice: "Fast mode disabled"))
        // An inherited provider default is the shown tier, so the command turns it off for this chat.
        #expect(rows(Self.configured.mergePatched(with: ["serviceTier": "priority"])).slashToggle(ultrafast: false, model: model)
            == .apply(tier: "default", notice: "Fast mode disabled"))
        #expect(rows(chatTier: "priority").slashToggle(ultrafast: true, model: model) == .apply(tier: "ultrafast", notice: "Ultrafast mode enabled"))
        let chatWire = rows(Self.configured.mergePatched(with: ["wireFormat": "chatCompletions"]))
        #expect(chatWire.slashToggle(ultrafast: true, model: model)
            == .refuse("Ultrafast mode is not available for openai:gpt-6.1-sol on its current provider route and wire format."))
        #expect(chatWire.slashToggle(ultrafast: false, model: model) == .apply(tier: "priority", notice: "Fast mode enabled"))
        let none = FastMode.SpeedRows(providers: ["anthropic": Self.configured], serverConfig: ["routePriority": .array([.string("direct")])],
                                      modelId: model, chatTier: "priority")
        #expect(none.slashToggle(ultrafast: false, model: model)
            == .refuse("Fast mode is not available for openai:gpt-6.1-sol on its current provider route and wire format."))
    }

    /// setWorkspaceServiceTier: a speed change while a turn runs nudges the active turn.
    @Test func chatSpeedChangeWhileATurnRunsNudgesIt() async {
        let server = FakeServer()
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.setActiveTurnServiceTier("ultrafast")
        for _ in 0..<20 { await Task.yield() }
        #expect(server.procedures() == ["workspace/setActiveTurnServiceTier"])
        #expect(server.bodies("workspace/setActiveTurnServiceTier").first?["workspaceId"]?.string == "ws")
        #expect(server.bodies("workspace/setActiveTurnServiceTier").first?["serviceTier"]?.string == "ultrafast")
    }

    /// A failed nudge does not surface and does not discard the next-send pick (best effort).
    @Test func chatSpeedNudgeFailureStaysQuiet() async {
        let server = FakeServer()
        server.failures["workspace/setActiveTurnServiceTier"] = APIError.http(500, "no")
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { try await server.call($0, $1) })
        s.setActiveTurnServiceTier("priority")
        for _ in 0..<20 { await Task.yield() }
        #expect(server.procedures() == ["workspace/setActiveTurnServiceTier"])
    }

    @Test func settingsCardsOfferSpeedOnlyWhereItIsSent() {
        // A deferred model (Exec sub-agent card without a model) offers Fast but not Ultrafast.
        #expect(AgentDefaultsDetailView.ultrafastOffer(model: nil, routing: routing(["openai": Self.configured])) == false)
        #expect(AgentDefaultsDetailView.ultrafastOffer(model: "openai:gpt-6.1-sol", routing: routing(["openai": Self.configured])) == true)
        #expect(AgentDefaultsDetailView.ultrafastOffer(model: "google:gemini-4-neon", routing: routing(["openai": Self.configured])) == nil)
        #expect(AgentDefaultsDetailView.ultrafastOffer(model: "openai:gpt-6.1-sol", routing: ProviderRouting(providers: nil, config: nil)) == nil)
    }

    @Test func aSpeedEqualToTheInheritedOneStaysSparse() {
        let bases = ["explore": "exec"]
        var d: JSONValue = ["exec": ["subagent": ["serviceTier": "priority"]]]
        let inherited = AgentDefaults.inheritedSpeed(d, "explore", field: "serviceTier", bases: bases)
        #expect(inherited == "priority")
        #expect(AgentDefaults.speedSelection(AgentDefaults.entry(d, "explore")["serviceTier"]?.string ?? inherited, ultrafast: false) == "priority")
        // Off under a Fast base saves Standard; Fast again clears the field.
        d = AgentDefaults.setSpeed(d, "explore", field: "serviceTier", "default", inherited: inherited)
        #expect(d["explore"]?["serviceTier"]?.string == "default")
        d = AgentDefaults.setSpeed(d, "explore", field: "serviceTier", "priority", inherited: inherited)
        #expect(d["explore"] == nil)
        // Without a base speed, Standard is the inherited value; a cycle ends the walk.
        #expect(AgentDefaults.inheritedSpeed(["a": ["enabled": true]], "a", field: "serviceTier", bases: ["a": "b", "b": "a"]) == nil)
        #expect(AgentDefaults.setSpeed(nil, "explore", field: "serviceTier", "default", inherited: nil)["explore"] == nil)
        // An Ultrafast pick the model cannot send reads as Standard.
        #expect(AgentDefaults.speedSelection("ultrafast", ultrafast: false) == "default")
    }

    @Test func theExecSubagentSpeedClearsOnOffAndWithItsReasoning() {
        var d = AgentDefaults.setSubagentServiceTier(nil, "ultrafast")
        #expect(d["exec"]?["subagent"]?["serviceTier"]?.string == "ultrafast")
        #expect(AgentDefaults.setSubagentServiceTier(d, "default")["exec"] == nil)
        d = AgentDefaults.setSubagent(d, "exec", field: "thinkingLevel", "high")
        d = AgentDefaults.setSubagent(d, "exec", field: "thinkingLevel", AgentDefaults.inherit)
        #expect(d["exec"] == nil)
        let entry = AgentDefaults.setSpeed(["explore": ["thinkingLevel": "high"]], "explore", field: "serviceTier", "priority", inherited: nil)
        #expect(AgentDefaults.setThinking(entry, "explore", AgentDefaults.inherit)["explore"] == nil)
    }

    /// A UI agent's card sets its chats' speed, which a sub-agent based on it never inherits.
    @Test func aUIAgentCardSetsItsChatSpeedOnly() {
        var exec = AgentDescriptor(id: "exec", name: "Exec")
        exec.subagentRunnable = true
        var explore = AgentDescriptor(id: "explore", name: "Explore", uiSelectable: false)
        explore.subagentRunnable = true
        #expect(AgentDefaults.speedField(exec) == "chatServiceTier")
        #expect(AgentDefaults.speedField(explore) == "serviceTier")
        #expect(AgentDefaults.speedField(AgentDescriptor(id: "compact", name: "Compact", uiSelectable: false)) == nil)

        let bases = ["explore": "exec", "review": "exec"]
        var d = AgentDefaults.setSpeed(nil, "exec", field: "chatServiceTier", "priority", inherited: nil)
        #expect(d["exec"]?["chatServiceTier"]?.string == "priority" && d["exec"]?["serviceTier"] == nil)
        #expect(AgentDefaults.inheritedSpeed(d, "explore", field: "serviceTier", bases: bases) == nil)
        #expect(AgentDefaults.inheritedSpeed(d, "review", field: "chatServiceTier", bases: bases) == "priority")
        // Inherit on the reasoning resets the chat speed with it.
        d = AgentDefaults.setThinking(d, "exec", "high")
        #expect(AgentDefaults.setThinking(d, "exec", AgentDefaults.inherit)["exec"] == nil)
    }
}
