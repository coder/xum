import Foundation
import Observation

/// `window.xum` for HTML artifacts (the web's artifactBridge.ts): `send(text, data?)` asks the
/// host to send a chat message, `setState(obj)` persists the page's state per artifact, and
/// `state` holds the persisted state before the page's first script runs.
enum ArtifactBridge {
    static let handlerName = "xumArtifact"
    /// ARTIFACT_SEND_TEXT_MAX_CHARS (JavaScript string length, so UTF-16 units).
    static let sendTextMaxChars = 4000
    /// ARTIFACT_JSON_MAX_BYTES, for send data and state alike.
    static let jsonMaxBytes = 16 * 1024
    /// ARTIFACT_STATE_POST_INTERVAL_MS: the page posts its state at most this often.
    static let statePostIntervalMs = 250
    /// ARTIFACT_BRIDGE_MAX_MESSAGES_PER_SECOND.
    static let maxMessagesPerSecond = 20
    /// Above any body that can pass the caps below (text escaped at 6 bytes a unit, plus data).
    static let rawMaxBytes = 64 * 1024

    /// The web's createBridgeRateLimiter: at most `maxMessagesPerSecond` posts per fixed window.
    struct RateLimiter {
        private var windowStart: ContinuousClock.Instant
        private var count = 0

        init(now: ContinuousClock.Instant = .now) { windowStart = now }

        mutating func allow(at now: ContinuousClock.Instant = .now) -> Bool {
            if now - windowStart >= .seconds(1) {
                windowStart = now
                count = 0
            }
            count += 1
            return count <= ArtifactBridge.maxMessagesPerSecond
        }
    }

    enum Message: Equatable {
        case send(text: String, data: JSONValue?)
        case setState(JSONValue)
    }

    /// What the Artifacts tab gives the page, and where its messages go.
    struct Host {
        var initialState: JSONValue?
        var theme: String
        var onMessage: (Message) -> Void
    }

    /// Parses a message the page posted. The page's script can post anything to the handler,
    /// not only through the shim, so every field is checked here, with the web's caps.
    static func message(_ body: Any) -> Message? {
        guard let text = body as? String, text.utf8.count <= rawMaxBytes, let json = JSONValue.parse(Data(text.utf8)) else { return nil }
        switch json["type"]?.string {
        case "send":
            guard let text = json["text"]?.string, (1...sendTextMaxChars).contains(text.utf16.count) else { return nil }
            let data = json["data"]
            if let data, !fitsCap(data) { return nil }
            return .send(text: text, data: data)
        case "setState":
            guard let state = json["state"], fitsCap(state) else { return nil }
            return .setState(state)
        default:
            return nil
        }
    }

    private static func fitsCap(_ value: JSONValue) -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        return ((try? encoder.encode(value))?.count ?? .max) <= jsonMaxBytes
    }

    /// The shim, run at document start in the main frame. It keeps the handler it found, so a
    /// page that replaces `window.webkit` later cannot redirect the shim's posts.
    static func script(state: JSONValue?, theme: String) -> String {
        // A JSON string for JSON.parse, as the web does: as an object literal, an own
        // `__proto__` key would set the prototype instead of staying a data property.
        let stateJSON = String(decoding: (try? JSONEncoder().encode(state ?? .null)) ?? Data("null".utf8), as: UTF8.self)
        let stateLiteral = String(decoding: (try? JSONEncoder().encode(stateJSON)) ?? Data(#""null""#.utf8), as: UTF8.self)
        let themeJSON = String(decoding: (try? JSONEncoder().encode(theme)) ?? Data(#""dark""#.utf8), as: UTF8.self)
        return """
        (() => {
          const handler = window.webkit.messageHandlers.\(handlerName);
          const post = (message) => handler.postMessage(JSON.stringify(message));
          const theme = \(themeJSON);
          let state = JSON.parse(\(stateLiteral));
          const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
          const announce = () => window.dispatchEvent(new CustomEvent("xumstatechange", { detail: { state: clone(state) } }));
          const api = {};
          Object.defineProperty(api, "theme", { enumerable: true, get: () => theme });
          Object.defineProperty(api, "state", { enumerable: true, get: () => clone(state) });
          // send() only asks: the app shows the message and sends it when the user taps Send.
          api.send = (text, data) => {
            const message = { type: "send", text: String(text) };
            if (data !== undefined) message.data = clone(data);
            post(message);
          };
          let flushTimer = null;
          let lastPostAt = 0;
          const postState = () => { flushTimer = null; lastPostAt = Date.now(); post({ type: "setState", state }); };
          api.setState = (next) => {
            state = clone(next === undefined ? null : next);
            announce();
            if (flushTimer !== null) return;
            const wait = lastPostAt + \(statePostIntervalMs) - Date.now();
            if (wait <= 0) postState(); else flushTimer = setTimeout(postState, wait);
          };
          Object.defineProperty(window, "xum", { value: Object.freeze(api) });
          document.addEventListener("DOMContentLoaded", () => document.documentElement.setAttribute("data-xum-theme", theme));
          if (state !== null) window.addEventListener("load", () => setTimeout(announce, 0), { once: true });
        })();
        """
    }
}

/// The host side of `window.xum.send` (the web's useArtifactInteractions.tsx and
/// ArtifactSendStrip.tsx): a send fills one confirm strip, and nothing is sent until the user
/// taps its Send button.
///
/// SECURITY AUDIT: the web sends a page's message at once during a live click in the page; the
/// phone always asks, since WKWebView gives the app no trusted signal that the user, not the
/// page's script, caused a post. A shown strip is never replaced (also while its send runs), so
/// the page cannot swap the text under the user's finger, and Send arms only after
/// `armDelay`, so a strip that appears under a tap already in progress cannot be confirmed by it.
@Observable
final class ArtifactInteractions {
    struct Pending: Equatable {
        let id: Int
        let text: String
        let data: JSONValue?
    }

    /// CONFIRM_ARM_DELAY_MS.
    static let armDelay = Duration.milliseconds(750)

    private(set) var pending: Pending?
    private(set) var armed = false
    private(set) var sending = false
    private(set) var error: String?
    private var nextId = 1
    private let deliver: (String, JSONValue?) async throws -> Void

    init(deliver: @escaping (String, JSONValue?) async throws -> Void) {
        self.deliver = deliver
    }

    func request(text: String, data: JSONValue?) {
        guard pending == nil else { return }
        pending = Pending(id: nextId, text: text, data: data)
        nextId += 1
        armed = false
        error = nil
    }

    /// Called by the strip once `pending` with this id has been shown for `armDelay`.
    func arm(_ id: Int) {
        if pending?.id == id { armed = true }
    }

    func confirm() async {
        guard let p = pending, armed, !sending else { return }
        sending = true
        defer { sending = false }
        do {
            try await deliver(p.text, p.data)
            pending = nil
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Dismissing while the send runs would let a late failure land on a newer strip.
    func dismiss() {
        guard !sending else { return }
        pending = nil
        error = nil
    }
}
