import Testing
@testable import Xum

/// The composer's selection, ported from workspaceAiSettingsSync.ts resolveWorkspaceAiSelection
/// and resolveAutoRouting with workspaceModeAi.ts resolveConfiguredAiDefaults: the workspace's
/// saved bucket for the agent, then the agent's Settings defaults (its entry, then its declared
/// bases), then the project's defaults, then the global thinking level.
@MainActor
struct ComposerDefaultsTests {
    private static let config: JSONValue = [
        "agentAiDefaults": [
            "plan": ["modelString": "openai:gpt-6.2-sol"],
            "review": ["thinkingLevel": "low"],
            "base": ["modelString": "anthropic:claude-haiku-5-5", "thinkingLevel": "xhigh", "reasoningMode": "pro"],
            "auto": ["modelString": "anthropic:claude-haiku-5-5", "autoModelRouting": true, "autoThinkingLevel": true],
            "exec": ["reasoningMode": "pro"],
        ],
        "userPreferences": ["ai": [
            "globalDefaults": ["thinkingLevel": "high"],
            "projectDefaults": ["/p": ["model": "anthropic:claude-sonnet-5-5", "thinkingLevel": "off"]],
        ]],
    ]

    private func sel(_ agent: String, _ project: String? = nil, bases: [String: String] = [:], saved: JSONValue? = nil) -> AgentDefaults.Selection {
        AgentDefaults.selection(Self.config, agentId: agent, projectPath: project, bases: bases, saved: saved)
    }

    @Test func agentDefaultsThenProjectThenGlobal() {
        #expect(sel("plan").model == "openai:gpt-6.2-sol")
        #expect(sel("plan").thinking == .high)
        #expect(sel("exec", "/p").model == "anthropic:claude-sonnet-5-5")
        #expect(sel("exec", "/p").thinking == .off)
        let derived = sel("review", "/p", bases: ["review": "base"])
        #expect(derived.model == "anthropic:claude-haiku-5-5")
        #expect(derived.thinking == .low)
        #expect(derived.reasoningMode == "pro")
        let none = AgentDefaults.selection(nil, agentId: "exec", projectPath: "/p", bases: [:], saved: nil)
        #expect(none == AgentDefaults.Selection())
    }

    @Test func aBaseCycleEnds() {
        let d = sel("a", bases: ["a": "b", "b": "a"])
        #expect(d.model == nil)
        #expect(d.thinking == .high)
    }

    /// Auto keeps its concrete model as the fallback; the nearest layer that decides wins.
    @Test func configuredAutoAndTheImplicitBasesReasoning() {
        let auto = sel("auto")
        #expect(auto.model == "anthropic:claude-haiku-5-5")
        #expect(auto.autoModel && auto.autoThinking)
        #expect(sel("child", bases: ["child": "auto"]).autoModel)
        // A closer concrete model decides the model dimension; thinking still inherits Auto.
        let closer = AgentDefaults.selection(["agentAiDefaults": ["child": ["modelString": "openai:gpt-6.2-sol"],
                                                                  "auto": ["autoModelRouting": true, "autoThinkingLevel": true]]],
                                             agentId: "child", projectPath: nil, bases: ["child": "auto"], saved: nil)
        #expect(!closer.autoModel && closer.autoThinking)
        // The implicit Exec base gives reasoning only.
        let custom = sel("custom")
        #expect(custom.reasoningMode == "pro" && custom.model == nil)
        #expect(sel("plan").reasoningMode == "standard")
    }

    /// A saved bucket owns every field it has, and owns Auto and the reasoning mode outright.
    @Test func theSavedBucketWins() {
        let saved: JSONValue = ["model": "openai:gpt-6-luna", "thinkingLevel": "max", "serviceTier": "priority"]
        let s = sel("auto", saved: saved)
        #expect(s.model == "openai:gpt-6-luna" && s.thinking == .max && s.serviceTier == "priority")
        #expect(!s.autoModel && !s.autoThinking)
        #expect(sel("exec", saved: saved).reasoningMode == "standard")
        let savedAuto = sel("exec", saved: ["model": "openai:gpt-6-luna", "autoModelRouting": true, "reasoningMode": "pro"])
        #expect(savedAuto.autoModel && !savedAuto.autoThinking && savedAuto.reasoningMode == "pro")
    }

    /// A chat without its own speed starts at its agent's chat speed (its own entry, then its
    /// declared bases, never the implicit Exec base); the delegated speed never reaches a chat.
    @Test func aChatStartsAtItsAgentsChatSpeed() {
        let config: JSONValue = ["agentAiDefaults": ["exec": ["chatServiceTier": "priority", "serviceTier": "ultrafast"],
                                                     "bad": ["chatServiceTier": "warp"]]]
        func tier(_ agent: String, bases: [String: String] = [:], saved: JSONValue? = nil) -> String? {
            AgentDefaults.selection(config, agentId: agent, projectPath: nil, bases: bases, saved: saved).serviceTier
        }
        #expect(tier("exec") == "priority")
        #expect(tier("review", bases: ["review": "exec"]) == "priority")
        #expect(tier("custom") == nil)
        #expect(tier("bad") == nil)
        // A saved bucket's speed wins; one without a speed still inherits.
        #expect(tier("exec", saved: ["serviceTier": "default"]) == "default")
        #expect(tier("exec", saved: ["model": "openai:gpt-6-luna"]) == "priority")
    }

    /// buildSendMessageOptions: Auto flags only when on, and only while the experiment is on.
    @Test func sendOptions() {
        var s = AgentDefaults.Selection(reasoningMode: "pro", serviceTier: "priority", autoModel: true)
        #expect(s.sendOptions(autoRouting: true) == ["reasoningMode": "pro", "serviceTier": "priority", "autoModelRouting": true])
        #expect(s.sendOptions(autoRouting: false) == ["reasoningMode": "pro", "serviceTier": "priority"])
        s = AgentDefaults.Selection()
        #expect(s.sendOptions(autoRouting: true) == ["reasoningMode": "standard"])
    }
}
