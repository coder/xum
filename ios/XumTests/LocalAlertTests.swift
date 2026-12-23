import Foundation
import Testing
@testable import Xum

struct LocalAlertTests {
    private let all = Set(AlertKind.allCases)
    private let root = Workspace(json: workspaceJSON("w1", title: "Fix the login"))!

    private func obs(_ a: Attention?, text: String? = nil, compaction: Bool = false) -> WorkspaceObservation {
        WorkspaceObservation(attention: a, finalText: text, wasCompaction: compaction)
    }

    @Test(arguments: [
        // (previous, now, turnEnded, expected)
        (Attention?.none, Attention?.none, true, AlertKind?.some(.finished)),
        (nil, nil, false, nil),
        (nil, .question("Which DB?"), false, .needsYou),
        (nil, .question("Which DB?"), true, .needsYou),
        (.question("Which DB?"), .question("Which DB?"), true, nil),
        (.question("Which DB?"), .question("Which port?"), false, .needsYou),
        (nil, .planReady("Plan"), true, .needsYou),
        (nil, .approval("rm -rf build"), false, .needsYou),
        (nil, .error("Stream failed"), true, .failed),
        (.error("Stream failed"), .error("Stream failed"), true, .failed),
        (.error("Stream failed"), .error("Stream failed"), false, nil),
        (.question("Which DB?"), nil, false, nil),
    ] as [(Attention?, Attention?, Bool, AlertKind?)])
    func transitions(previous: Attention?, now: Attention?, turnEnded: Bool, expected: AlertKind?) {
        #expect(AlertTracker.kind(previous: previous, now: obs(now), turnEnded: turnEnded) == expected)
    }

    @Test func aCompactionTurnDoesNotAlert() {
        #expect(AlertTracker.kind(previous: nil, now: obs(nil, compaction: true), turnEnded: true) == nil)
    }

    @Test func stateFromTheSnapshotNeverAlerts() {
        var t = AlertTracker()
        t.snapshot("w1", .question("Which DB?"))
        #expect(t.observe("w1", obs(.question("Which DB?")), turnEnded: false, workspace: root, onScreen: false, enabled: all) == nil)
        // A new wait after the snapshot does.
        #expect(t.observe("w1", obs(.approval("make test")), turnEnded: false, workspace: root, onScreen: false, enabled: all)?.kind == .needsYou)
    }

    @Test func aFirstLookWithoutATurnEndIsASnapshot() {
        var t = AlertTracker()
        // A watcher's first look at a workspace this run has not seen yet.
        #expect(t.observe("w1", obs(.question("Which DB?")), turnEnded: false, workspace: root, onScreen: false, enabled: all) == nil)
        #expect(t.observe("w1", obs(.question("Which DB?")), turnEnded: false, workspace: root, onScreen: false, enabled: all) == nil)
        // A turn end it saw live alerts, also for a workspace made after launch.
        #expect(t.observe("w2", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: all)?.kind == .finished)
    }

    @Test func theChatOnScreenStaysQuietAndLeavingItDoesNotReplay() {
        var t = AlertTracker()
        t.snapshot("w1", nil)
        #expect(t.observe("w1", obs(.question("Which DB?")), turnEnded: true, workspace: root, onScreen: true, enabled: all) == nil)
        #expect(t.observe("w1", obs(.question("Which DB?")), turnEnded: false, workspace: root, onScreen: false, enabled: all) == nil)
    }

    @Test func turnedOffKindsAndSideChatsStayQuiet() {
        var t = AlertTracker()
        #expect(t.observe("w1", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: [.needsYou, .failed]) == nil)
        let side = Workspace(json: ["id": "s", "sideChatParentWorkspaceId": "w1"])
        #expect(t.observe("s", obs(nil), turnEnded: true, workspace: side, onScreen: false, enabled: all) == nil)
        #expect(t.observe("s", obs(.question("Which DB?")), turnEnded: false, workspace: side, onScreen: false, enabled: all) == nil)
        #expect(t.observe("gone", obs(nil), turnEnded: true, workspace: nil, onScreen: false, enabled: all) == nil)
    }

    /// A sub-agent can ask the user a question, so it alerts like any workspace.
    @Test func aSubAgentAlertsLikeAnyWorkspace() {
        var t = AlertTracker()
        let sub = Workspace(json: workspaceJSON("sub", parent: "w1"))
        #expect(t.observe("sub", obs(nil), turnEnded: true, workspace: sub, onScreen: false, enabled: all)?.kind == .finished)
        #expect(t.observe("sub", obs(.question("Which DB?")), turnEnded: false, workspace: sub, onScreen: false, enabled: all)?.kind == .needsYou)
    }

    @Test func theAlertNamesTheWorkspaceAndSaysWhy() {
        var t = AlertTracker()
        let long = String(repeating: "a", count: 250)
        let done = t.observe("w1", obs(nil, text: long), turnEnded: true, workspace: root, onScreen: false, enabled: all)
        #expect(done?.title == "Fix the login")
        #expect(done?.identifier == "workspace.w1")
        #expect(done?.body == String(repeating: "a", count: 197) + "…")
        #expect(AlertTracker.body(obs(nil, text: "  ")) == "Response complete")
        #expect(AlertTracker.body(obs(.question("Which DB?"))) == "Which DB?")
        #expect(AlertTracker.body(obs(.planReady("Add login"))) == "Plan ready: Add login")
        #expect(AlertTracker.body(obs(.error("Rate limited"))) == "Rate limited")
    }
}
