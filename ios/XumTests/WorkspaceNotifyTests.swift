import Foundation
import Testing
@testable import Xum

/// The web's per-workspace notify-on-response (WorkspaceMenuBar.tsx) and its per-project
/// auto-enable, stored as `config.updateUserPreferences` merge patches.
struct WorkspaceNotifyTests {
    private let config: JSONValue = [
        "userPreferences": [
            "notifications": ["notifyOnResponseByWorkspace": ["ws-on": true, "ws-off": false]],
            "workspaceCreation": ["byProject": ["/p": ["notifyOnResponseAutoEnable": true, "trunkBranch": "main"]]],
        ]
    ]

    @Test func missingOrFalseMeansOff() {
        #expect(NotifyPreferences.workspaceEnabled(config, "ws-on") == true)
        #expect(NotifyPreferences.workspaceEnabled(config, "ws-off") == false)
        #expect(NotifyPreferences.workspaceEnabled(config, "ws-other") == false)
        #expect(NotifyPreferences.workspaceEnabled(nil, "ws-on") == false)
    }

    @Test func autoEnableReadsTheProjectScope() {
        #expect(NotifyPreferences.autoEnable(config, "/p") == true)
        #expect(NotifyPreferences.autoEnable(config, "/other") == false)
        #expect(NotifyPreferences.autoEnable(nil, "/p") == false)
    }

    @Test func enablingWritesOneEntryLeavingTheRest() {
        let patch = NotifyPreferences.setWorkspacePatch("ws-new", true)
        let merged = config.mergePatched(with: ["userPreferences": patch])
        #expect(NotifyPreferences.workspaceEnabled(merged, "ws-new") == true)
        #expect(NotifyPreferences.workspaceEnabled(merged, "ws-on") == true)
        // The patch itself only names one workspace.
        let entries = patch["notifications"]?["notifyOnResponseByWorkspace"]?.object
        #expect(entries?.count == 1)
    }

    @Test func disablingClearsTheEntryLikeTheWeb() {
        // The web sends `enabled || null` and null removes the key (RFC 7386 merge patch).
        let patch = NotifyPreferences.setWorkspacePatch("ws-on", false)
        #expect(patch["notifications"]?["notifyOnResponseByWorkspace"]?["ws-on"]?.isNull == true)
        let merged = config.mergePatched(with: ["userPreferences": patch])
        #expect(NotifyPreferences.workspaceEnabled(merged, "ws-on") == false)
        #expect(NotifyPreferences.workspaceEnabled(merged, "ws-off") == false)
    }

    @Test func autoEnableToggleKeepsSiblingProjectFields() {
        let on = NotifyPreferences.setAutoEnablePatch("/p", true)
        let off = NotifyPreferences.setAutoEnablePatch("/p", false)
        #expect(on["workspaceCreation"]?["byProject"]?["/p"]?["notifyOnResponseAutoEnable"]?.bool == true)
        #expect(off["workspaceCreation"]?["byProject"]?["/p"]?["notifyOnResponseAutoEnable"]?.isNull == true)
        let merged = config.mergePatched(with: ["userPreferences": off])
        #expect(NotifyPreferences.autoEnable(merged, "/p") == false)
        #expect(merged["userPreferences"]?["workspaceCreation"]?["byProject"]?["/p"]?["trunkBranch"]?.string == "main")
    }

    @Test func scratchChatsUseTheScratchScope() {
        let scratch = Workspace(json: ["id": "s", "kind": "scratch", "projectPath": "/home/demo/.xum/scratch/abc"])!
        #expect(NotifyPreferences.autoEnableScope(scratch) == "_scratch")
        let chat = Workspace(json: workspaceJSON("w1", title: "Fix the login"))!
        #expect(NotifyPreferences.autoEnableScope(chat) == chat.projectPath)
    }
}

/// A muted workspace alerts nothing and a watched one alerts, whatever the kinds allow.
extension LocalAlertTests {
    @Test func aMutedWorkspaceStaysQuietAndAWatchedOneAlerts() {
        var t = AlertTracker()
        let all = Set(AlertKind.allCases)
        let root = Workspace(json: workspaceJSON("w1", title: "Fix the login"))!
        func obs(_ a: Attention?) -> WorkspaceObservation {
            WorkspaceObservation(attention: a, finalText: nil, wasCompaction: false)
        }
        t.snapshot("w1", nil)
        #expect(t.observe("w1", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: all, notify: false) == nil)
        #expect(t.observe("w1", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: all, notify: true)?.kind == .finished)
        // The gate precedes the kinds: a watched workspace with the kind off is still quiet.
        #expect(t.observe("w2", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: [], notify: true) == nil)
    }
}