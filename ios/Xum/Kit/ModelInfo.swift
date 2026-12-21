import Foundation
import Observation
import Synchronization

/// Model facts read from the server with its built-in models, so a model newer than this app build
/// needs no app update. The tables compiled into the app answer for models no server has described.
nonisolated final class ModelInfo: Observable, Sendable {
    static let shared = ModelInfo()

    struct Facts: Equatable, Sendable {
        var contextWindows: [String: Int] = [:]
        var thinkingLevels: [String: [String]] = [:]
        var aliases = ModelIdentity.compiledAliases
    }

    private let registrar = ObservationRegistrar()
    private let state = Mutex(Facts())

    var facts: Facts {
        registrar.access(self, keyPath: \.facts)
        return state.withLock { $0 }
    }

    /// Windows and levels belong to the model, so they stay after a server switch. An alias can
    /// name another model on another server: each reply replaces the ones it has.
    func merge(_ entries: [ModelSettings.CatalogEntry]) {
        var next = state.withLock { $0 }
        // Servers from before aliases joined the catalog.
        if entries.allSatisfy(\.aliases.isEmpty) { next.aliases.merge(ModelIdentity.compiledAliases) { $1 } }
        for e in entries {
            if let window = e.contextWindowTokens { next.contextWindows[e.id] = window }
            if !e.thinkingLevels.isEmpty { next.thinkingLevels[e.id] = e.thinkingLevels }
            for alias in e.aliases { next.aliases[alias] = e.id }
        }
        guard next != state.withLock({ $0 }) else { return }
        registrar.withMutation(of: self, keyPath: \.facts) { state.withLock { $0 = next } }
    }
}
