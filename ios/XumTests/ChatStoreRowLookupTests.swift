import Foundation
import Testing
@testable import Xum

@MainActor
struct ChatStoreRowLookupTests {
    private func row(_ seq: Int, _ text: String = "", role: String = "user") -> JSONValue {
        ["id": .string("r\(seq)"), "role": .string(role), "metadata": ["historySequence": .number(Double(seq))],
         "parts": [["type": "text", "text": .string(text.isEmpty ? "m\(seq)" : text)]]]
    }

    private func store(pages: [JSONValue] = []) -> ChatStore {
        var pages = pages
        return ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                         call: { p, _ in p == "workspace/history/loadMore" && !pages.isEmpty ? pages.removeFirst() : .null })
    }

    @Test func eventsReachTheRowsTheyNameAfterOlderRowsArePrepended() async {
        let s = store(pages: [["messages": [row(0), row(1)], "hasOlder": false]])
        s.apply(row(2))
        s.apply(row(3, role: "assistant"))
        s.apply(["type": "caught-up"])
        await s.loadOlder()
        s.apply(row(3, "edited", role: "assistant"))
        s.apply(["type": "stream-start", "messageId": "r4", "historySequence": 4])
        s.apply(["type": "stream-delta", "messageId": "r4", "delta": "live"])

        #expect(s.messages.map(\.id) == ["r0", "r1", "r2", "r3", "r4"])
        #expect(s.messages.map(\.text) == ["m0", "m1", "m2", "edited", "live"])
    }

    @Test func eventsReachTheRowsTheyNameAfterADelete() {
        let s = store()
        for seq in 0..<4 { s.apply(row(seq)) }
        s.apply(["type": "caught-up"])
        s.apply(["type": "delete", "historySequences": [1]])
        s.apply(row(3, "edited"))
        s.apply(row(1, "again"))

        #expect(s.messages.map(\.id) == ["r0", "r2", "r3", "r1"])
        #expect(s.messages.map(\.text) == ["m0", "m2", "edited", "again"])
    }

    /// Each replayed row was looked up by scanning the rows, and the transcript snapshot shared
    /// their buffer, so every row copied all the rows before it: 4,000 rows took 2.6 s in a debug
    /// build. Now it takes tens of milliseconds.
    @Test func aLongReplayTakesTimeInProportionToItsRows() {
        var events: [JSONValue] = []
        for turn in 0..<2000 {
            events.append(row(2 * turn))
            events.append(["id": .string("r\(2 * turn + 1)"), "role": "assistant",
                           "metadata": ["historySequence": .number(Double(2 * turn + 1))],
                           "parts": [["type": "dynamic-tool", "toolCallId": .string("c\(turn)"), "toolName": "bash", "state": "output-available",
                                      "input": ["script": "ls"], "output": ["success": true, "output": "ok", "exitCode": 0]],
                                     ["type": "text", "text": "done"]]])
        }
        let s = store()
        let elapsed = ContinuousClock().measure {
            s.beginReplay()
            for ev in events { s.receive(ev) }
            s.receive(["type": "caught-up"])
        }
        #expect(s.messages.map(\.id) == (0..<4000).map { "r\($0)" })
        #expect(elapsed < .milliseconds(500), "replayed 4,000 rows in \(elapsed)")
    }
}
