import Testing
@testable import Xum

/// aiSelectionIntent.ts: an unsent pick stays the composer's value; a sent one retires once the
/// workspace's saved settings show it or change after the send (consumeAiSelectionIntent's
/// savedChanged), so a newer choice made elsewhere is not overwritten.
@MainActor
struct ComposerChoiceMemoryTests {
    private let ws = "ws-memory-test"
    private func saved(_ agent: String, _ model: String, _ thinking: String) -> (String?, JSONValue?) {
        (agent, [agent: ["model": .string(model), "thinkingLevel": .string(thinking)]])
    }

    @Test func anUnsentPickStaysEvenWhenItEqualsTheSavedSettings() {
        ComposerChoiceMemory.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        let (agent, byAgent) = saved("plan", "m", "high")
        #expect(!ComposerChoiceMemory.retireIfSaved(ws, agentId: agent, aiSettingsByAgent: byAgent))
        #expect(ComposerChoiceMemory.picks[ws] != nil)
        ComposerChoiceMemory.picks[ws] = nil
    }

    @Test func aSentPickRetiresOnceTheSavedSettingsChange() {
        let (oldAgent, old) = saved("exec", "m", "low")
        ComposerChoiceMemory.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        ComposerChoiceMemory.markSent(ws, pick: ComposerChoiceMemory.picks[ws], model: "m", thinking: .high,
                                      agentId: oldAgent, aiSettingsByAgent: old)
        // Until the saved settings change, the pick is the composer's value.
        #expect(!ComposerChoiceMemory.retireIfSaved(ws, agentId: oldAgent, aiSettingsByAgent: old))
        // The desktop saved other settings after the phone's send: they apply again.
        let (agent, byAgent) = saved("exec", "desktop", "max")
        #expect(ComposerChoiceMemory.retireIfSaved(ws, agentId: agent, aiSettingsByAgent: byAgent))
        #expect(ComposerChoiceMemory.picks[ws] == nil)
    }

    @Test func aPickMadeAfterTheSendIsNotMarkedSentAndAMatchingSendRetiresAtOnce() {
        let (oldAgent, old) = saved("exec", "m", "low")
        ComposerChoiceMemory.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        let sentPick = ComposerChoiceMemory.picks[ws]
        ComposerChoiceMemory.picks[ws] = .init(agent: "plan", model: "other", thinking: .high)
        ComposerChoiceMemory.markSent(ws, pick: sentPick, model: "m", thinking: .high, agentId: oldAgent, aiSettingsByAgent: old)
        let (agent, byAgent) = saved("plan", "m", "high")
        #expect(!ComposerChoiceMemory.retireIfSaved(ws, agentId: agent, aiSettingsByAgent: byAgent))
        #expect(ComposerChoiceMemory.picks[ws]?.model == "other")

        // A sent pick the saved settings already show retires at once.
        ComposerChoiceMemory.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        ComposerChoiceMemory.markSent(ws, pick: ComposerChoiceMemory.picks[ws], model: "m", thinking: .high,
                                      agentId: agent, aiSettingsByAgent: byAgent)
        #expect(ComposerChoiceMemory.picks[ws] == nil)
    }
}
