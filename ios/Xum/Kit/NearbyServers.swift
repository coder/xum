import Foundation
import Network
import Observation

/// Xum servers advertised on the local network (`_mux-api._tcp`, docs/01 §9), browsed only while
/// a screen that shows them is open. The first browse triggers the system's local-network prompt.
@Observable
final class NearbyServers {
    struct Service: Identifiable, Equatable, Sendable {
        /// The Bonjour instance name, `xum-<hostname>` unless the server sets its own.
        var name: String
        var url: URL?
        var version: String?
        var id: String { name }
    }

    static let serviceType = "_mux-api._tcp"

    private(set) var services: [Service] = []
    /// The user denied local-network access: the section hides.
    private(set) var denied = false
    /// Every resolved service, so the store can re-find a saved server on a new port.
    var onResolved: ((Service) -> Void)?

    private var browser: NWBrowser?
    private var resolvers: [String: NWConnection] = [:]
    private var users = 0
    /// No browse runs while this is set (the demo is current), so the demo never causes the
    /// local-network prompt. Screens still count: the browse starts once it clears.
    var suspended = false { didSet { sync() } }
    var isBrowsing: Bool { browser != nil }

    func start() {
        users += 1
        sync()
    }

    func stop() {
        users = max(users - 1, 0)
        sync()
    }

    private func sync() {
        if users > 0, !suspended { browse() } else { end() }
    }

    private func browse() {
        guard browser == nil else { return }
        let b = NWBrowser(for: .bonjourWithTXTRecord(type: Self.serviceType, domain: nil), using: .tcp)
        b.stateUpdateHandler = { [weak self] state in
            MainActor.assumeIsolated { self?.handle(state) }
        }
        b.browseResultsChangedHandler = { [weak self] results, _ in
            MainActor.assumeIsolated { self?.update(results) }
        }
        browser = b
        b.start(queue: .main)
    }

    private func end() {
        guard browser != nil else { return }
        browser?.cancel()
        browser = nil
        resolvers.values.forEach { $0.cancel() }
        resolvers = [:]
        // A service is resolved only when first seen; one kept from this browse would hide the
        // new port of a desktop that relaunched before the next one.
        services = []
    }

    private func handle(_ state: NWBrowser.State) {
        switch state {
        case .failed(let error), .waiting(let error):
            if case .dns(let code) = error, code == -65570 { denied = true } // kDNSServiceErr_PolicyDenied
        case .ready:
            denied = false
        default:
            break
        }
    }

    private func update(_ results: Set<NWBrowser.Result>) {
        var next: [Service] = []
        for result in results {
            guard case .service(let name, _, _, _) = result.endpoint else { continue }
            var version: String?
            if case .bonjour(let txt) = result.metadata { version = txt["version"] }
            let known = services.first { $0.name == name }
            next.append(Service(name: name, url: known?.url, version: version))
            if known?.url == nil { resolve(name, result.endpoint) }
        }
        services = next.sorted { $0.name < $1.name }
        for name in resolvers.keys where !next.contains(where: { $0.name == name }) {
            resolvers.removeValue(forKey: name)?.cancel()
        }
    }

    /// Bonjour gives a service name; a short-lived connection reports the host and port it reached.
    private func resolve(_ name: String, _ endpoint: NWEndpoint) {
        guard resolvers[name] == nil else { return }
        let params = NWParameters.tcp
        let c = NWConnection(to: endpoint, using: params)
        resolvers[name] = c
        c.stateUpdateHandler = { [weak self, weak c] state in
            MainActor.assumeIsolated {
                guard let self, let c else { return }
                switch state {
                case .ready:
                    if case .hostPort(let host, let port) = c.currentPath?.remoteEndpoint {
                        self.resolved(name, host: host, port: port.rawValue)
                    }
                    c.cancel()
                case .failed, .cancelled:
                    self.resolvers[name] = nil
                default:
                    break
                }
            }
        }
        c.start(queue: .main)
    }

    private func resolved(_ name: String, host: NWEndpoint.Host, port: UInt16) {
        // Drop a scope suffix such as `%en0`.
        func unscoped(_ s: String) -> String { s.split(separator: "%").first.map(String.init) ?? s }
        let text: String
        switch host {
        case .ipv4(let a): text = unscoped("\(a)")
        case .ipv6(let a): text = "[\(unscoped("\(a)"))]"
        case .name(let n, _): text = n
        @unknown default: return
        }
        guard let url = URL(string: "http://\(text):\(port)/"),
              let i = services.firstIndex(where: { $0.name == name }) else { return }
        services[i].url = url
        onResolved?(services[i])
    }
}
