import Testing
@testable import Xum

/// Issue #8474: a failed route shows what the server said in words, never its raw body.
struct APIErrorTests {
    private func shown(_ code: Int, _ body: String) -> String { APIError.http(code, body).localizedDescription }

    @Test func aJSONMessageOrErrorStringIsShownAsIs() {
        #expect(shown(400, #"{"defined":false,"code":"BAD_REQUEST","message":"Agent memory is disabled"}"#) == "Agent memory is disabled")
        #expect(shown(500, #"{"error":"simulated failure"}"#) == "simulated failure")
        #expect(shown(500, #""disk full""#) == "disk full")
        #expect(shown(502, "Bad gateway") == "Bad gateway")
    }

    @Test func aBodyWithoutAPlainMessageShowsTheStatusOnly() {
        #expect(shown(500, #"{"error":{"code":"E1","issues":[]}}"#) == "Server error 500")
        #expect(shown(500, #"{"message":""}"#) == "Server error 500")
        #expect(shown(502, "<html><body>Bad Gateway</body></html>") == "Server error 502")
        #expect(shown(500, "") == "Server error 500")
        #expect(shown(500, String(repeating: "x", count: 201)) == "Server error 500")
        #expect(shown(500, "line one\nline two") == "Server error 500")
    }

    @Test func aRefusalOrTransportFailureKeepsItsOwnText() {
        #expect(APIError.plainMessage(APIError.rejected("read-only config")) == "read-only config")
        #expect(APIError.plainMessage(APIError.http(500, #"{"error":"disk full"}"#)) == "disk full")
        #expect(APIError.plainMessage(APIError.http(502, "<html>502</html>")) == nil)
        #expect(APIError.plainMessage(APIError.decoding) == nil)
    }
}
