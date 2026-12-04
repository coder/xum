import Testing
@testable import Xum

/// LAN / VPN access rules, ported from ConfigurableBindUrlControls (ExperimentsSection.tsx).
@MainActor
struct ServerBindSettingsTests {
    private static func status(host: String?, port: Int? = nil, serveWebUi: Bool = false, token: String? = "a b",
                               network: [String] = ["http://100.1.2.3:9999"]) -> ServerBindSettings.Status {
        var v: [String: JSONValue] = ["running": true, "configuredServeWebUi": .bool(serveWebUi), "baseUrl": "http://127.0.0.1:9999",
                                      "networkBaseUrls": .array(network.map(JSONValue.string)),
                                      "tailscaleBindHosts": [["address": "100.1.2.3", "interfaceName": "utun4", "family": "IPv4"]]]
        if let host { v["configuredBindHost"] = .string(host) }
        if let port { v["configuredPort"] = .number(Double(port)) }
        if let token { v["token"] = .string(token) }
        return .init(.object(v))
    }

    @Test func theFormReadsTheConfiguredHostAsTheModeItMatches() {
        #expect(ServerBindSettings.Form(Self.status(host: nil)).hostMode == "localhost")
        #expect(ServerBindSettings.Form(Self.status(host: "localhost")).hostMode == "localhost")
        #expect(ServerBindSettings.Form(Self.status(host: "0.0.0.0")).hostMode == "all")
        #expect(ServerBindSettings.Form(Self.status(host: "100.1.2.3")).hostMode == "tailscale:100.1.2.3")
        let custom = ServerBindSettings.Form(Self.status(host: "192.168.1.5", port: 8080))
        #expect(custom.hostMode == "custom" && custom.customHost == "192.168.1.5")
        #expect(custom.portFixed && custom.fixedPort == "8080")
    }

    @Test func applyValidatesTheHostAndPortLikeTheWeb() {
        var f = ServerBindSettings.Form()
        f.hostMode = "custom"
        f.customHost = "  "
        #expect(ServerBindSettings.apply(f) == .failure(.init(message: "Custom bind host is required.")))
        f.hostMode = "tailscale:100.1.2.3"
        f.portFixed = true
        for (text, message) in [("abc", "Port must be an integer."), ("0", "Port 0 means random. Choose \u{201C}Random\u{201D} instead."),
                                ("70000", "Port must be between 1 and 65535.")] {
            f.fixedPort = text
            #expect(ServerBindSettings.apply(f) == .failure(.init(message: message)))
        }
        // parseInt reads the leading digits.
        f.fixedPort = " 8080abc"
        f.serveWebUi = false
        #expect(ServerBindSettings.apply(f) == .success(SettingsCall("server/setApiServerSettings",
                                                                     ["bindHost": "100.1.2.3", "port": 8080, "serveWebUi": .null])))
    }

    @Test func connectionInfoAddsTheTokenToWebUiUrlsOnlyWhileServing() {
        let off = ServerBindSettings.connectionInfo(Self.status(host: "0.0.0.0"))
        #expect(off.rows.map(\.label) == ["Local docs URL", "Network docs URL", "Auth token"])
        #expect(off.notes.count == 1)
        let on = ServerBindSettings.connectionInfo(Self.status(host: "0.0.0.0", serveWebUi: true, network: []))
        #expect(on.rows.first { $0.label == "Local web UI URL" }?.value == "http://127.0.0.1:9999/?token=a%20b")
        #expect(on.notes.count == 2)
        let noToken = ServerBindSettings.connectionInfo(Self.status(host: nil, serveWebUi: true, token: ""))
        #expect(noToken.rows.first { $0.label == "Network web UI URL" }?.value == "http://100.1.2.3:9999/")
        #expect(!noToken.rows.contains { $0.label == "Auth token" })
    }
}
