import Testing
@testable import Xum

/// The composer's model and thinking under the workspace's saved picks, ported from
/// workspaceAiSettingsSync.ts resolveWorkspaceAiSelection: the agent's Settings defaults (its own
/// entry, then its declared bases), then the project's defaults, then the global thinking level.
@MainActor
struct ComposerDefaultsTests {
    private static let config: JSONValue = [
        "agentAiDefaults": [
            "plan": ["modelString": "openai:gpt-6.2-sol"],
            "review": ["thinkingLevel": "low"],
            "base": ["modelString": "anthropic:claude-haiku-5-5", "thinkingLevel": "xhigh"],
        ],
        "userPreferences": ["ai": [
            "globalDefaults": ["thinkingLevel": "high"],
            "projectDefaults": ["/p": ["model": "anthropic:claude-sonnet-5-5", "thinkingLevel": "off"]],
        ]],
    ]

    @Test func agentDefaultsThenProjectThenGlobal() {
        let plan = AgentDefaults.composerDefaults(Self.config, agentId: "plan", projectPath: nil, bases: [:])
        #expect(plan.model == "openai:gpt-6.2-sol")
        #expect(plan.thinking == .high)

        let inProject = AgentDefaults.composerDefaults(Self.config, agentId: "exec", projectPath: "/p", bases: [:])
        #expect(inProject.model == "anthropic:claude-sonnet-5-5")
        #expect(inProject.thinking == .off)

        let derived = AgentDefaults.composerDefaults(Self.config, agentId: "review", projectPath: "/p", bases: ["review": "base"])
        #expect(derived.model == "anthropic:claude-haiku-5-5")
        #expect(derived.thinking == .low)

        // An agent switch takes only what the agent itself sets.
        let exec = AgentDefaults.agentDefaults(Self.config, agentId: "exec", bases: [:])
        #expect(exec.model == nil && exec.thinking == nil)

        let none = AgentDefaults.composerDefaults(nil, agentId: "exec", projectPath: "/p", bases: [:])
        #expect(none.model == nil && none.thinking == nil)
    }

    @Test func aBaseCycleEnds() {
        let d = AgentDefaults.composerDefaults(Self.config, agentId: "a", projectPath: nil, bases: ["a": "b", "b": "a"])
        #expect(d.model == nil)
        #expect(d.thinking == .high)
    }
}
