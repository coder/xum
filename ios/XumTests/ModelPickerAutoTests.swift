import Testing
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
}
