import Testing
@testable import Xum

/// Runtimes page rules, ported from RuntimesSection.tsx, types/isolation.ts and runtimeOptionDefaults.ts.
@MainActor
struct RuntimeSettingsTests {
    private static let all = RuntimeSettings.enablement(nil)

    @Test func theLastWorkspaceIsolationCannotBeTurnedOff() {
        var e = Self.all
        for id in ["worktree", "docker", "devcontainer"] { e[id] = false }
        #expect(RuntimeSettings.toggle("local", false, projectPath: nil, global: e, globalDefault: nil, project: nil) == nil)
        // A project row without its override is not editable.
        let inherited = RuntimeSettings.projectState(nil, global: Self.all, globalDefault: nil)
        #expect(!inherited.overrideEnabled)
        #expect(RuntimeSettings.toggle("docker", false, projectPath: "/p", global: Self.all, globalDefault: nil, project: inherited) == nil)
    }

    @Test func aToggleMadeWhileAnEarlierOneSavesKeepsIt() throws {
        let saved: JSONValue = ["runtimeEnablement": RuntimeSettings.enablementJSON(Self.all)]
        let docker = try #require(RuntimeSettings.toggle("docker", false, projectPath: nil, global: Self.all, globalDefault: nil, project: nil))
        let shown = RuntimeSettings.withPending(saved, docker.body?.object)
        let global = RuntimeSettings.enablement(shown?["runtimeEnablement"])
        let devcontainer = try #require(RuntimeSettings.toggle("devcontainer", false, projectPath: nil, global: global, globalDefault: nil, project: nil))
        #expect(devcontainer.body?["runtimeEnablement"]?["docker"]?.bool == false)
        #expect(devcontainer.body?["runtimeEnablement"]?["devcontainer"]?.bool == false)
        // Turning the project override off clears its fields, so the row shows the inherited state.
        let off = RuntimeSettings.overrideToggle(false, projectPath: "/p", global: Self.all, globalDefault: nil)
        let project = RuntimeSettings.withPending(["runtimeOverridesEnabled": true, "runtimeEnablement": ["docker": false]], off.body?.object)
        #expect(!RuntimeSettings.projectState(project, global: Self.all, globalDefault: nil).overrideEnabled)
    }

    @Test func turningOffTheDefaultsWorkspaceMovesTheDefaultToAUsablePair() {
        let call = RuntimeSettings.toggle("worktree", false, projectPath: nil, global: Self.all, globalDefault: nil, project: nil)
        var expected = Self.all
        expected["worktree"] = false
        #expect(call == RuntimeCalls.updateEnablement(["runtimeEnablement": RuntimeSettings.enablementJSON(expected),
                                                       "defaultIsolation": ["project": "local", "workspace": "none"]]))
        // A toggle that leaves the default usable does not resend it.
        let docker = RuntimeSettings.toggle("docker", false, projectPath: nil, global: Self.all, globalDefault: nil, project: nil)
        #expect(docker?.body?["defaultIsolation"] == nil)
    }

    @Test func unsupportedPairsSnapToTheNearestSupportedOne() {
        #expect(!RuntimeSettings.isSupported(.init(project: "ssh", workspace: "docker")))
        #expect(!RuntimeSettings.isSupported(.init(project: "coder", workspace: "none")))
        #expect(RuntimeSettings.nearestSupported(.init(project: "coder", workspace: "docker")) == .init(project: "coder", workspace: "worktree"))
        var noSSH = Self.all
        noSSH["ssh"] = false
        #expect(RuntimeSettings.resolveEnabled(.init(project: "ssh", workspace: "worktree"), noSSH) == .init(project: "local", workspace: "worktree"))
    }

    @Test func projectOverridesComeFromAnyOfTheirFields() {
        let project: JSONValue = ["defaultIsolation": ["project": "local", "workspace": "docker"]]
        let state = RuntimeSettings.projectState(project, global: Self.all, globalDefault: nil)
        #expect(state.overrideEnabled)
        #expect(state.defaultIsolation == .init(project: "local", workspace: "docker"))
        #expect(RuntimeSettings.overrideToggle(false, projectPath: "/p", global: Self.all, globalDefault: nil)
            == RuntimeCalls.updateEnablement(["projectPath": "/p", "runtimeEnablement": .null, "defaultIsolation": .null, "runtimeOverridesEnabled": .null]))
    }

    @Test func rememberedOptionsSendOnlyChangedLeaves() {
        let prev: JSONValue = ["a": 1, "b": ["c": 1, "d": 2]]
        #expect(RuntimeSettings.changedLeaves(prev, ["b": ["c": 1]]) == ["a": .null, "b": ["d": .null]])
        let prefs: JSONValue = ["workspaceCreation": ["byProject": ["/p": ["lastRuntimeConfig": ["docker": ["image": "node:20"]]]]]]
        #expect(RuntimeSettings.optionPatch(prefs, projectPath: "/p", mode: "docker", field: "image", value: .null)
            == ["workspaceCreation": ["byProject": ["/p": ["lastRuntimeConfig": ["docker": ["image": .null]]]]]])
    }

    @Test func coderReasonsExplainEachUnavailableState() {
        #expect(RuntimeSettings.coderUnavailableReason(["state": "available"]) == nil)
        #expect(RuntimeSettings.coderUnavailableReason(["state": "unavailable", "reason": "missing"]) == "Coder CLI not found. Install to enable.")
        #expect(RuntimeSettings.coderUnavailableReason(["state": "unavailable", "reason": ["kind": "not-logged-in"]])
            == "CLI not logged in. Run `coder login <url>` first.")
        #expect(RuntimeSettings.coderUnavailableReason(["state": "outdated", "binaryPath": "coder", "version": "2.1", "minVersion": "2.5"])
            == "coder 2.1 is below minimum v2.5.")
    }
}
