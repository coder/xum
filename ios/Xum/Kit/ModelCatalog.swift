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
    }

    static var picks: [String: Choice] = [:]
}
