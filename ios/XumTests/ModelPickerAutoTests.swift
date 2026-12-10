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
}
