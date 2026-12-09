import Foundation
import Testing
@testable import Xum

/// The per-workspace heartbeat sheet (WorkspaceHeartbeatModal.tsx, useWorkspaceHeartbeat.ts).
@MainActor
struct WorkspaceHeartbeatTests {
    private typealias Form = WorkspaceHeartbeatForm

    @Test func noSavedSettingsFollowTheGlobalDefaults() {
        let form = Form(saved: .null, defaultIntervalMs: 45 * 60_000)
        #expect(!form.enabled && form.useDefaultInterval)
        #expect(form.intervalMinutes == "45")
        #expect(form.trigger == .idle && form.whenBusy == nil && form.contextMode == .normal && form.message.isEmpty)
        // Without a loaded config the field shows the built-in default.
        #expect(Form(saved: nil, defaultIntervalMs: nil).intervalMinutes == String(HeartbeatSettings.defaultMinutes))
    }

    @Test func savedSettingsBecomeTheDraft() {
        let saved: JSONValue = ["enabled": true, "intervalMs": 7_200_000, "trigger": "interval", "whenBusy": "tool-end",
                                "contextMode": "compact", "message": "  Check CI  "]
        let form = Form(saved: saved, defaultIntervalMs: 30 * 60_000)
        #expect(form.enabled && !form.useDefaultInterval && form.intervalMinutes == "120")
        #expect(form.trigger == .interval && form.whenBusy == .toolEnd && form.contextMode == .compact)
        #expect(form.message == "Check CI")
        // Values this build does not know read as the defaults.
        let odd = Form(saved: ["enabled": false, "trigger": "sometimes", "whenBusy": "later", "contextMode": "wipe"], defaultIntervalMs: nil)
        #expect(odd.trigger == .idle && odd.whenBusy == nil && odd.contextMode == .normal)
    }

    @Test func anIntervalOverrideMustBeWholeMinutesInRange() {
        var form = Form(saved: .null, defaultIntervalMs: nil)
        form.intervalMinutes = "abc"
        // Following the default never checks the field.
        #expect(form.validationError == nil && form.setBody(workspaceId: "w") != nil)
        form.useDefaultInterval = false
        for bad in ["abc", "", "4", "1441", "12.5", "-10"] {
            form.intervalMinutes = bad
            #expect(form.validationError != nil, "\(bad)")
            #expect(form.setBody(workspaceId: "w") == nil, "\(bad)")
        }
        for good in ["5", "1440", " 60 "] {
            form.intervalMinutes = good
            #expect(form.validationError == nil, "\(good)")
        }
    }

    @Test func leavingTheIntervalFieldSnapsANumberIntoRange() {
        var form = Form()
        form.useDefaultInterval = false
        form.intervalMinutes = "2"
        form.clampInterval()
        #expect(form.intervalMinutes == "5")
        form.intervalMinutes = "5000"
        form.clampInterval()
        #expect(form.intervalMinutes == "1440")
        form.intervalMinutes = "soon"
        form.clampInterval()
        #expect(form.intervalMinutes == "soon")
    }

    @Test func anUnsetWhenBusyFollowsTheTrigger() {
        var form = Form()
        #expect(form.effectiveWhenBusy == .skip)
        form.trigger = .interval
        #expect(form.effectiveWhenBusy == .turnEnd && form.defaultWhenBusy == .turnEnd)
        form.whenBusy = .toolEnd
        #expect(form.effectiveWhenBusy == .toolEnd && form.defaultWhenBusy == .turnEnd)
    }

    @Test func theSetBodyClearsDefaultsWithNull() throws {
        var form = Form()
        form.enabled = true
        form.message = "   "
        let defaults = try #require(form.setBody(workspaceId: "w")?.object)
        #expect(defaults["workspaceId"] == "w" && defaults["enabled"] == true && defaults["contextMode"] == "normal")
        // Present nulls, not absent keys: absence would keep a saved override.
        #expect(defaults["intervalMs"] == .null && defaults["trigger"] == .null && defaults["whenBusy"] == .null)
        #expect(defaults["message"] == "")

        form.useDefaultInterval = false
        form.intervalMinutes = "90"
        form.trigger = .interval
        form.whenBusy = .skip
        form.contextMode = .reset
        form.message = " Review the queue \n"
        let custom = try #require(form.setBody(workspaceId: "w")?.object)
        #expect(custom["intervalMs"] == .number(5_400_000) && custom["trigger"] == "interval" && custom["whenBusy"] == "skip")
        #expect(custom["contextMode"] == "reset" && custom["message"] == "Review the queue")
    }

    @Test func onlyRootWorkspacesOfferTheHeartbeat() throws {
        let root = try #require(Workspace(json: ["id": "w"]))
        let child = try #require(Workspace(json: ["id": "c", "parentWorkspaceId": "w"]))
        #expect(WorkspaceAction.groups(root, surface: .chat).joined().contains(.configureHeartbeat))
        #expect(WorkspaceAction.groups(root, surface: .list, unread: false).joined().contains(.configureHeartbeat))
        #expect(!WorkspaceAction.groups(child, surface: .chat).joined().contains(.configureHeartbeat))
    }

    // MARK: - Editor against the demo

    private func demoClient() -> APIClient {
        APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: DemoServer(pace: .instant).transport)
    }

    @Test func theEditorSavesAndReadsBackThroughTheDemo() async throws {
        let client = demoClient()
        let id = "4b1e9a70c2"
        let editor = WorkspaceHeartbeatEditor(workspaceId: id) { try await client.call($0, $1) }
        await editor.load()
        #expect(!editor.loading && editor.error == nil && !editor.form.enabled)
        #expect(editor.defaultIntervalMs != nil)

        editor.form.enabled = true
        editor.setUseDefaultInterval(false)
        editor.form.intervalMinutes = "60"
        editor.form.trigger = .interval
        editor.form.message = "Check the deploy"
        #expect(await editor.save())

        let metadata = try await client.call("workspace/list").array?.first { $0["id"]?.string == id }
        #expect(metadata.flatMap(Workspace.init(json:))?.heartbeatEnabled == true)

        let reread = WorkspaceHeartbeatEditor(workspaceId: id) { try await client.call($0, $1) }
        await reread.load()
        #expect(reread.form.enabled && !reread.form.useDefaultInterval && reread.form.intervalMinutes == "60")
        #expect(reread.form.trigger == .interval && reread.form.message == "Check the deploy")

        // Back to the defaults: the nulls clear the saved values.
        reread.setUseDefaultInterval(true)
        reread.form.trigger = .idle
        reread.form.message = ""
        #expect(await reread.save())
        let cleared = try await client.call("workspace/heartbeat/get", ["workspaceId": .string(id)]).object
        #expect(cleared?["intervalMs"] == nil && cleared?["trigger"] == nil && cleared?["message"] == nil)
        #expect(cleared?["enabled"] == true)
    }

    @Test func aRefusedSaveStaysOnTheSheetWithItsError() async {
        let editor = WorkspaceHeartbeatEditor(workspaceId: "w") { procedure, _ in
            if procedure == "workspace/heartbeat/set" { throw APIError.rejected("Workspace not found") }
            return .null
        }
        await editor.load()
        #expect(!(await editor.save()))
        #expect(editor.error == "Workspace not found" && !editor.saving)
    }

    @Test func aFailedLoadShowsItsErrorAndStatesNoDefault() async {
        let editor = WorkspaceHeartbeatEditor(workspaceId: "w") { _, _ in throw APIError.rejected("offline") }
        await editor.load()
        #expect(!editor.loading && editor.error == "offline" && editor.defaultIntervalMs == nil)
    }

    @Test func aFailedReadNeverSavesTheUnreadDefaults() async {
        var reads = 0
        var writes = 0
        let editor = WorkspaceHeartbeatEditor(workspaceId: "w") { procedure, _ in
            switch procedure {
            case "workspace/heartbeat/get":
                reads += 1
                if reads == 1 { throw APIError.rejected("offline") }
                return ["enabled": .bool(true), "intervalMs": .number(600_000)]
            case "workspace/heartbeat/set":
                writes += 1
                return .null
            default:
                return .null
            }
        }
        await editor.load()
        #expect(!editor.canSave)
        #expect(!(await editor.save()) && writes == 0)
        await editor.load()
        #expect(editor.canSave && editor.form.enabled)
        #expect(await editor.save() && writes == 1)
    }
}
