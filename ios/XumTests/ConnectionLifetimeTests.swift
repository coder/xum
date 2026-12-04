import Foundation
import Testing
@testable import Xum

@MainActor
struct ConnectionLifetimeTests {
    private struct Down: Error {}

    /// A closing store hands on the text the backend lacks; AppModel gives it to the next store.
    @Test func textAWriteHasNotSavedIsHandedOnAndSavedTextIsNot() async {
        let server = FakeServer()
        var failing = true
        let d = ComposerDraft(workspaceId: "ws", call: { p, b in
            if p == "drafts/update", failing { throw Down() }
            return try await server.call(p, b)
        })
        await d.load()
        d.setText("typed during the outage")
        await d.flush()
        #expect(d.unsavedText == "typed during the outage")
        failing = false
        await d.flush()
        #expect(d.unsavedText == nil)
    }
}
