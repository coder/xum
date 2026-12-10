import Foundation

/// The composer model picker's list and search (docs/02 §5.2).
enum ModelCatalog {
    /// `displayName` of each provider in src/common/constants/providers.ts.
    static let providerNames: [String: String] = [
        "anthropic": "Anthropic", "openai": "OpenAI", "google": "Google", "google-vertex": "Google Vertex AI",
        "xai": "xAI", "meta": "Meta", "deepseek": "DeepSeek", "moonshotai": "Moonshot AI", "zai": "Z.ai",
        "openrouter": "OpenRouter", "github-copilot": "GitHub Copilot", "coder": "Coder", "bedrock": "Bedrock",
        "ollama": "Ollama",
    ]

    static func providerName(_ provider: String) -> String { providerNames[provider] ?? provider }

    /// ModelSelector.tsx: one flat list in the server's order. A query keeps the models whose id
    /// or alias contains it (modelFilter.ts), or whose display name does.
    static func filtered(_ catalog: [String], query: String) -> [String] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return catalog }
        return catalog.filter { id in
            if id.lowercased().contains(q) || ModelName.display(id).lowercased().contains(q) { return true }
            let canonical = ModelIdentity.normalizeToCanonical(id)
            return ModelIdentity.aliases.contains { $0.value == canonical && $0.key.contains(q) }
        }
    }

    /// The web names the provider only on rows whose model name another row shares.
    static func sharedNames(_ models: [String]) -> Set<String> {
        var seen: Set<String> = []
        var shared: Set<String> = []
        for id in models {
            let name = ModelName.modelPart(id)
            if !seen.insert(name).inserted { shared.insert(name) }
        }
        return shared
    }
}

/// The last agent, model and thinking picked in each chat, kept for the app session so a pick
/// survives leaving the chat before the first send stores it on the workspace (docs/02 §5.2).
@MainActor
enum ComposerChoiceMemory {
    struct Choice: Equatable {
        var agent: String
        var model: String?
        var thinking: ThinkingLevel
        /// The resolved reasoning, speed and Auto choices under the picks.
        var selection = AgentDefaults.Selection()
        /// A deliberate speed pick (a speed row tap) rides the next send's aiSelectionIntent
        /// so the backend pins the tier on agent-task workspaces and a reawakening keeps it.
        var tierPicked = false
        /// A deliberate model, thinking or reasoning pick rides the next send the same way
        /// (aiSelectionIntent.ts marks each field the picker touched).
        var modelPicked = false
        var thinkingPicked = false
        var reasoningPicked = false
        /// A deliberate model, thinking or reasoning pick rides the next send the same way
        /// (aiSelectionIntent.ts marks each field the picker touched).
        /// What a send with this pick carried, and the saved settings it was made over; nil while unsent.
        var sent: Sent?

        struct Sent: Equatable {
            var model: String
            var thinking: ThinkingLevel
            /// What the send carried for speed; a speed-only pick must not retire until the
            /// saved settings show it, or a matching send would revert the tier on failure.
            var serviceTier: String?
            var reasoningMode: String?
            var savedBefore: JSONValue
        }
    }

    static var picks: [String: Choice] = [:]

    /// consumeAiSelectionIntent: a send with `pick` (the pick it was made from) over the saved
    /// `agentId` and `aiSettingsByAgent` marks it sent, unless a newer pick replaced it meanwhile.
    static func markSent(_ workspaceId: String, pick: Choice?, model: String, thinking: ThinkingLevel,
                         agentId: String?, aiSettingsByAgent: JSONValue?) {
        guard let pick, picks[workspaceId] == pick else { return }
        picks[workspaceId]?.sent = Choice.Sent(model: model, thinking: thinking, serviceTier: pick.selection.serviceTier,
                                               reasoningMode: pick.selection.reasoningMode,
                                               savedBefore: saved(agentId, aiSettingsByAgent))
        retireIfSaved(workspaceId, agentId: agentId, aiSettingsByAgent: aiSettingsByAgent)
    }

    /// getAiSelectionIntentForSendOptions: each field the user deliberately picked rides the send
    /// with a true flag, while the sent value still equals the pick. An Auto-routed dimension was
    /// not deliberately picked for this send (the web deletes it for that send), and a one-shot
    /// skips the intent in ChatStore.send like the web's skipAiSettingsPersistence. nil when
    /// nothing pins.
    static func aiSelectionIntent(pick: Choice?, sentModel: String, sentThinking: ThinkingLevel,
                                  sentReasoning: String?, sentTier: String?,
                                  autoModelRouting: Bool, autoThinkingLevel: Bool) -> JSONValue? {
        guard let pick else { return nil }
        var intent: [String: JSONValue] = [:]
        if pick.modelPicked, pick.model == sentModel { intent["model"] = .bool(true) }
        if pick.thinkingPicked, pick.thinking == sentThinking { intent["thinkingLevel"] = .bool(true) }
        if pick.reasoningPicked, pick.selection.reasoningMode == sentReasoning { intent["reasoningMode"] = .bool(true) }
        if pick.tierPicked, pick.selection.serviceTier == sentTier { intent["serviceTier"] = .bool(true) }
        if autoModelRouting { intent["model"] = nil }
        if autoThinkingLevel { intent["thinkingLevel"] = nil }
        return intent.isEmpty ? nil : .object(intent)
    }

    /// setWorkspaceAiMetadata: a sent pick retires once the saved settings show what it carried,
    /// or change at all after it (the send, or a newer choice made elsewhere, was saved), so
    /// changes made elsewhere apply again. Returns whether it retired one.
    @discardableResult
    static func retireIfSaved(_ workspaceId: String, agentId: String?, aiSettingsByAgent: JSONValue?) -> Bool {
        guard let pick = picks[workspaceId], let sent = pick.sent else { return false }
        let bucket = aiSettingsByAgent?[pick.agent]
        let shown = agentId == pick.agent && bucket?["model"]?.string == sent.model
            && bucket?["thinkingLevel"]?.string == sent.thinking.rawValue
            && bucket?["serviceTier"]?.string == sent.serviceTier
        guard shown || saved(agentId, aiSettingsByAgent) != sent.savedBefore else { return false }
        picks[workspaceId] = nil
        return true
    }

    private static func saved(_ agentId: String?, _ aiSettingsByAgent: JSONValue?) -> JSONValue {
        [agentId.map(JSONValue.string) ?? .null, aiSettingsByAgent ?? .null]
    }
}
