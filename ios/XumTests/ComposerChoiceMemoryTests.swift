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

    /// A speed-only pick (same model and thinking as saved) stays until the saved settings show
    /// the tier it carried: retiring it at the send would let a failed send revert the tier.
    @Test func aSpeedOnlyPickStaysUntilTheSavedSettingsShowTheTier() {
        let (agent, byAgent) = saved("plan", "m", "high")
        ComposerChoiceMemory.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        var sentPick = ComposerChoiceMemory.picks[ws]
        sentPick?.selection.serviceTier = "priority"
        sentPick?.tierPicked = true
        ComposerChoiceMemory.picks[ws] = sentPick
        ComposerChoiceMemory.markSent(ws, pick: sentPick, model: "m", thinking: .high,
                                      agentId: agent, aiSettingsByAgent: byAgent)
        // The saved settings match on model and thinking only: the speed-only pick stays.
        #expect(!ComposerChoiceMemory.retireIfSaved(ws, agentId: agent, aiSettingsByAgent: byAgent))
        #expect(ComposerChoiceMemory.picks[ws]?.selection.serviceTier == "priority")
        #expect(ComposerChoiceMemory.picks[ws]?.tierPicked == true)

        // Once the send's tier is saved, the pick is no longer the composer's value.
        let shown = (agent, ["plan": ["model": .string("m"), "thinkingLevel": .string("high"),
                                      "serviceTier": .string("priority")]] as JSONValue?)
        #expect(ComposerChoiceMemory.retireIfSaved(ws, agentId: shown.0, aiSettingsByAgent: shown.1))
        #expect(ComposerChoiceMemory.picks[ws] == nil)
    }

    /// A re-pick whose tier the saved settings already show retires at the send: whatever the
    /// send must still carry about it (aiSelectionIntent) has to be captured before markSent.
    @Test func aRepickedSavedTierRetiresAtTheSend() {
        let (agent, _) = saved("plan", "m", "high")
        let byAgent = ["plan": ["model": .string("m"), "thinkingLevel": .string("high"),
                                "serviceTier": .string("priority")]] as JSONValue?
        ComposerChoiceMemory.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        var repick = ComposerChoiceMemory.picks[ws]
        repick?.selection.serviceTier = "priority"
        repick?.tierPicked = true
        ComposerChoiceMemory.picks[ws] = repick
        ComposerChoiceMemory.markSent(ws, pick: repick, model: "m", thinking: .high,
                                      agentId: agent, aiSettingsByAgent: byAgent)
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
