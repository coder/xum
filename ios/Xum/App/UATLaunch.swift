#if DEBUG
import Foundation

/// DEBUG-only entry for the XumUAT UI tests (`ios/XumUITests`): they pass the mock server in the
/// launch environment so no token travels in a `xum://` link.
enum UATLaunch {
    static func apply(to servers: ServerStore, environment: [String: String] = ProcessInfo.processInfo.environment) {
        guard let raw = environment["XUM_UAT_SERVER_URL"], let comps = URLComponents(string: raw),
              let url = ServerAddress.baseURL(from: comps) else { return }
        // Only the separate UAT bundle may be wiped, so a run cannot drop a person's saved servers.
        if environment["XUM_UAT_RESET"] == "1", Bundle.main.bundleIdentifier?.hasSuffix(".uat") == true {
            for s in servers.servers { servers.forget(s.id) }
        }
        let token = environment["XUM_UAT_TOKEN"].flatMap { $0.isEmpty ? nil : ServerCredential.token($0) }
        // The mock serves plain HTTP; the test run stands in for the user's consent.
        _ = try? servers.save(address: ServerAddress(url: url, allowsPlainHTTP: url.scheme == "http"),
                              name: environment["XUM_UAT_SERVER_NAME"] ?? "UAT mock", version: nil, credential: token)
    }
}
#endif
