import Testing
@testable import Xum

/// Settings > Experiments rules, ported from ExperimentsSection.tsx.
@MainActor
struct ExperimentSettingsTests {
    @Test func subExperimentsNestUnderTheirParentAndHiddenOnesStayOut() {
        let top = ExperimentSettings.topLevel.map(\.id)
        #expect(!top.contains("memory-consolidation") && !top.contains("rlm-mode"))
        #expect(top.allSatisfy { id in ExperimentSettings.all.first { $0.id == id }?.showInSettings == true })
        #expect(ExperimentSettings.children(of: "memory", enabled: { _ in false }).map(\.id) == ["memory-consolidation"])
    }

    @Test func statusPageAgentShowsOnlyUnderAgentInterfaceView() {
        #expect(ExperimentSettings.children(of: "artifacts", enabled: { _ in false }).map(\.id) == ["artifacts-agent-interface"])
        #expect(ExperimentSettings.children(of: "artifacts", enabled: { $0 == "artifacts-agent-interface" }).map(\.id)
            == ["artifacts-agent-interface", "artifacts-status-page-agent"])
    }

    @Test func turningLanAccessOffResetsTheBindSettingsAfterTheToggle() {
        #expect(ExperimentSettings.calls(toggling: "configurable-bind-url", false).map(\.procedure) == ["experiments/set", "server/setApiServerSettings"])
        #expect(ExperimentSettings.calls(toggling: "configurable-bind-url", true).count == 1)
        #expect(ExperimentSettings.portableDesktopMissing(["available": false, "reason": "binary_not_found"]))
        #expect(!ExperimentSettings.portableDesktopMissing(nil))
    }
}
