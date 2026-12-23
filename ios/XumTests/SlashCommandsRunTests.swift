import Foundation
import Testing
@testable import Xum

/// The slash commands the app runs beyond /clear and /compact, as the web's chatCommands.ts
/// runs them (#8400), and the caret after a menu pick (#8422).
@MainActor
struct SlashCommandsRunTests {
    private func parse(_ text: String) -> SlashCommands.Command? { SlashCommands.parse(text, skills: []) }

    private func store(_ server: FakeServer) -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                  call: { try await server.call($0, $1) })
    }

    @Test func commandsParseAsTheWebParsesThem() {
        #expect(parse("/model sonnet") == .modelSet("anthropic:claude-sonnet-5-6"))
        #expect(parse("/model openai:gpt-x") == .modelSet("openai:gpt-x"))
        #expect(parse("/model nope") == .invalid(SlashCommands.invalidModelFormat))
        #expect(parse("/plan") == .planShow)
        #expect(parse("/fork") == .fork(startMessage: nil))
        #expect(parse("/fork  try this\nand that ") == .fork(startMessage: "try this\nand that"))
        #expect(parse("/new fix the tests") == .new(startMessage: "fix the tests"))
        #expect(parse("/idle 12") == .idle(hours: 12))
        #expect(parse("/idle off") == .idle(hours: nil))
        #expect(parse("/idle 0.5") == .invalid("'0.5' is not valid for /idle. Usage: /idle <hours>|off"))
        #expect(parse("/heartbeat 30") == .heartbeat(minutes: 30))
        #expect(parse("/heartbeat 2") == .invalid("'2' is not valid for /heartbeat. Usage: /heartbeat <minutes>|off"))
        #expect(parse("/heartbeat") == .invalid("/heartbeat requires arguments. Usage: /heartbeat <minutes>|off"))
        #expect(parse("/workflow ./w.js {\"n\":1}") == .workflow(scriptPath: "./w.js", args: ["n": 1]))
        #expect(parse("/workflow ./w.js do it") == .invalid(SlashCommands.workflowFreeformArgs))
        #expect(parse("/debug-llm-request") == .debugLlmRequest)
        #expect(parse("/dream") == .dream)
        // Still web-only.
        #expect(parse("/vim") == .unavailable("/vim is not available in the iOS app."))
    }

    @Test func idleCleanupRequiresOneWholeIntervalOrOff() {
        #expect(parse("/idlecleanup 1") == .idleCleanup(hours: 1))
        #expect(parse("/idlecleanup 720") == .idleCleanup(hours: 720))
        #expect(parse("/idlecleanup off") == .idleCleanup(hours: nil))
        for input in ["", "1.5", "2h", "+3", "721", "1 2", "off 1"] {
            guard case .invalid? = parse("/idlecleanup \(input)") else {
                Issue.record("Accepted /idlecleanup \(input)")
                continue
            }
        }
    }

    /// /plan open edits the plan in the computer's editor, so the phone refuses it instead of
    /// showing the plan or calling it an unknown command; plain /plan still shows it.
    @Test func planOpenIsRefusedWhilePlanShowsThePlan() {
        guard case .unavailable? = parse("/plan open") else {
            Issue.record("/plan open parsed as \(String(describing: parse("/plan open")))")
            return
        }
        #expect(parse("/plan") == .planShow)
        #expect(parse("/plan edit") == .invalid("Unknown command: /plan edit"))
    }

    /// registry.ts parseSideCommand: /btw is /side, and neither takes a message.
    @Test func sideAndBtwOpenASideChatWithoutArguments() {
        #expect(parse("/side") == .side)
        #expect(parse("  /btw  ") == .side)
        #expect(parse("/side what is this?") == .invalid("'what is this?' is not valid for /side. Usage: /side"))
        #expect(parse("/btw what is this?") == .invalid("'what is this?' is not valid for /btw. Usage: /btw"))
    }

    /// SIDE_CHAT_DISALLOWED_COMMAND_KEYS: a side chat cannot start work or change its workspace,
    /// invalid parses included; model picks, one-shots and skills still run there.
    @Test func aSideChatRefusesTheWebsWorkspaceCommands() {
        for text in ["/clear", "/compact", "/fork x", "/new", "/side", "/btw now", "/plan", "/heartbeat 30", "/idle 2", "/idlecleanup 2", "/workflow ./w.js", "/goal x", "/dream"] {
            #expect(SlashCommands.refusedInSideChat(text), "\(text)")
        }
        for text in ["/model sonnet", "/sonnet hi", "/debug-llm-request", "/code-review", "hello /fork"] {
            #expect(!SlashCommands.refusedInSideChat(text), "\(text)")
        }
    }

    @Test func gatedCommandsShowOnlyWithTheirExperiments() {
        func shown(_ experiments: Set<String>) -> [String] {
            SlashCommands.suggestions("/", skills: [], plugins: [], experiments: experiments).map(\.id)
        }
        #expect(!shown([]).contains("command:dream"))
        #expect(!shown(["memory"]).contains("command:dream"))
        #expect(shown(["memory", "memory-consolidation"]).contains("command:dream"))
        let fork = SlashCommands.suggestions("/fo", skills: [], plugins: []).first
        #expect(fork?.id == "command:fork")
        #expect(fork?.available == true)
    }

    @Test func modelArgumentsSuggestAliases() {
        let rows = SlashCommands.suggestions("/model son", skills: [], plugins: [])
        #expect(rows.map(\.replacement) == ["/model sonnet"])
        #expect(SlashCommands.suggestions("/model sonnet x", skills: [], plugins: []).isEmpty)
    }

    /// #8422: after a pick, typing continues after the picked text.
    @Test func aPickPutsTheCaretAfterTheCommand() throws {
        let compact = try #require(SlashCommands.suggestions("/comp", skills: [], plugins: []).first)
        let picked = SlashCommands.apply(compact)
        var text = picked.text
        text.insert("x", at: text.index(text.startIndex, offsetBy: picked.cursor))
        #expect(text == "/compact x")
    }

    @Test func modelSetChecksTheProviderAndAddsACustomModel() {
        let providers: JSONValue = ["openai": ["models": ["gpt-a", ["id": "gpt-b"]]]]
        #expect(SlashCommands.modelSet("nope:x", providers: providers, providersLoadFailed: false) == .refuse("Unknown provider \"nope\""))
        #expect(SlashCommands.modelSet("nope:x", providers: nil, providersLoadFailed: true)
            == .refuse("Could not verify provider \"nope\": backend unreachable. Please retry."))
        #expect(SlashCommands.modelSet("anthropic:claude-sonnet-5-6", providers: providers, providersLoadFailed: false) == .apply(save: nil))
        #expect(SlashCommands.modelSet("openai:gpt-b", providers: providers, providersLoadFailed: false) == .apply(save: nil))
        #expect(SlashCommands.modelSet("openai:gpt-c", providers: providers, providersLoadFailed: false)
            == .apply(save: ("openai", ["gpt-a", ["id": "gpt-b"], "gpt-c"])))
    }

    @Test func idleAndHeartbeatWriteTheSettingAndSayWhat() async {
        let server = FakeServer()
        server.answers["workspace/heartbeat/get"] = ["enabled": false, "message": "Check in"]
        let s = store(server)
        await s.setIdle(hours: 12, projectPath: "/p", typed: "/idle 12")
        #expect(server.bodies("projects/idleCompaction/set") == [["projectPath": "/p", "hours": 12]])
        #expect(s.commandNotice?.text == "Idle compaction set to 12 hours")
        await s.setIdleCleanup(hours: 24, projectPath: "/p", typed: "/idlecleanup 24")
        await s.setIdleCleanup(hours: nil, projectPath: "/p", typed: "/idlecleanup off")
        #expect(server.bodies("projects/idleCleanup/set") == [
            ["projectPath": "/p", "hours": 24, "mode": "idle"],
            ["projectPath": "/p", "hours": .null, "mode": "manual"],
        ])
        await s.setHeartbeat(minutes: 30, typed: "/heartbeat 30")
        await s.setHeartbeat(minutes: nil, typed: "/heartbeat off")
        #expect(server.bodies("workspace/heartbeat/set") == [
            ["workspaceId": "ws", "enabled": true, "intervalMs": 1_800_000, "message": "Check in"],
            ["workspaceId": "ws", "enabled": false, "message": "Check in"],
        ])
        #expect(s.commandNotice?.text == "Heartbeat disabled")
    }

    @Test func aFailedCommandPutsTheTypedTextBack() async {
        let server = FakeServer()
        server.failures["projects/idleCompaction/set"] = APIError.rejected("Project not found")
        let s = store(server)
        s.draft.setText("/idle 3")
        await s.setIdle(hours: 3, projectPath: "/p", typed: "/idle 3")
        #expect(s.draft.text == "/idle 3")
        #expect(s.lastError == "Project not found")
        #expect(s.commandNotice == nil)
        server.failures = [:]
        await s.setIdle(hours: 3, projectPath: "/p", typed: "/idle 3")
        #expect(s.lastError == nil)
    }

    @Test func workflowStartsInTheBackgroundWithTheSendOptions() async {
        let server = FakeServer()
        let s = store(server)
        await s.startWorkflow(scriptPath: "./w.js", args: ["n": 1], options: ["model": "m"], typed: " /workflow ./w.js {\"n\":1} ")
        #expect(server.bodies("workflows/start") == [[
            "workspaceId": "ws", "scriptPath": "./w.js", "runInBackground": true, "args": ["n": 1],
            "continuationOptions": ["model": "m"], "rawCommand": "/workflow ./w.js {\"n\":1}",
        ]])
        #expect(s.commandNotice?.text == "Workflow ./w.js started")
    }

    @Test func dreamCountsTheAppliedChanges() async {
        let server = FakeServer()
        server.answers["memory/consolidate"] = ["success": true, "data": ["ops": [["applied": true], ["applied": false], ["applied": true]]]]
        let s = store(server)
        await s.dream()
        #expect(s.commandNotice?.text == "Memory consolidated: 2 change(s)")
        server.failures["memory/consolidate"] = APIError.rejected("busy")
        await s.dream()
        #expect(s.lastError == "Memory consolidation failed: busy")
    }

    @Test func planAndLastRequestOpenTheirSheets() async {
        let server = FakeServer()
        server.answers["workspace/getPlanContent"] = ["success": true, "data": ["content": "# Plan", "path": "/x/plans/p.md"]]
        server.answers["workspace/getLastLlmRequest"] = ["success": true, "data": .null]
        let s = store(server)
        await s.showPlan(typed: "/plan")
        #expect(s.commandSheet == .plan(title: "p.md", content: "# Plan"))
        await s.showLastLlmRequest()
        #expect(s.commandSheet == .llmRequest(nil))
        server.failures["workspace/getPlanContent"] = APIError.rejected("ENOENT")
        await s.showPlan(typed: "/plan")
        #expect(s.lastError == "No plan found for this workspace")
    }
}
