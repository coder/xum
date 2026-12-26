import Testing
@testable import Xum

/// Settings > Secrets rules, ported from SecretsSection.tsx.
@MainActor
struct SecretSettingsTests {
    @Test func secretsRoundTripLiteralsReferencesAndInjectAll() {
        let json: JSONValue = [["key": "A", "value": "x", "injectAll": true], ["key": "B", "value": ["secret": "A"]], ["key": "C"]]
        let parsed = SecretSettings.parse(json)
        #expect(parsed.map(\.json) == [["key": "A", "value": "x", "injectAll": true], ["key": "B", "value": ["secret": "A"]]])
    }

    @Test func saveDropsRowsWithoutAKeyOrAValueAndSendsTheScope() {
        let rows = [SecretSettings.Secret(key: "A", value: .literal(" ")), SecretSettings.Secret(key: " ", value: .literal("v")),
                    SecretSettings.Secret(key: "B", value: .reference("")), SecretSettings.Secret(key: "C", value: .literal("v"))]
        let valid = SecretSettings.valid(rows)
        #expect(valid.map(\.key) == ["C"])
        #expect(SecretCalls.update("/p", valid) == SettingsCall("secrets/update", ["projectPath": "/p", "secrets": [["key": "C", "value": "v"]]]))
        #expect(SecretCalls.get(nil) == SettingsCall("secrets/get", [:]))
    }

    @Test func aStoredValueIsKeptUntilItIsReplaced() throws {
        let marker = "xum-saved-secret:A"
        var secret = try #require(SecretSettings.parse([["key": "A", "value": .string(marker)]]).first)
        #expect(secret.isSaved && secret.typed.isEmpty)
        // Typing and emptying the field again must not remove the secret.
        secret.typed = "x"
        #expect(!secret.isSaved && secret.value == .literal("x"))
        secret.typed = ""
        #expect(secret.value == .literal(marker))
        // A renamed row still names the key that holds the value.
        secret.key = "B"
        #expect(SecretSettings.valid([secret]).map(\.json) == [["key": "B", "value": .string(marker)]])
        // After a save the server has the typed value, so the row forgets it.
        secret.typed = "new"
        #expect(SecretSettings.afterSave([secret]).map(\.value) == [.literal("xum-saved-secret:B")])
    }

    @Test func dirtinessIgnoresRowIdentityAndTheStash() {
        var edited = SecretSettings.Secret(key: "A", value: .literal("x"))
        edited.stashedLiteral = "old"
        #expect(SecretSettings.equal([SecretSettings.Secret(key: "A", value: .literal("x"))], [edited]))
        #expect(!SecretSettings.equal([SecretSettings.Secret(key: "A", value: .literal("x"), injectAll: true)], [edited]))
    }

    @Test func switchingToGlobalAndBackRestoresTheTypedValue() {
        let typed = SecretSettings.Secret(key: "A", value: .literal("typed"))
        let global = SecretSettings.switchKind(typed, toGlobal: true, globalKeys: ["G1", "G2"])
        #expect(global.value == .reference("G1"))
        #expect(SecretSettings.switchKind(global, toGlobal: false, globalKeys: []).value == .literal("typed"))
        // Already a reference: Global again keeps the picked key.
        #expect(SecretSettings.switchKind(global, toGlobal: true, globalKeys: ["G2"]).value == .reference("G1"))
    }

    @Test func aReferenceToARemovedGlobalStaysPickable() {
        #expect(SecretSettings.availableKeys("GONE", ["A", "B"]) == ["GONE", "A", "B"])
        #expect(SecretSettings.availableKeys("A", ["A", "B"]) == ["A", "B"])
        #expect(SecretSettings.sortedKeys(["b", "A", "c"]) == ["A", "b", "c"])
    }
}
