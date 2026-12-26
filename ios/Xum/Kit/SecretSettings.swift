import Foundation

/// Settings > Secrets (SecretsSection.tsx): the whole list of a scope is edited and saved at once.
enum SecretSettings {
    enum Value: Equatable {
        case literal(String)
        /// `{secret: KEY}`: a project secret that takes a global secret's value.
        case reference(String)

        var isNonEmpty: Bool {
            switch self {
            case let .literal(s), let .reference(s): !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
        }
    }

    struct Secret: Identifiable {
        /// Rows are keyed by identity, so removing one cannot reveal or restore another's value.
        let id = UUID()
        var key: String
        var value: Value
        var injectAll = false
        /// The marker of the stored value (savedSecretMarker in secrets.ts), which an emptied field returns to.
        var saved: String?
        /// The plaintext typed before switching to a global reference, restored on switching back.
        var stashedLiteral: String?

        init(key: String = "", value: Value = .literal(""), injectAll: Bool = false) {
            self.key = key
            self.value = value
            self.injectAll = injectAll
        }

        init?(_ v: JSONValue) {
            guard let key = v["key"]?.string else { return nil }
            if let s = v["value"]?.string {
                value = .literal(s)
                saved = SecretSettings.isSavedMarker(s) ? s : nil
            } else if let r = v["value"]?["secret"]?.string { value = .reference(r) } else { return nil }
            self.key = key
            injectAll = v["injectAll"]?.bool == true
        }

        var json: JSONValue {
            var o: [String: JSONValue] = ["key": .string(key)]
            switch value {
            case let .literal(s): o["value"] = .string(s)
            case let .reference(r): o["value"] = ["secret": .string(r)]
            }
            if injectAll { o["injectAll"] = true }
            return .object(o)
        }

        /// The text of the value field: a stored value shows as empty, because the server never returns it.
        var typed: String {
            get { if case let .literal(s) = value, !SecretSettings.isSavedMarker(s) { s } else { "" } }
            set { value = .literal(newValue.isEmpty ? saved ?? "" : newValue) }
        }

        var isSaved: Bool { if case let .literal(s) = value { SecretSettings.isSavedMarker(s) } else { false } }

        /// secretsEqual compares key, value and injectAll only.
        func sameContent(_ other: Secret) -> Bool { key == other.key && value == other.value && injectAll == other.injectAll }
    }

    private static let savedPrefix = "xum-saved-secret:"
    static func isSavedMarker(_ s: String) -> Bool { s.hasPrefix(savedPrefix) }

    /// The rows after a save: the typed values are stored now, so only their markers stay.
    static func afterSave(_ secrets: [Secret]) -> [Secret] {
        secrets.map { s in
            guard case .literal = s.value else { return s }
            var next = Secret(key: s.key, value: .literal(savedPrefix + s.key), injectAll: s.injectAll)
            next.saved = savedPrefix + s.key
            return next
        }
    }

    static func parse(_ v: JSONValue?) -> [Secret] { (v?.array ?? []).compactMap(Secret.init) }

    static func equal(_ a: [Secret], _ b: [Secret]) -> Bool {
        a.count == b.count && zip(a, b).allSatisfy { $0.sameContent($1) }
    }

    /// Keys are upper-cased as typed, for the env variable convention.
    static func normalizedKey(_ typed: String) -> String { typed.uppercased() }

    /// Save drops rows without a key or a value.
    static func valid(_ secrets: [Secret]) -> [Secret] {
        secrets.filter { !$0.key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.value.isNonEmpty }
    }

    /// updateSecretValueKind: Value restores the stashed plaintext; Global stashes it and points at
    /// the first global key.
    static func switchKind(_ s: Secret, toGlobal: Bool, globalKeys: [String]) -> Secret {
        var next = s
        if !toGlobal {
            if case .reference = s.value { next.value = .literal(s.stashedLiteral ?? "") }
            return next
        }
        guard case let .literal(text) = s.value else { return next }
        next.stashedLiteral = text
        next.value = .reference(globalKeys.first ?? "")
        return next
    }

    /// The keys a reference can pick: a key no longer among the globals stays first so it shows.
    static func availableKeys(_ referenced: String, _ sortedGlobalKeys: [String]) -> [String] {
        !referenced.isEmpty && !sortedGlobalKeys.contains(referenced) ? [referenced] + sortedGlobalKeys : sortedGlobalKeys
    }

    /// localeCompare with base sensitivity.
    static func sortedKeys(_ keys: [String]) -> [String] {
        keys.sorted { $0.compare($1, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedAscending }
    }
}

enum SecretCalls {
    static func get(_ projectPath: String?) -> SettingsCall {
        SettingsCall("secrets/get", .object(projectPath.map { ["projectPath": .string($0)] } ?? [:]))
    }
    static func injectedGlobals(_ projectPath: String) -> SettingsCall { SettingsCall("secrets/getInjectedGlobals", ["projectPath": .string(projectPath)]) }
    static func update(_ projectPath: String?, _ secrets: [SecretSettings.Secret]) -> SettingsCall {
        var body: [String: JSONValue] = ["secrets": .array(secrets.map(\.json))]
        if let projectPath { body["projectPath"] = .string(projectPath) }
        return SettingsCall("secrets/update", .object(body))
    }
}
