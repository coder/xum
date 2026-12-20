import Testing
@testable import Xum

/// aiSelectionIntent.ts: an unsent pick stays the composer's value; a sent one retires once the
/// workspace's saved settings show it or change after the send (consumeAiSelectionIntent's
/// savedChanged), so a newer choice made elsewhere is not overwritten.
@MainActor
struct ComposerChoiceMemoryTests {
    private let ws = "ws-memory-test"
    private let choices = ComposerChoiceMemory()
    private func saved(_ agent: String, _ model: String, _ thinking: String) -> (String?, JSONValue?) {
        (agent, [agent: ["model": .string(model), "thinkingLevel": .string(thinking)]])
    }

    @Test func anUnsentPickStaysEvenWhenItEqualsTheSavedSettings() {
        choices.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        let (agent, byAgent) = saved("plan", "m", "high")
        #expect(!choices.retireIfSaved(ws, agentId: agent, aiSettingsByAgent: byAgent))
        #expect(choices.picks[ws] != nil)
        choices.picks[ws] = nil
    }

    @Test func aSentPickRetiresOnceTheSavedSettingsChange() {
        let (oldAgent, old) = saved("exec", "m", "low")
        choices.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        choices.markSent(ws, pick: choices.picks[ws], model: "m", thinking: .high,
                                      agentId: oldAgent, aiSettingsByAgent: old)
        // Until the saved settings change, the pick is the composer's value.
        #expect(!choices.retireIfSaved(ws, agentId: oldAgent, aiSettingsByAgent: old))
        // The desktop saved other settings after the phone's send: they apply again.
        let (agent, byAgent) = saved("exec", "desktop", "max")
        #expect(choices.retireIfSaved(ws, agentId: agent, aiSettingsByAgent: byAgent))
        #expect(choices.picks[ws] == nil)
    }

    /// A speed-only pick (same model and thinking as saved) stays until the saved settings show
    /// the tier it carried: retiring it at the send would let a failed send revert the tier.
    @Test func aSpeedOnlyPickStaysUntilTheSavedSettingsShowTheTier() {
        let (agent, byAgent) = saved("plan", "m", "high")
        choices.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        var sentPick = choices.picks[ws]
        sentPick?.selection.serviceTier = "priority"
        sentPick?.tierPicked = true
        choices.picks[ws] = sentPick
        choices.markSent(ws, pick: sentPick, model: "m", thinking: .high,
                                      agentId: agent, aiSettingsByAgent: byAgent)
        // The saved settings match on model and thinking only: the speed-only pick stays.
        #expect(!choices.retireIfSaved(ws, agentId: agent, aiSettingsByAgent: byAgent))
        #expect(choices.picks[ws]?.selection.serviceTier == "priority")
        #expect(choices.picks[ws]?.tierPicked == true)

        // Once the send's tier is saved, the pick is no longer the composer's value.
        let shown = (agent, ["plan": ["model": .string("m"), "thinkingLevel": .string("high"),
                                      "serviceTier": .string("priority")]] as JSONValue?)
        #expect(choices.retireIfSaved(ws, agentId: shown.0, aiSettingsByAgent: shown.1))
        #expect(choices.picks[ws] == nil)
    }

    /// A re-pick whose tier the saved settings already show retires at the send: whatever the
    /// send must still carry about it (aiSelectionIntent) has to be captured before markSent.
    @Test func aRepickedSavedTierRetiresAtTheSend() {
        let (agent, _) = saved("plan", "m", "high")
        let byAgent = ["plan": ["model": .string("m"), "thinkingLevel": .string("high"),
                                "serviceTier": .string("priority")]] as JSONValue?
        choices.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        var repick = choices.picks[ws]
        repick?.selection.serviceTier = "priority"
        repick?.tierPicked = true
        choices.picks[ws] = repick
        choices.markSent(ws, pick: repick, model: "m", thinking: .high,
                                      agentId: agent, aiSettingsByAgent: byAgent)
        #expect(choices.picks[ws] == nil)
    }

    @Test func aPickMadeAfterTheSendIsNotMarkedSentAndAMatchingSendRetiresAtOnce() {
        let (oldAgent, old) = saved("exec", "m", "low")
        choices.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        let sentPick = choices.picks[ws]
        choices.picks[ws] = .init(agent: "plan", model: "other", thinking: .high)
        choices.markSent(ws, pick: sentPick, model: "m", thinking: .high, agentId: oldAgent, aiSettingsByAgent: old)
        let (agent, byAgent) = saved("plan", "m", "high")
        #expect(!choices.retireIfSaved(ws, agentId: agent, aiSettingsByAgent: byAgent))
        #expect(choices.picks[ws]?.model == "other")

        // A sent pick the saved settings already show retires at once.
        choices.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        choices.markSent(ws, pick: choices.picks[ws], model: "m", thinking: .high,
                                      agentId: agent, aiSettingsByAgent: byAgent)
        #expect(choices.picks[ws] == nil)
    }
}

/// getAiSelectionIntentForSend: a deliberate model, thinking, reasoning or speed pick rides the
/// next send as aiSelectionIntent with a true flag per field, only while the sent value still
/// equals the pick; an Auto-routed dimension pins nothing (its send saved the Auto flag instead).
extension ComposerChoiceMemoryTests {
    private func intent(_ pick: ComposerChoiceMemory.Choice?, sentModel: String = "m", sentThinking: ThinkingLevel = .high,
                        sentReasoning: String = "standard", sentTier: String? = nil,
                        autoModel: Bool = false, autoThinking: Bool = false) -> JSONValue? {
        ComposerChoiceMemory.aiSelectionIntent(pick: pick, sentModel: sentModel, sentThinking: sentThinking,
                                               sentReasoning: sentReasoning, sentTier: sentTier,
                                               autoModelRouting: autoModel, autoThinkingLevel: autoThinking)
    }

    @Test func deliberateModelAndThinkingPicksRideTheSendAsIntent() {
        choices.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        choices.picks[ws]?.modelPicked = true
        choices.picks[ws]?.thinkingPicked = true
        #expect(intent(choices.picks[ws]) == ["model": .bool(true), "thinkingLevel": .bool(true)])
        // A pick the user moved away from no longer pins its field.
        choices.picks[ws]?.model = "m2"
        #expect(intent(choices.picks[ws]) == ["thinkingLevel": .bool(true)])
        // A pick retired by its send pins nothing.
        choices.picks[ws] = nil
        #expect(intent(nil) == nil)
    }

    @Test func anAutoRoutedDimensionPinsNothingForThatSend() {
        choices.picks[ws] = .init(agent: "plan", model: "m", thinking: .high)
        choices.picks[ws]?.modelPicked = true
        choices.picks[ws]?.thinkingPicked = true
        #expect(intent(choices.picks[ws], autoModel: true) == ["thinkingLevel": .bool(true)])
        #expect(intent(choices.picks[ws], autoThinking: true) == ["model": .bool(true)])
    }

    @Test func aReasoningOrSpeedPickRidesTheSendWithItsField() {
        var pick = ComposerChoiceMemory.Choice(agent: "plan", model: "m", thinking: .high)
        pick.selection.reasoningMode = "pro"
        pick.reasoningPicked = true
        #expect(intent(pick, sentReasoning: "pro") == ["reasoningMode": .bool(true)])
        #expect(intent(pick, sentReasoning: "standard") == nil, "a moved-away pick pins nothing")
        pick.reasoningPicked = false
        pick.selection.serviceTier = "priority"
        pick.tierPicked = true
        #expect(intent(pick, sentTier: "priority") == ["serviceTier": .bool(true)])
        #expect(intent(pick, sentTier: nil) == nil)
    }

    /// A deliberate reasoning pick retires once the saved settings show it, like the tier.
    @Test func aReasoningPickRetiresOnceTheSavedSettingsShowIt() {
        let (agent, byAgent) = saved("plan", "m", "high")
        var pick = ComposerChoiceMemory.Choice(agent: "plan", model: "m", thinking: .high)
        pick.selection.reasoningMode = "pro"
        pick.reasoningPicked = true
        choices.picks[ws] = pick
        choices.markSent(ws, pick: pick, model: "m", thinking: .high, agentId: agent, aiSettingsByAgent: byAgent)
        #expect(!choices.retireIfSaved(ws, agentId: agent, aiSettingsByAgent: byAgent))
        let shown = (agent, ["plan": ["model": .string("m"), "thinkingLevel": .string("high"), "reasoningMode": .string("pro")]] as JSONValue?)
        #expect(choices.retireIfSaved(ws, agentId: shown.0, aiSettingsByAgent: shown.1))
        #expect(choices.picks[ws] == nil)
    }
}
