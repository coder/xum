import Foundation
import Security

/// One generic-password item per server: service `xum.server`, account = server id.
struct KeychainSecretStore: SecretStore {
    /// False when Keychain refused the item; the caller must not act as if it was stored.
    func save(_ secret: String, for id: String) -> Bool {
        let base = query(id)
        let value: [String: Any] = [kSecValueData as String: Data(secret.utf8),
                                    kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        // Update in place: deleting first lost the old secret whenever the add then failed.
        let updated = SecItemUpdate(base as CFDictionary, value as CFDictionary)
        guard updated == errSecItemNotFound else { return updated == errSecSuccess }
        return SecItemAdd(base.merging(value) { $1 } as CFDictionary, nil) == errSecSuccess
    }

    func secret(for id: String) -> String? {
        var q = query(id)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(decoding: d, as: UTF8.self)
    }

    func delete(_ id: String) {
        SecItemDelete(query(id) as CFDictionary)
    }

    private func query(_ id: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "xum.server", kSecAttrAccount as String: id]
    }
}
