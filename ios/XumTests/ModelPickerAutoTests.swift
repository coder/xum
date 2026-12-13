import Testing
import SwiftUI
@testable import Xum

/// Issue #8410: with the auto model routing experiment on, the picker offered no Auto entry, so a
/// concrete model pick could never be undone. As the web (ModelSelector), Auto is pinned above the
/// models while the experiment is on and absent while it is off, and while Auto is active the
/// concrete rows lose their checkmark.
struct ModelPickerAutoTests {
    private let catalog = ["anthropic:claude-opus-5-5", "openai:gpt-6-luna"]

    private func picker(autoRouting: Bool, autoActive: Bool = false) -> ModelPicker {
        ModelPicker(modelId: .constant("anthropic:claude-opus-5-5"), thinking: .constant(.medium),
                    catalog: catalog, defaultModel: "anthropic:claude-opus-5-5",
                    autoRouting: autoRouting, autoActive: autoActive)
    }

    @Test func thePickerPinsAutoAboveTheModelsWhileTheExperimentIsOn() {
        let rows = picker(autoRouting: true).rows
        #expect(rows.first == .auto(active: false), "the Auto row is pinned above the models")
        #expect(Array(rows.dropFirst()) == [.model(id: "anthropic:claude-opus-5-5", selected: true),
                                            .model(id: "openai:gpt-6-luna", selected: false)])
    }

    @Test func thePickerOffersNoAutoWhileTheExperimentIsOff() {
        let rows = picker(autoRouting: false).rows
        #expect(!rows.contains { if case .auto = $0 { true } else { false } })
        #expect(rows == [.model(id: "anthropic:claude-opus-5-5", selected: true),
                         .model(id: "openai:gpt-6-luna", selected: false)])
    }

    @Test func autoActiveMarksTheAutoRowAndClearsTheModelRow() {
        let rows = picker(autoRouting: true, autoActive: true).rows
        #expect(rows.first == .auto(active: true))
        #expect(!rows.contains(.model(id: "anthropic:claude-opus-5-5", selected: true)),
                "the concrete row loses its checkmark while Auto is active")
    }

    /// A model row tap marks only model intent: the thinking setter's write marks a deliberate
    /// thinking pick, so an unchanged thinking clamp must not reach it (web's
    /// setWorkspaceModelWithOrigin marks only model intent).
    @Test func aModelPickWhoseThinkingStaysValidReachesNoThinkingSetter() {
        var model = "openai:gpt-6-luna"
        var thinkingWrites: [ThinkingLevel] = []
        let picker = ModelPicker(modelId: Binding(get: { model }, set: { model = $0 }),
                                 thinking: Binding(get: { .medium }, set: { thinkingWrites.append($0) }),
                                 catalog: ["openai:gpt-6-luna", "openai:gpt-6.2-sol"],
                                 defaultModel: "openai:gpt-6-luna")
        picker.pickModel("openai:gpt-6.2-sol")
        #expect(model == "openai:gpt-6.2-sol")
        #expect(thinkingWrites.isEmpty, "medium is valid for both GPT tiers: no clamp, no thinking write")
    }

    @Test func aModelPickThatClampsTheLevelStillNormalizesTheStoredThinking() {
        var model = "openai:gpt-6.2-sol"
        var raw: ThinkingLevel = .max
        var thinkingWrites: [ThinkingLevel] = []
        let picker = ModelPicker(modelId: Binding(get: { model }, set: { model = $0 }),
                                 thinking: Binding(get: { raw }, set: { raw = $0; thinkingWrites.append($0) }),
                                 catalog: ["openai:gpt-6.2-sol", "anthropic:claude-opus-4-6"],
                                 defaultModel: "openai:gpt-6.2-sol")
        picker.pickModel("anthropic:claude-opus-4-6")
        #expect(thinkingWrites == [.xhigh], "max clamps onto the opus-4-6 ladder and the stored value follows")
    }

    /// Issue #8502: the web closes its picker on a concrete model pick
    /// (ModelSelector.tsx:340-343 handleSelectModel -> handleCancel -> setIsOpen(false)); Auto
    /// already closed on iOS. The composer closes its popover through the same callback.
    @Test func aModelPickClosesThePickerLikeTheWeb() {
        var model = "openai:gpt-6-luna"
        var closed = 0
        let picker = ModelPicker(modelId: Binding(get: { model }, set: { model = $0 }),
                                 thinking: .constant(.medium), catalog: catalog,
                                 defaultModel: "anthropic:claude-opus-5-5",
                                 onPickModel: { closed += 1 })
        picker.pickModel("anthropic:claude-opus-5-5")
        #expect(model == "anthropic:claude-opus-5-5")
        #expect(closed == 1, "the concrete pick closes the popover, as the web's handleSelectModel does")
    }

    /// Issue #8502 item 4: web setWorkspaceModelWithOrigin (modelChange.ts:86-101) marks only
    /// model intent; the deliberate thinking pick marks its own intent in setThinkingLevel
    /// (ThinkingContext.tsx:90). A clamp that changes the level is not a thinking pick.
    @Test func aClampThatChangesTheLevelDoesNotMarkTheThinkingPick() {
        var model = "openai:gpt-6.2-sol"
        var raw: ThinkingLevel = .max
        var thinkingWrites: [ThinkingLevel] = []
        var thinkingPicks = 0
        let picker = ModelPicker(modelId: Binding(get: { model }, set: { model = $0 }),
                                 thinking: Binding(get: { raw }, set: { raw = $0; thinkingWrites.append($0) }),
                                 catalog: ["openai:gpt-6.2-sol", "anthropic:claude-opus-4-6"],
                                 defaultModel: "openai:gpt-6.2-sol",
                                 onPickThinking: { _ in thinkingPicks += 1 })
        picker.pickModel("anthropic:claude-opus-4-6")
        #expect(thinkingWrites == [.xhigh], "the clamp still normalizes the stored value")
        #expect(thinkingPicks == 0, "the clamp is not a deliberate thinking pick")
    }

    /// The deliberate thinking taps (slider and segmented picker) mark the thinking pick, as the
    /// web's setThinkingLevel does, even when the level did not change.
    @Test func aDeliberateThinkingPickMarksTheIntentEvenWhenTheLevelStays() {
        var stored: ThinkingLevel = .high
        var writes: [ThinkingLevel] = []
        var picks = 0
        let control = ThinkingControl(modelId: "openai:gpt-6.2-sol",
                                      thinking: Binding(get: { stored }, set: { stored = $0; writes.append($0) }),
                                      onPick: { _ in picks += 1 })
        control.pick(.high) // the shown level again: web setThinkingLevel still marks it
        #expect(picks == 1)
        #expect(writes.isEmpty, "an unchanged deliberate pick does not rewrite the binding")
        control.pick(.low)
        #expect(writes == [.low])
        #expect(picks == 2)
    }

    /// Issue #8515: a tap on the slider's thumb that does not move it never reaches the Slider's
    /// setter, yet the web marks a pick of the shown level. The touch's end marks it.
    @Test func aSliderTouchThatLeavesTheLevelMarksThePickWhenItEnds() {
        var stored: ThinkingLevel = .high
        var writes: [ThinkingLevel] = []
        var picks = 0
        let control = ThinkingControl(modelId: "openai:gpt-6.2-sol",
                                      thinking: Binding(get: { stored }, set: { stored = $0; writes.append($0) }),
                                      onPick: { _ in picks += 1 })
        control.sliderEditingChanged(true)
        #expect(picks == 0, "the touch has not ended yet")
        control.sliderEditingChanged(false)
        #expect(picks == 1)
        #expect(writes.isEmpty, "the level stays")
    }

    /// The pick's observers (the mid-turn nudge) must see the picked level, not the binding's
    /// stale value: pick fires the callback after the binding write, with the picked level, for
    /// the segmented picker (models with 2 to 4 levels) and the slider alike.
    @Test func aThinkingPickCarriesThePickedLevel() {
        var stored: ThinkingLevel = .medium
        var picked: [ThinkingLevel] = []
        let control = ThinkingControl(modelId: "anthropic:claude-opus-4-6",
                                      thinking: Binding(get: { stored }, set: { stored = $0 }),
                                      onPick: { picked.append($0) })
        control.pick(.high)
        #expect(picked == [.high], "the nudge sees the new level, not the previous one")
        control.pick(.off)
        #expect(picked == [.high, .off])
    }
}
