import Testing
@testable import Xum

/// Settings > Sandbox & limits and Project trust rules, ported from AgentSandboxSettings.tsx,
/// AgentResourceLimitsSettings.tsx and SecuritySection.tsx.
@MainActor
struct SandboxSettingsTests {
    @Test func projectsSkipSubProjectsAndPreferTheDisplayName() {
        let list: JSONValue = [["/r/app", ["displayName": " App ", "trusted": true]], ["/r/app/pkg", ["parentProjectPath": "/r/app"]],
                               ["/r/lib", ["displayName": "  ", "parentProjectPath": ""]]]
        #expect(SandboxSettings.projects(list) == [.init(path: "/r/app", name: "App", trusted: true), .init(path: "/r/lib", name: "lib", trusted: false)])
        #expect(SandboxSettings.projects(list, topLevelOnly: false).count == 3)
    }

    @Test func hostsAreTrimmedDedupedAndBlankLinesDropped() {
        #expect(SandboxSettings.parseHosts(" a.com \n\nb.com\na.com\n  \n") == ["a.com", "b.com"])
        #expect(SandboxCalls.allowedHosts(nil) == SettingsCall("agentSandbox/set", ["allowedHosts": .null]))
        #expect(SandboxCalls.allowedHosts(["x"]) == SettingsCall("agentSandbox/set", ["allowedHosts": ["x"]]))
    }

    @Test func projectModeFollowsGlobalUnlessTheProjectSetsEnabled() {
        let state = SandboxSettings.SandboxState(["global": [:], "projects": ["/a": ["enabled": false], "/b": ["network": "open"]],
                                                  "support": ["state": "supported"]])
        #expect(state.projectMode("/a") == "off")
        #expect(state.projectMode("/b") == "global")
        #expect(state.projectMode("/c") == "global")
        #expect(SandboxSettings.projectModePatch("global") == ["enabled": .null])
        #expect(SandboxSettings.projectModePatch("on") == ["enabled": true])
        #expect(state.network == "allowlist")
        #expect(state.allowedHostsSummary.hasSuffix("· \(SandboxSettings.defaultAllowedHosts.count) hosts"))
    }

    @Test func unsupportedSandboxKeepsAnOnSwitchUsableAndSaysWhatHappens() {
        func state(_ enabled: Bool?, project: Bool? = nil, failsClosed: Bool) -> SandboxSettings.SandboxState {
            .init(["global": enabled.map { ["enabled": .bool($0)] } ?? [:], "projects": project.map { ["/p": ["enabled": .bool($0)]] } ?? [:],
                   "support": ["state": "unsupported", "reason": "No sandbox-exec.", "failsClosed": .bool(failsClosed)]])
        }
        #expect(state(nil, failsClosed: true).switchDisabled)
        #expect(!state(true, failsClosed: true).switchDisabled)
        #expect(state(nil, failsClosed: true).unsupportedNote == "No sandbox-exec.")
        // A project that is on counts too, though the global switch stays off.
        #expect(state(false, project: true, failsClosed: true).unsupportedNote?.contains("fail until you turn it off") == true)
        #expect(state(true, failsClosed: false).unsupportedNote?.contains("run without it") == true)
    }

    @Test func limitDraftsParseInRangeOrExplainEachInvalidField() {
        #expect(SandboxSettings.parseDrafts(["cpuCores": " 2 ", "memoryGiB": ""]) == .success(["cpuCores": 2]))
        #expect(SandboxSettings.parseDrafts(["cpuCores": "0.05", "memoryGiB": "x"]) == .failure(.init(messages: [
            "CPU limit must be from 0.1 to 1024 cores, or empty for no limit.",
            "Memory limit must be from 0.25 to 16384 GiB, or empty for no limit.",
        ])))
    }

    private static func limits(enabled: Bool = true, shared: JSONValue = ["cpuCores": 2, "memoryGiB": 4], projects: JSONValue = [:],
                               status: JSONValue = ["state": "active", "cgroup": "/xum/xum-agents"],
                               support: JSONValue = ["state": "ready", "cgroup": "/xum"]) -> SandboxSettings.LimitsState {
        .init(["enabled": .bool(enabled), "limits": shared, "projects": projects, "status": status, "support": support])
    }

    @Test func savingTheSameLimitsSendsNothingAndAProjectScopeSavesItsOwn() {
        let s = Self.limits(projects: ["/p": ["limits": ["cpuCores": 1]]])
        #expect(SandboxSettings.changedLimits(["cpuCores": "2", "memoryGiB": "4"], s, projectPath: nil) == nil)
        #expect(SandboxSettings.changedLimits(["cpuCores": "1", "memoryGiB": ""], s, projectPath: "/p") == nil)
        #expect(SandboxSettings.changedLimits(["cpuCores": "", "memoryGiB": "4"], s, projectPath: nil) == .success(["memoryGiB": 4]))
        #expect(SandboxCalls.setProjectLimits("/p", ["memoryGiB": 0.5])
            == SettingsCall("agentResourceLimits/setProject", ["projectPath": "/p", "limits": ["memoryGiB": .number(0.5)]]))
    }

    @Test func aChangeFromElsewhereKeepsAnEditInProgress() {
        let old = Self.limits()
        let new = Self.limits(shared: ["cpuCores": 8, "memoryGiB": 16])
        // The CPU draft was edited; the memory draft still showed the saved value.
        let drafts = SandboxSettings.appliedDrafts(["cpuCores": "3", "memoryGiB": "4"], old: old, new: new, projectPath: nil)
        #expect(drafts == ["cpuCores": "3", "memoryGiB": "16"])
        let invalid = SandboxSettings.appliedDrafts(["cpuCores": "abc", "memoryGiB": "4"], old: old, new: new, projectPath: nil)
        #expect(invalid["cpuCores"] == "abc")
        #expect(SandboxSettings.appliedDrafts(nil, old: nil, new: new, projectPath: nil) == ["cpuCores": "8", "memoryGiB": "16"])
    }

    @Test func statusLinesFollowTheSwitchTheStatusAndTheScope() {
        let project = SandboxSettings.Project(path: "/p", name: "app", trusted: false)
        // Off: only what applying them would take.
        #expect(SandboxSettings.statusLines(Self.limits(enabled: false, support: ["state": "ready", "cgroup": "/x"]), project: nil).isEmpty)
        #expect(SandboxSettings.statusLines(Self.limits(enabled: false, support: ["state": "unsupported", "reason": "macOS."]), project: nil)
            == [.note("Not available: macOS.")])
        #expect(SandboxSettings.statusLines(Self.limits(shared: [:]), project: nil) == [.note("Active: only project limits apply (cgroup /xum/xum-agents).")])
        #expect(SandboxSettings.statusLines(Self.limits(shared: ["cpuCores": 1]), project: nil) == [.note("Active: agents share 1 CPU core (cgroup /xum/xum-agents).")])
        #expect(SandboxSettings.statusLines(Self.limits(), project: project)
            == [.note("app has no limit of its own. Its agents share the limit of all projects.")])
        let above = Self.limits(projects: ["/p": ["limits": ["cpuCores": 3, "memoryGiB": 1], "cgroup": "/xum/xum-agents/p"]])
        #expect(SandboxSettings.statusLines(above, project: project) == [
            .note("Active: agents of app share 3 CPU cores and 1 GiB of memory (cgroup /xum/xum-agents/p), inside the limit of all projects."),
            .note("The limit for all projects is 2 cores. The lower limit applies.", warning: true),
        ])
        // Unavailable shows even while off, so Try again can re-apply.
        #expect(SandboxSettings.statusLines(Self.limits(enabled: false, status: ["state": "unavailable", "reason": "EACCES"]), project: nil)
            == [.notApplied("Not applied: EACCES")])
    }
}
