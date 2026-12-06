import Foundation
import Testing
@testable import Xum

/// The web's inlineSkillReferences.test.ts and inlineSkillSuggestions.test.ts cases.
struct InlineSkillsTests {
    private func names(_ text: String) -> [String] { InlineSkills.candidates(text).map(\.name) }

    private let skills = [
        InvocableSkill(name: "tdd", description: "Test first", scope: "global"),
        InvocableSkill(name: "deep-review", description: "Review deeply", scope: "project"),
        InvocableSkill(name: "hidden", description: "Model only", scope: "project", userInvocable: false),
        InvocableSkill(name: "rfc-review", description: "Review an RFC", scope: "global", pluginName: "pstack"),
    ]

    @Test func referencesNeedABoundaryAndASkillName() {
        #expect(InlineSkills.candidates("Use $tdd") == [.init(name: "tdd", range: 4..<8)])
        #expect(names("$tdd and $deep-review") == ["tdd", "deep-review"])
        #expect(names("$tdd $tdd") == ["tdd", "tdd"])
        #expect(names("($tdd) $tdd, $tdd.") == ["tdd", "tdd", "tdd"])
        for text in ["foo$tdd", "$100", "$PATH", "$-bad", "$$tdd", "_$tdd", "$tdd_notes"] {
            #expect(names(text).isEmpty, "\(text)")
        }
        // One trailing hyphen is punctuation.
        #expect(InlineSkills.candidates("$bad-") == [.init(name: "bad", range: 0..<4)])
    }

    @Test func codeIsNeverAReference() {
        for text in ["use `$tdd` here", "use ``$tdd`` here", "use ```$tdd``` here", "``code with `single` backtick `$tdd` ``",
                     "``$tdd`", "```\n$tdd\n```", "```\n```notclosing\n$tdd\n```", " ```\n$tdd\n ```", "   ```\n$tdd\n   ```",
                     "~~~ts\n$tdd\n~~~", "~~~~\n$tdd\n~~~~"] {
            #expect(names(text).isEmpty, "\(text)")
        }
        #expect(names("`a` $tdd `b`") == ["tdd"])
        #expect(names("```\n$inside\n``` \t  \n$outside") == ["outside"])
        #expect(names("    ```\n$tdd\n    ```") == ["tdd"])
        #expect(names("```\n$tdd\n  ```\n$outside") == ["outside"])
        #expect(names("```\n$tdd\n~~~\n$deep-review\n```\n$outside") == ["outside"])
        #expect(names("$tdd `$nope` $deep-review") == ["tdd", "deep-review"])
        #expect(names("```\r\n$tdd\r\n```\r\n$outside") == ["outside"])
    }

    @Test func qualifiedReferencesKeepTheirBarePrefix() {
        #expect(InlineSkills.candidates("Use $pstack:tdd, $a.b:c-d. $tdd: $pstack:") == [
            .init(name: "pstack:tdd", range: 4..<15, fallback: "pstack"),
            .init(name: "a.b:c-d", range: 17..<25, fallback: "a"),
            .init(name: "tdd", range: 27..<31),
            .init(name: "pstack", range: 33..<40),
        ])
        #expect(InlineSkills.candidates("$pstack:tdd_notes and $tdd_notes") == [.init(name: "pstack", range: 0..<7)])
    }

    @Test func theMenuFollowsTheTokenAtTheCaret() {
        #expect(InlineSkills.token(in: "Use $td", cursor: 7) == .init(partial: "td", range: 4..<7))
        #expect(InlineSkills.token(in: "$", cursor: 1) == .init(partial: "", range: 0..<1))
        #expect(InlineSkills.token(in: "Use $tdd more", cursor: 6) == .init(partial: "tdd", range: 4..<8))
        #expect(InlineSkills.token(in: "$tdd", cursor: -1) == nil)
        #expect(InlineSkills.token(in: "$tdd", cursor: 5) == nil)
        #expect(InlineSkills.token(in: "use `$td` here", cursor: 8) == nil)
        #expect(InlineSkills.token(in: "```\n$td\n```", cursor: 7) == nil)
        #expect(InlineSkills.token(in: "Use $pstack:", cursor: 12) == .init(partial: "pstack:", range: 4..<12))
        #expect(InlineSkills.token(in: "$pstack:t", cursor: 9)?.partial == "pstack:t")
        #expect(InlineSkills.token(in: "$tdd.", cursor: 5) == nil)
        #expect(InlineSkills.token(in: "Use $td.", cursor: 7)?.partial == "td")
        #expect(InlineSkills.token(in: "cost $5", cursor: 7) == nil)
        #expect(InlineSkills.token(in: "a$b", cursor: 3) == nil)
    }

    @Test func theMenuListsInvocableSkillsBySegmentPrefix() {
        #expect(InlineSkills.suggestions("", skills: skills).map(\.display) == ["$tdd", "$deep-review", "$rfc-review"])
        #expect(InlineSkills.suggestions("rev", skills: skills).map(\.replacement) == ["$deep-review", "$rfc-review"])
        #expect(InlineSkills.suggestions("hid", skills: skills).isEmpty)
    }

    @Test func aPickReplacesTheTokenAndAddsASpaceOnlyWhereNeeded() {
        let pick = InlineSkills.suggestions("tdd", skills: skills)[0]
        func apply(_ text: String, _ cursor: Int) -> (String, Int) {
            let r = InlineSkills.apply(pick, token: InlineSkills.token(in: text, cursor: cursor)!, to: text)
            return (r.text, r.cursor)
        }
        #expect(apply("Use $t", 6) == ("Use $tdd ", 9))
        #expect(apply("Use $t then", 6) == ("Use $tdd then", 8))
        #expect(apply("($t)", 3) == ("($tdd)", 5))
        #expect(apply("$tx more", 2) == ("$tdd more", 4))
        // The whole token goes, also the part after the caret.
        #expect(apply("$tword", 2) == ("$tdd ", 5))
    }

    @Test func sendingNamesEachKnownInvocableSkillOnce() {
        let refs = InlineSkills.refs(in: "Use $tdd, then $deep-review and $tdd again; not $hidden, `$tdd2` or $nope", skills: skills)
        #expect(refs == [.init(skillName: "tdd", scope: "global", source: "inline"),
                         .init(skillName: "deep-review", scope: "project", source: "inline")])
    }

    @Test func qualifiedNamesPickThePluginsSkillOrFallBackToProse() {
        let listed = skills + [InvocableSkill(name: "other:tdd", description: "Shadowed", scope: "global")]
        // A winning plugin skill listed bare, a shadowed one listed qualified, and prose after a bare skill.
        #expect(InlineSkills.refs(in: "$pstack:rfc-review $other:tdd $tdd:notes", skills: listed).map(\.skillName)
            == ["pstack:rfc-review", "other:tdd", "tdd"])
        // For a known plugin the user meant one of its skills: no fallback to a bare `pstack`.
        let pstackSkill = listed + [InvocableSkill(name: "pstack", description: "A bare skill", scope: "global")]
        #expect(InlineSkills.refs(in: "$pstack:missing", skills: pstackSkill).isEmpty)
        // A plugin is known by any listed skill, also one the user cannot invoke.
        let modelOnly = [InvocableSkill(name: "pstack", description: "A bare skill", scope: "global"),
                         InvocableSkill(name: "tdd", description: "Model only", scope: "global", userInvocable: false, pluginName: "pstack")]
        #expect(InlineSkills.refs(in: "$pstack:tdd $pstack:missing", skills: modelOnly).isEmpty)
    }

    /// A long pasted message with many code spans: the scan stays linear (a quadratic one took
    /// seconds before Send returned).
    @Test func scanningALongMessageStaysFast() {
        let text = String(repeating: "`code` text ", count: 20_000) + "$tdd"
        let start = ContinuousClock.now
        #expect(names(text) == ["tdd"])
        #expect(ContinuousClock.now - start < .seconds(2))
    }

    @Test func refsJoinTheMessagesMetadataAndASlashRefWins() {
        let inline = InlineSkills.refs(in: "/tdd fix it with $deep-review and $tdd", skills: skills)
        #expect(InlineSkills.metadata(nil, adding: []) == nil)
        #expect(InlineSkills.metadata(nil, adding: inline)
            == ["type": "normal", "agentSkillRefs": [["skillName": "deep-review", "scope": "project", "source": "inline"],
                                                     ["skillName": "tdd", "scope": "global", "source": "inline"]]])
        let slash = SlashCommands.skillMetadata(skills[0], rawCommand: "/tdd fix it with $deep-review and $tdd", arguments: "fix it")
        let merged = InlineSkills.metadata(slash, adding: inline)
        #expect(merged?["type"] == "agent-skill")
        #expect(merged?["agentSkillRefs"] == [["skillName": "tdd", "scope": "global", "source": "slash"],
                                              ["skillName": "deep-review", "scope": "project", "source": "inline"]])
    }

    @Test func aCompactFollowUpCarriesTheRefs() {
        let refs = [InlineSkills.Ref(skillName: "tdd", scope: "global", source: "inline")]
        let body = SlashCommands.compactionRequest(workspaceId: "ws", maxOutputTokens: nil, model: nil, continueMessage: "use $tdd", attachments: [],
                                                   base: ["model": "anthropic:sonnet", "agentId": "exec"], compactDefaults: nil, skillRefs: refs)
        let followUp = body["options"]?["muxMetadata"]?["parsed"]?["followUpContent"]
        #expect(followUp?["muxMetadata"] == ["type": "normal", "agentSkillRefs": [["skillName": "tdd", "scope": "global", "source": "inline"]]])
        // Not on the compaction request, whose own snapshots the summary would swallow.
        #expect(body["options"]?["muxMetadata"]?["agentSkillRefs"] == nil)
    }

    @Test func theListKeepsEachSkillsPlugin() {
        let list = InvocableSkill.list(["skills": [["name": "rfc-review", "scope": "global", "description": "d", "pluginName": "pstack"]]])
        #expect(list.first?.pluginName == "pstack")
    }
}
