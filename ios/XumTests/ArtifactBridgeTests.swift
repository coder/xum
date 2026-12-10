import Foundation
import Testing
import WebKit
@testable import Xum

/// The `window.xum` bridge of HTML artifacts (web artifactBridge.ts, useArtifactInteractions.tsx).
@MainActor
struct ArtifactBridgeTests {
    private final class Loaded: NSObject, WKNavigationDelegate {
        var continuation: CheckedContinuation<Void, Never>?
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            continuation?.resume()
            continuation = nil
        }
    }

    /// Loads `html` with the bridge the way the Artifacts tab does; `received` collects every
    /// message the host accepted.
    private func load(_ html: String, state: JSONValue?, received: @escaping (ArtifactBridge.Message) -> Void) async -> WKWebView {
        let delegate = Loaded()
        var view: WKWebView?
        let host = ArtifactBridge.Host(initialState: state, theme: "dark", onMessage: received)
        await withCheckedContinuation { c in
            delegate.continuation = c
            view = SandboxedWebView.load(html, delegate: delegate, bridge: host)
        }
        return view!
    }

    @Test func pageSeesItsStateBeforeItsScriptsAndPostsSendAndSetState() async throws {
        var messages: [ArtifactBridge.Message] = []
        let page = """
        <!doctype html><p id=early></p><script>
        document.getElementById('early').textContent = window.xum.state.n + ',' + window.xum.theme;
        window.xum.send('Approve the plan', { choice: 2 });
        window.xum.setState({ n: 2 });
        </script>
        """
        let view = await load(page, state: ["n": .number(1)]) { messages.append($0) }
        for _ in 0..<50 where messages.count < 2 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(try await view.evaluateJavaScript("document.getElementById('early').textContent") as? String == "1,dark")
        #expect(messages == [.send(text: "Approve the plan", data: ["choice": .number(2)]), .setState(["n": .number(2)])])
        // The page keeps its own copy at once, as on the web.
        #expect(try await view.evaluateJavaScript("window.xum.state.n") as? Double == 2)
    }

    @Test func messagesFromOtherFramesAndMalformedPostsAreDropped() async throws {
        var messages: [ArtifactBridge.Message] = []
        let page = """
        <!doctype html><script>
        const h = window.webkit.messageHandlers.\(ArtifactBridge.handlerName);
        h.postMessage({ type: 'send', text: 'not a string body' });
        h.postMessage(JSON.stringify({ type: 'send', text: '' }));
        h.postMessage(JSON.stringify({ type: 'send', text: 'x'.repeat(4001) }));
        h.postMessage(JSON.stringify({ type: 'unknown' }));
        const f = document.createElement('iframe');
        document.documentElement.appendChild(f);
        try { f.contentWindow.webkit.messageHandlers.\(ArtifactBridge.handlerName).postMessage(JSON.stringify({ type: 'send', text: 'from a frame' })); } catch (e) {}
        window.xum.send('last');
        </script>
        """
        _ = await load(page, state: nil) { messages.append($0) }
        for _ in 0..<50 where messages.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        try await Task.sleep(for: .milliseconds(100))
        #expect(messages == [.send(text: "last", data: nil)])
    }

    @Test func sizeCapsMatchTheWeb() {
        func send(_ text: String, data: String? = nil) -> ArtifactBridge.Message? {
            let dataPart = data.map { #","data":\#($0)"# } ?? ""
            return ArtifactBridge.message(#"{"type":"send","text":"\#(text)"\#(dataPart)}"#)
        }
        #expect(send(String(repeating: "é", count: 4000)) != nil)
        #expect(send(String(repeating: "é", count: 4001)) == nil)
        let big = "\"" + String(repeating: "a", count: 16 * 1024) + "\""
        #expect(send("ok", data: big) == nil)
        #expect(ArtifactBridge.message(#"{"type":"setState","state":\#(big)}"#) == nil)
        #expect(ArtifactBridge.message(#"{"type":"setState","state":null}"#) == .setState(.null))
    }

    @Test func savedStateKeepsEveryJSONKeyIncludingProto() async throws {
        let page = "<!doctype html><p>x</p>"
        let view = await load(page, state: ["__proto__": ["saved": .bool(true)], "normal": .number(1)]) { _ in }
        let json = try await view.evaluateJavaScript("JSON.stringify(window.xum.state)") as? String
        #expect(JSONValue.parse(Data((json ?? "").utf8)) == ["__proto__": ["saved": .bool(true)], "normal": .number(1)])
    }

    @Test func postsPastTheWebsRateAreDroppedBeforeParsing() async throws {
        var messages: [ArtifactBridge.Message] = []
        let page = """
        <!doctype html><script>
        const h = window.webkit.messageHandlers.\(ArtifactBridge.handlerName);
        for (let i = 0; i < 5; i++) h.postMessage('not json');
        for (let i = 0; i < 30; i++) h.postMessage(JSON.stringify({ type: 'setState', state: { i } }));
        </script>
        """
        _ = await load(page, state: nil) { messages.append($0) }
        try await Task.sleep(for: .milliseconds(300))
        // Malformed posts count too: 20 per second in all.
        #expect(messages.count == ArtifactBridge.maxMessagesPerSecond - 5)
    }

    @Test func rateLimiterOpensAgainAfterItsWindow() {
        var now = ContinuousClock.Instant.now
        var limiter = ArtifactBridge.RateLimiter(now: now)
        let allowed = (0...ArtifactBridge.maxMessagesPerSecond).map { _ in limiter.allow(at: now) }
        #expect(allowed == Array(repeating: true, count: ArtifactBridge.maxMessagesPerSecond) + [false])
        now += .seconds(1)
        let reopened = limiter.allow(at: now)
        #expect(reopened)
    }

    @Test func anOversizedBodyIsDroppedBeforeItIsParsed() {
        let padded = String(repeating: " ", count: ArtifactBridge.rawMaxBytes) + #"{"type":"send","text":"hi"}"#
        #expect(ArtifactBridge.message(padded) == nil)
        #expect(ArtifactBridge.message(#"{"type":"send","text":"hi"}"#) == .send(text: "hi", data: nil))
    }

    // MARK: - Confirm strip

    @Test func aPageSendWaitsForTheUsersArmedTap() async {
        var delivered: [String] = []
        let strip = ArtifactInteractions { text, _ in delivered.append(text) }
        strip.request(text: "first", data: nil)
        // A shown strip is never replaced, so the page cannot swap the text under the finger.
        strip.request(text: "second", data: nil)
        #expect(strip.pending?.text == "first")
        await strip.confirm()
        #expect(delivered.isEmpty, "Send stays disabled until the strip has armed")
        strip.arm(strip.pending!.id)
        await strip.confirm()
        #expect(delivered == ["first"])
        #expect(strip.pending == nil)
        strip.request(text: "third", data: nil)
        strip.dismiss()
        #expect(strip.pending == nil)
        #expect(delivered == ["first"])
    }

    @Test func aFailedSendKeepsTheStripWithItsError() async {
        struct Refused: LocalizedError { var errorDescription: String? { "Workspace is busy" } }
        var fail = true
        var delivered: [String] = []
        let strip = ArtifactInteractions { text, _ in
            if fail { throw Refused() }
            delivered.append(text)
        }
        strip.request(text: "hello", data: ["a": .number(1)])
        strip.arm(strip.pending!.id)
        await strip.confirm()
        #expect(strip.pending?.text == "hello")
        #expect(strip.error == "Workspace is busy")
        fail = false
        await strip.confirm()
        #expect(delivered == ["hello"])
        #expect(strip.error == nil)
    }
}
