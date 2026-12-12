import Testing
@testable import Xum

/// Mirrors bashCollapsedSummary.test.ts.
struct BashSummaryTests {
    private let command = "sleep 30 && tail -30 /tmp/develop.log"

    private func build(_ intent: String?, displayName: String? = "Test command", mode: BashSummaryMode = .intentCommand) -> BashCollapsedSummary {
        .build(script: command, modelIntent: intent, displayName: displayName, mode: mode)
    }

    @Test func unknownOrMissingPreferenceIsIntentAndCommand() {
        #expect(BashSummaryMode(preference: nil) == .intentCommand)
        #expect(BashSummaryMode(preference: "loud") == .intentCommand)
        #expect(BashSummaryMode(preference: "intent") == .intent)
        #expect(BashSummaryMode(preference: "command") == .command)
    }

    @Test func intentAndCommandWhenIntentIsPresent() {
        #expect(build("waiting for the dev instance to start")
            == .intentCommand(intent: "Waiting for the dev instance to start", command: command))
    }

    @Test func honorsCommandOnlyAndIntentOnlyModes() {
        #expect(build("waiting for the dev instance to start", mode: .command) == .command(command))
        #expect(build("waiting for the dev instance to start", mode: .intent) == .intent("Waiting for the dev instance to start"))
    }

    @Test func intentOnlyFallsBackToDisplayNameThenBashCommand() {
        #expect(build(nil, displayName: "Dev server readiness", mode: .intent) == .intent("Dev server readiness"))
        #expect(build(command, displayName: command, mode: .intent) == .intent("Bash command"))
        #expect(build(nil, displayName: nil, mode: .intent) == .intent("Bash command"))
    }

    @Test func fallsBackToTheCommandWhenIntentIsMissingBlankOrRepeatsIt() {
        #expect(build(nil) == .command(command))
        #expect(build("   ") == .command(command))
        #expect(build(command.uppercased()) == .command(command))
    }

    @Test func readsTheToolInput() {
        let t = ToolCall(id: "1", name: "bash", input: ["script": .string(command), "model_intent": "checking logs", "display_name": "Logs"],
                         state: .done)
        #expect(BashCollapsedSummary.of(t, mode: .intentCommand) == .intentCommand(intent: "Checking logs", command: command))
    }

    @Test func showsABashOnlyCallsDescriptionAsItsIntent() {
        let t = ToolCall(id: "1", name: "bash", input: ["command": .string(command), "description": "checking logs", "async_after_ms": 0],
                         state: .done)
        #expect(BashCollapsedSummary.of(t, mode: .intentCommand) == .intentCommand(intent: "Checking logs", command: command))
        #expect(BashCollapsedSummary.of(t, mode: .intent) == .intent("Checking logs"))
    }

    @Test func aFlatCallsDescriptionAliasIsOnlyItsName() {
        let t = ToolCall(id: "1", name: "bash", input: ["script": .string(command), "description": "Logs", "timeout_secs": 60],
                         state: .done)
        #expect(BashCollapsedSummary.of(t, mode: .intentCommand) == .command(command))
        #expect(BashCollapsedSummary.of(t, mode: .intent) == .intent("Logs"))
    }

    @Test func stripsEchoedCommandAndDurationSuffixes() {
        #expect(BashIntent.sanitize("waiting for the dev instance to start using `\(command)` for 30.1s", command: command)
            == "Waiting for the dev instance to start")
    }

    @Test func keepsAUsingClauseThatNamesAnotherCommand() {
        #expect(BashIntent.sanitize("Checking output using cat /tmp/develop.log", command: command)
            == "Checking output using cat /tmp/develop.log")
    }

    @Test func stripsOnlyTheLastRedundantUsingClause() {
        #expect(BashIntent.sanitize("checking health using the API using curl localhost:8080/health", command: "curl localhost:8080/health")
            == "Checking health using the API")
    }

    @Test func nilWhenStrippingRemovesEverything() {
        #expect(BashIntent.sanitize("using `ls`", command: "ls") == nil)
    }

    @Test func secondPassStripsAnExposedSuffix() {
        #expect(BashIntent.sanitize("doing work using ls for 5s for 10s", command: "ls") == "Doing work")
        #expect(BashIntent.sanitize("  waiting\n  for   build ", command: "ls") == "Waiting for build")
    }
}
