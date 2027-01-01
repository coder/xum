import Foundation
import Testing
@testable import Xum

/// What the Plugins models show and re-read when a call is refused, lost or answered with a
/// warning. A refusal (`{success: false}`) re-lists before it shows; a lost request does not.
@MainActor
struct PluginRefusalTests {
    private enum Answer {
        case ok(JSONValue), refused(String), lost
    }

    @MainActor
    private final class Server {
        var calls: [String] = []
        private var answers: [String: [Answer]]

        init(_ answers: [String: [Answer]]) { self.answers = answers }

        func count(_ name: String) -> Int { calls.filter { $0 == "agentPlugins/\(name)" }.count }

        var store: ServerSettingsStore {
            ServerSettingsStore { procedure, _ in
                self.calls.append(procedure)
                let name = String(procedure.dropFirst("agentPlugins/".count))
                switch self.answers[name]?.isEmpty == false ? self.answers[name]!.removeFirst() : nil {
                case .ok(let data)?: return ["success": true, "data": data]
                case .refused(let message)?: return ["success": false, "error": .string(message)]
                case .lost?: throw APIError.transport("The connection was lost")
                case nil: return name == "listForSettings" ? ["list": ["success": true, "data": []]] : ["success": true]
                }
            }
        }
    }

    private static let review: JSONValue = ["name": "grill", "fromSha": "a", "toSha": "b", "changes": [["summary": "Adds a skill"]]]

    @Test func aRefusedUninstallRelistsAndKeepsItsConfirmationOpen() async {
        let server = Server(["uninstall": [.refused("In use"), .lost, .ok(.null)]])
        let model = PluginsSettingsModel()
        model.uninstallTarget = "grill"
        #expect(await model.uninstall("grill", deletePluginData: false, server.store) == false)
        #expect(model.error == "In use" && model.uninstallTarget == "grill" && model.busyPlugin == nil)
        #expect(server.count("listForSettings") == 1)

        #expect(await model.uninstall("grill", deletePluginData: false, server.store) == false)
        #expect(model.error == "The connection was lost" && model.uninstallTarget == "grill")
        #expect(server.count("listForSettings") == 1)

        #expect(await model.uninstall("grill", deletePluginData: false, server.store))
        #expect(model.error == nil && model.uninstallTarget == nil && model.busyPlugin == nil)
        #expect(server.count("listForSettings") == 2)
    }

    @Test func aComponentReviewClosesOnlyOnceConfirmedAndShowsTheCleanupWarning() async throws {
        let server = Server(["previewComponentReview": [.ok(Self.review), .ok(["name": "grill", "fromSha": "a", "toSha": "a", "changes": []]), .refused("Gone")],
                             "confirmComponentReview": [.refused("Changed"), .lost, .ok(["cleanupWarning": "Old files stay"])]])
        let model = PluginsSettingsModel()
        let s = server.store
        await model.openComponentReview("grill", s)
        let open = try #require(model.componentReview)
        #expect(server.count("listForSettings") == 0)

        await model.confirmComponentReview(open, s)
        #expect(model.error == "Changed" && model.componentReview == open)
        #expect(server.count("listForSettings") == 1)
        await model.confirmComponentReview(open, s)
        #expect(model.error == "The connection was lost" && model.componentReview == open)
        #expect(server.count("listForSettings") == 1)
        await model.confirmComponentReview(open, s)
        #expect(model.error == "Old files stay" && model.componentReview == nil)
        #expect(server.count("listForSettings") == 2)

        // Nothing left to review: the list refreshes instead. A refusal only shows.
        await model.openComponentReview("grill", s)
        #expect(model.error == nil && model.componentReview == nil)
        #expect(server.count("listForSettings") == 3)
        await model.openComponentReview("grill", s)
        #expect(model.error == "Gone" && model.busyPlugin == nil)
        #expect(server.count("listForSettings") == 3)
    }

    @Test func aFailedUpdateShowsItsReasonAndOnlyARefusalRechecks() async {
        let noChanges: JSONValue = ["name": "grill", "fromSha": "a", "toSha": "b", "changes": []]
        let server = Server(["previewUpdate": [.refused("No remote"), .ok(["name": "grill"]), .ok(noChanges), .ok(noChanges)],
                             "update": [.refused("Blocked"), .lost], "checkUpdates": [.refused("Rate limited")]])
        let model = PluginsSettingsModel()
        let s = server.store
        await model.update("grill", s)
        #expect(model.error == "No remote" && model.busyPlugin == nil)
        await model.update("grill", s)
        #expect(model.error == APIError.decoding.localizedDescription)
        #expect(server.calls == ["agentPlugins/previewUpdate", "agentPlugins/previewUpdate"])
        await model.update("grill", s)
        #expect(model.error == "Blocked" && model.updateCheckError == "Rate limited" && !model.checkingUpdates)
        #expect(server.calls.suffix(3) == ["agentPlugins/update", "agentPlugins/listForSettings", "agentPlugins/checkUpdates"])
        await model.update("grill", s)
        #expect(model.error == "The connection was lost" && model.busyPlugin == nil)
        #expect(server.calls.last == "agentPlugins/update")
    }

    @Test func aRefusedSignOutShowsItsReasonWithoutARelist() async {
        let server = Server(["signOutPluginServers": [.refused("Still broken"), .ok(.null)]])
        let model = PluginsSettingsModel()
        await model.signOutPluginServers(server.store)
        #expect(model.signOutError == "Still broken" && !model.signingOut && server.count("listForSettings") == 0)
        await model.signOutPluginServers(server.store)
        #expect(model.signOutError == nil && !model.signingOut && server.count("listForSettings") == 1)
    }

    @Test func aFailedHooksReloadClearsTheOldReviewStates() async {
        let server = Server(["getHooks": [.ok(["hooks": []]), .refused("Not installed"), .ok(.null)]])
        let model = PluginHooksModel(name: "grill")
        await model.load(server.store)
        #expect(model.data != nil && model.loadError == nil && !model.busy)
        await model.load(server.store)
        #expect(model.data == nil && model.loadError == "Not installed")
        await model.load(server.store)
        #expect(model.data == nil && model.loadError == APIError.decoding.localizedDescription)
    }

    private static func inventory(_ hash: String = "h", imported: [String]) -> Answer {
        .ok(["lockedSha": "a", "contentHash": .string(hash), "skills": [["name": "s1"], ["name": "s2"]], "mcpServers": [],
             "importedComponents": ["skills": .array(imported.map(JSONValue.string)), "mcpServers": []]])
    }

    /// Loads s1 as imported, selects s1 and s2, then saves with the given answers.
    private func save(_ write: Answer, readBack: Answer) async -> (model: PluginComponentsModel, relisted: Int) {
        let server = Server(["getComponents": [Self.inventory(imported: ["s1"]), readBack], "setComponents": [write]])
        let model = PluginComponentsModel(name: "grill")
        await model.load(server.store)
        model.select(PluginImports(skills: ["s1", "s2"], mcpServers: []))
        var relisted = 0
        await model.save(server.store) { relisted += 1 }
        #expect(!model.busy)
        return (model, relisted)
    }

    @Test func aComponentSaveReadsTheInventoryBackWhateverTheAnswer() async {
        let both = ["s1", "s2"]
        let saved = await save(.ok(["importedComponents": ["skills": ["s1", "s2"], "mcpServers": []]]), readBack: Self.inventory(imported: both))
        #expect(saved.model.saved && saved.model.error == nil && saved.relisted == 1)

        // A lost answer whose write landed counts as saved.
        let landed = await save(.lost, readBack: Self.inventory(imported: both))
        #expect(landed.model.saved && landed.model.error == nil && landed.relisted == 1)
        let notLanded = await save(.lost, readBack: Self.inventory(imported: ["s1"]))
        #expect(!notLanded.model.saved && notLanded.model.error == "The connection was lost" && notLanded.relisted == 0)
        #expect(notLanded.model.selected.skills == both)

        // A refusal on an unchanged tree keeps the choices; on a changed one it asks for a new review.
        let refused = await save(.refused("Busy"), readBack: Self.inventory(imported: ["s1"]))
        #expect(!refused.model.saved && refused.model.error == "Busy" && refused.relisted == 0)
        #expect(refused.model.selected.skills == both)
        let stale = await save(.refused("Stale"), readBack: Self.inventory("h2", imported: ["s1"]))
        #expect(stale.model.error == PluginComponentsModel.staleMessage && stale.relisted == 1)
        #expect(stale.model.selected.skills == ["s1"])

        let unread = await save(.ok(["importedComponents": ["skills": ["s1", "s2"], "mcpServers": []]]), readBack: .refused("Gone"))
        #expect(unread.model.error == "Components saved, but refreshing failed: Gone. Reopen to read the saved selection." && unread.relisted == 1)
        let unconfirmed = await save(.refused("Busy"), readBack: .lost)
        #expect(unconfirmed.model.error == "Could not confirm the saved selection: The connection was lost. Reopen to refresh before retrying.")
        #expect(unconfirmed.relisted == 0)
    }

    @Test func aRefusedPreviewInstallOrCommandShowsItsReason() async {
        let preview: JSONValue = ["kind": "plugin", "preview": [
            "source": ["url": "https://github.com/o/r.git", "ref": "main"], "method": ["kind": "skills"], "lockedSha": "a", "consentDigest": "d",
            "manifest": ["name": "r"],
        ]]
        let server = Server(["preview": [.refused("Not found"), .ok(.null), .ok(preview)], "install": [.refused("Exists"), .ok(.null)],
                             "skillsCliCommand": [.refused("Bad source"), .ok(["command": "npx skills"])]])
        let s = server.store
        let add = PluginAddModel()
        add.input = "o/r"
        await add.preview(nil, s)
        #expect(add.error == "Not found" && add.preview == nil && !add.busy)
        await add.preview(nil, s)
        #expect(add.error == APIError.decoding.localizedDescription && !add.busy)
        await add.preview(nil, s)
        #expect(add.error == nil && add.preview != nil && !add.busy)
        #expect(await add.install(s) == false)
        #expect(add.error == "Exists" && !add.busy)
        #expect(await add.install(s))
        #expect(add.error == nil && !add.busy)

        let cli = PluginSkillsCliModel(source: "o/r", skills: ["a"])
        await cli.show(s)
        #expect(cli.error == "Bad source" && cli.command == nil && !cli.loading)
        await cli.show(s)
        #expect(cli.error == nil && cli.command == "npx skills" && !cli.loading)
    }
}
