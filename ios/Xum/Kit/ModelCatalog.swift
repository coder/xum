import Foundation

/// The model sheet's data: provider sections, search and the device's recent picks (docs/02 §5.2).
enum ModelCatalog {
    /// `displayName` of each provider in src/common/constants/providers.ts.
    static let providerNames: [String: String] = [
        "anthropic": "Anthropic", "openai": "OpenAI", "google": "Google", "google-vertex": "Google Vertex AI",
        "xai": "xAI", "meta": "Meta", "deepseek": "DeepSeek", "moonshotai": "Moonshot AI", "zai": "Z.ai",
        "openrouter": "OpenRouter", "github-copilot": "GitHub Copilot", "coder": "Coder", "bedrock": "Bedrock",
        "ollama": "Ollama",
    ]

    static func providerName(_ provider: String) -> String { providerNames[provider] ?? provider }

    struct Section: Identifiable, Equatable {
        var id: String { provider }
        var provider: String
        var models: [String]
        var title: String { ModelCatalog.providerName(provider) }
    }

    /// One section per provider in the order its first model appears, models in catalog order.
    /// A query keeps the matching models of each section; it matches the display name or the id.
    static func sections(_ catalog: [String], query: String = "", display: (String) -> String) -> [Section] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        var out: [Section] = []
        for id in catalog {
            if !q.isEmpty, !id.lowercased().contains(q), !display(id).lowercased().contains(q) { continue }
            let provider = ModelName.provider(id)
            if let i = out.firstIndex(where: { $0.provider == provider }) { out[i].models.append(id) } else { out.append(Section(provider: provider, models: [id])) }
        }
        return out
    }

    /// Up to `limit` recent picks the catalog still has, most recent first.
    static func recent(_ history: [String], catalog: [String], limit: Int) -> [String] {
        Array(history.filter(catalog.contains).prefix(limit))
    }

    static func recording(_ id: String, in history: [String]) -> [String] {
        Array(([id] + history.filter { $0 != id }).prefix(10))
    }
}

/// Models picked on this device, most recent first (the sheet's Recent).
enum RecentModels {
    private static let key = "recentModels"

    static var list: [String] { UserDefaults.standard.stringArray(forKey: key) ?? [] }

    static func record(_ id: String) {
        UserDefaults.standard.set(ModelCatalog.recording(id, in: list), forKey: key)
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
    }

    static var picks: [String: Choice] = [:]
}
