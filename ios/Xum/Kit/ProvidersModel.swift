import Foundation
import Observation

/// `providers.getConfig` for the Providers page and its writes. Each write patches the snapshot
/// first, then re-reads it, as the web's store does through `onConfigChanged`.
@MainActor
@Observable
final class ProvidersModel {
    private(set) var providers: JSONValue?
    private var writeError: String?
    private var loadError: String?
    var actionError: String? { writeError ?? loadError }
    private var revision = 0

    func load(_ s: ServerSettingsStore) async {
        guard !Task.isCancelled else { return }
        revision += 1
        let request = revision
        do {
            let snapshot = try await s.perform(ProviderCalls.getConfig)
            guard revision == request, !Task.isCancelled else { return }
            loadError = nil
            providers = snapshot
            s.onProvidersLoaded(snapshot)
        } catch {
            guard revision == request, !Task.isCancelled, !APIClient.isCancellation(error) else { return }
            loadError = error.localizedDescription
        }
    }

    /// Invalidate pre-write reads before patching. Reconcile even a rejected edit before returning.
    @discardableResult
    func write(_ call: SettingsCall, provider: String? = nil, patch: JSONValue? = nil, _ s: ServerSettingsStore) async -> Bool {
        guard !Task.isCancelled else { return false }
        revision += 1
        if let provider, let patch { providers = providers?.mergePatched(with: [provider: patch]) }
        let succeeded: Bool
        do {
            _ = try await s.perform(call)
            writeError = nil
            succeeded = true
        } catch {
            guard !Task.isCancelled, !APIClient.isCancellation(error) else { return false }
            writeError = error.localizedDescription
            succeeded = false
        }
        await load(s)
        return succeeded
    }

    func set(_ provider: String, _ keyPath: [String], _ value: JSONValue, patch: JSONValue? = nil, _ s: ServerSettingsStore) async {
        await write(ProviderCalls.set(provider, keyPath, value), provider: provider, patch: patch, s)
    }

    func displayName(_ provider: String) -> String {
        ProviderSettings.displayName(provider, config: providers)
    }

    func status(_ provider: String) -> String {
        let info = providers?[provider]
        if info?["isEnabled"]?.bool == false { return "Disabled" }
        return info?["isConfigured"]?.bool == true ? "Configured" : "Not configured"
    }
}

extension ProviderSettings {
    /// Built-ins by kind, then the custom providers (ProvidersSection.tsx providerGroups).
    static func groups(_ config: JSONValue?) -> [(title: String, kind: ProviderKind, ids: [String])] {
        let all = config?.object ?? [:]
        func builtIn(_ kind: ProviderKind) -> [String] {
            ProviderDefinitions.order.filter { ProviderDefinitions.all[$0]?.kind == kind && !ProviderSettings.isCustom(all[$0]) }
        }
        let custom = all.keys.filter { ProviderSettings.isCustom(all[$0]) }.sorted()
        return [("Direct Providers", .direct, builtIn(.direct)), ("Gateways", .gateway, builtIn(.gateway)),
                ("Local", .local, builtIn(.local)), ("Custom providers", .custom, custom)]
    }

    static func displayName(_ provider: String, config: JSONValue?) -> String {
        if ProviderSettings.isCustom(config?[provider]) { return config?[provider]?["displayName"]?.string ?? provider }
        return ProviderDefinitions.displayName(provider)
    }
}
