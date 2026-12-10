import Foundation
import Testing

/// Xum servers are usually plain HTTP on a LAN or tailnet. ATS decides from the host app's
/// Info.plist before it connects, so a request that ATS refuses fails at once with
/// appTransportSecurityRequiresSecureConnection; any other outcome (refused, timed out, no
/// such host) means ATS let it through. Nothing needs to listen on these addresses.
struct TransportSecurityTests {
    @Test(arguments: [
        "http://100.64.0.1:9/",             // Tailscale CGNAT 100.64.0.0/10
        "http://100.100.16.68:9/",          // a tailnet IP in the middle of the range
        "http://studio.tail1234.ts.net:9/", // MagicDNS name
        "http://192.168.1.10:9/",           // LAN IP
        "http://studio.local:9/",           // Bonjour name
        "http://studio:9/",                 // unqualified name
        "http://xum.example.com:9/",        // a server behind a public name
    ])
    func plainHTTPIsNotRefusedByATS(_ address: String) async {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 2
        config.waitsForConnectivity = false
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        var code: URLError.Code?
        do { _ = try await session.data(from: URL(string: address)!) } catch let e as URLError { code = e.code } catch {}
        #expect(code != .appTransportSecurityRequiresSecureConnection, "ATS refused \(address)")
    }
}
