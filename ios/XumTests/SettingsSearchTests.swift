import Foundation
import Testing
@testable import Xum

/// The behavior of the Settings search engine and its index (settingsSearch.test.ts, the cases
/// that apply to iOS). Copy is the web's; the tests only check behavior.
struct SettingsSearchTests {
    private func search(
        _ query: String,
        experiments: [String] = [],
        providersConfig: JSONValue? = nil,
        inDemo: Bool = false
    ) -> [SettingsSearchResult] {
        let context = SettingsSearchContext(
            experiments: Set(experiments),
            providers: SettingsSearchContext.providers(providersConfig),
            customProviderIds: SettingsSearchContext.customProviderIds(providersConfig),
            inDemo: inDemo)
        return searchSettings(buildSettingsSearchIndex(context), query)
    }

    private func ids(_ results: [SettingsSearchResult]) -> [String] { results.map(\.entry.id) }

    @Test func anEmptyQueryListsNothing() {
        #expect(search("   ").isEmpty)
    }

    @Test func everyQueryWordMustMatch() {
        let results = ids(search("badge size"))
        #expect(results.contains("setting:terminal-badge-font-size"))
        #expect(!results.contains("setting:terminal-font-size"))
    }

    @Test func matchingIsCaseInsensitiveAndRanksALabelMatchAboveADescriptionMatch() {
        #expect(search("THEME").first?.entry.id == "setting:theme")
    }

    @Test func keywordsFindSettingsWhoseCopyDoesNotUseTheWord() {
        #expect(ids(search("vscode")).contains("setting:editor"))
    }

    @Test func aGroupNameListsItsSectionsNotEverySettingInsideThem() {
        let results = search("security")
        #expect(!results.isEmpty)
        #expect(results.allSatisfy { $0.entry.kind == .section })
        #expect(ids(results).contains("section:sandbox"))
    }

    @Test func aHiddenSectionContributesNoResults() {
        #expect(!ids(search("global memories")).contains("section:memory"))
        #expect(ids(search("global memories", experiments: ["memory"])).contains("section:memory"))
    }

    @Test func theDemoHidesServerAccess() {
        #expect(ids(search("revoke sessions")).contains("setting:server-sessions"))
        #expect(!ids(search("revoke sessions", inDemo: true)).contains("setting:server-sessions"))
        #expect(!ids(search("revoke sessions", inDemo: true)).contains("section:server-access"))
    }

    @Test func sshHostIsListedOnIOS() {
        #expect(ids(search("ssh host")).contains("setting:ssh-host"))
    }

    @Test func settingsOfAnExperimentAppearOnlyWhileItIsOn() {
        #expect(!ids(search("tailscale")).contains("setting:lan-bind"))
        #expect(ids(search("tailscale", experiments: ["configurable-bind-url"])).contains("setting:lan-bind"))
    }

    @Test func aProviderNameOpensProvidersWithThatProviderExpanded() {
        let result = search("anthropic").first { $0.entry.id == "provider:anthropic" }
        #expect(result?.entry.section.page == .providers)
        #expect(result?.entry.expandProvider == "anthropic")
    }

    @Test func aConfiguredCustomProviderIsSearchableByItsDisplayName() {
        let config = JSONValue.object(["corp-llm": .object([
            "isCustom": .bool(true), "providerType": .string("openai-compatible"), "displayName": .string("My Gateway"),
        ])])
        let result = search("my gateway", providersConfig: config).first { $0.entry.kind == .provider }
        #expect(result?.entry.expandProvider == "corp-llm")
    }

    @Test func aFieldInsideAProviderCardOpensThatProviderExpanded() {
        let result = search("service tier").first { $0.entry.id == "setting:openai-service-tier" }
        #expect(result?.entry.expandProvider == "openai")
    }

    @Test func aCustomProviderShadowingABuiltInDropsOnlyTheRowsItsCardLacks() {
        let shadowed = ["coder", "typesafe"]
        // The Anthropic and OpenAI blocks render on a custom card too, so their rows stay searchable.
        #expect(ids(search("chatgpt oauth", providersConfig: Self.shadowing(shadowed))).contains("setting:openai-oauth"))
        // Coder login renders only on the built-in Coder card.
        #expect(ids(search("coder login")).contains("setting:coder-login"))
        #expect(!ids(search("coder login", providersConfig: Self.shadowing(shadowed))).contains("setting:coder-login"))
        let evaluation = ["auto-model-routing"]
        #expect(ids(search("evaluation api key", experiments: evaluation)).contains("setting:evaluation-credential"))
        #expect(!ids(search("evaluation api key", experiments: evaluation, providersConfig: Self.shadowing(shadowed)))
            .contains("setting:evaluation-credential"))
    }

    @Test func theEvaluationKeyResultExpandsTheTypeSafeCardThatHoldsTheField() {
        let result = search("evaluation api key", experiments: ["auto-model-routing"])
            .first { $0.entry.id == "setting:evaluation-credential" }
        #expect(result?.entry.expandProvider == "typesafe")
    }

    @Test func everyProviderFieldLandsOnItsProviderCard() {
        // Fields that render inside a provider card have no row of their own: they must anchor the
        // card, never nil (nil would open the page at its top with nothing highlighted).
        let context = SettingsSearchContext(
            experiments: [],
            providers: SettingsSearchContext.providers(nil),
            customProviderIds: SettingsSearchContext.customProviderIds(nil),
            inDemo: false)
        let entries = buildSettingsSearchIndex(context)
        for entry in entries where entry.kind == .setting {
            if let expand = entry.expandProvider, entry.id != "setting:evaluation-credential" {
                #expect(entry.anchor == .providerCard(expand), "\(entry.id) does not land on its card")
            }
        }
        // Spot-check the entries the web's fallbackAnchorOf covers and this PR dropped before.
        for id in ["setting:coder-login", "setting:coder-model-routing", "setting:bedrock-credentials", "setting:vertex-credentials"] {
            let entry = entries.first { $0.id == id }
            #expect(entry?.anchor != nil, "\(id) has no landing anchor")
        }
    }

    @Test func anAnchoredSubOptionLandsOnItsAlwaysVisibleParentRow() {
        // Terminal badge opacity hides with the badge switch: it anchors the badge row instead.
        let badgeOpacity = search("badge opacity").first { $0.entry.id == "setting:terminal-badge-opacity" }
        #expect(badgeOpacity?.entry.anchor == .terminalBadge)
        // Carry skills hides while token budget is off: it anchors the compaction row instead.
        let carrySkills = search("re-attach skills", experiments: ["tokenBudget"]).first { $0.entry.id == "setting:re-attach-invoked-skills-after-a-rollover" }
        #expect(carrySkills?.entry.anchor == .compactionStrategy)
    }

    @Test func aSubExperimentLandsOnItsParentRowAndATopLevelOneOnItself() {
        let consolidation = search("memory consolidation").first { $0.entry.id == "experiment:memory-consolidation" }
        #expect(consolidation?.entry.anchor == .experimentRow("memory"))
        let artifacts = search("status page").first { $0.entry.id == "experiment:artifacts-status-page-agent" }
        #expect(artifacts?.entry.anchor == .experimentRow("artifacts"))
        let bashOnly = search("bash only").first { $0.entry.id == "experiment:bash-only" }
        #expect(bashOnly?.entry.anchor == .experimentRow("bash-only"))
    }

    @Test func aProviderFieldLandsOnItsProviderCardAndTheTypeSafeRowOnItself() {
        let tier = search("service tier").first { $0.entry.id == "setting:openai-service-tier" }
        #expect(tier?.entry.anchor == .providerCard("openai"))
        let evaluation = search("evaluation api key", experiments: ["auto-model-routing"])
            .first { $0.entry.id == "setting:evaluation-credential" }
        #expect(evaluation?.entry.anchor == .evaluationCredential)
    }

    @Test func experimentsAreSearchable() {
        #expect(search("agent memory").contains { $0.entry.kind == .experiment })
    }

    @Test func resultsGroupBySectionBestSectionFirst() {
        let groups = groupSettingsSearchResults(search("font"))
        #expect(groups.first?.section.page == .terminal)
        #expect(Set(groups.map(\.section.page)).count == groups.count)
    }

    /// A providers config whose named ids are configured custom providers (shadowing built-ins).
    private static func shadowing(_ ids: [String]) -> JSONValue {
        JSONValue.object(Dictionary(uniqueKeysWithValues: ids.map { id in
            (id, JSONValue.object([
                "isCustom": .bool(true), "providerType": .string("openai-compatible"), "displayName": .string(id),
            ]))
        }))
    }

    @Test func splitHighlightsMarksEveryOccurrenceOfEveryQueryWordKeepingTheOriginalCase() {
        #expect(splitHighlights("Terminal Font Size", "size font") == [
            HighlightSegment(text: "Terminal ", match: false),
            HighlightSegment(text: "Font", match: true),
            HighlightSegment(text: " ", match: false),
            HighlightSegment(text: "Size", match: true),
        ])
    }

    @Test func splitHighlightsKeepsSurrogatePairsWholeAroundAMatch() {
        let segments = splitHighlights("🚀 Gateway", "gateway")
        #expect(segments.map(\.text).joined() == "🚀 Gateway")
        #expect(segments == [
            HighlightSegment(text: "🚀 ", match: false),
            HighlightSegment(text: "Gateway", match: true),
        ])
    }

    @Test func splitHighlightsMapsLowercaseExpansionBackToTheOriginalCharacters() {
        // İ lowercases to two UTF-16 units, which shifts every later match offset: the emoji
        // after it must still be found in the original text and the text must stay whole.
        let segments = splitHighlights("İ🚀 Gateway", "🚀")
        #expect(segments.map(\.text).joined() == "İ🚀 Gateway")
        #expect(segments == [
            HighlightSegment(text: "İ", match: false),
            HighlightSegment(text: "🚀", match: true),
            HighlightSegment(text: " Gateway", match: false),
        ])
    }

    @Test func anEmptyQueryLeavesTheTextWhole() {
        #expect(splitHighlights("Theme", "") == [HighlightSegment(text: "Theme", match: false)])
    }
}