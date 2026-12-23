import Foundation

/// One `agents.list` entry (src/common/orpc/schemas/agentDefinition.ts).
struct AgentDescriptor: Identifiable, Hashable, Sendable {
    enum Scope: String, Sendable { case builtIn = "built-in", project, global }

    var id: String
    var name: String
    var description: String?
    var scope: Scope
    var uiSelectable: Bool
    /// `uiColor` when it is a hex color; other CSS values fall back to the agent's default.
    var colorHex: String?
    var subagentRunnable = false
    /// The agent whose AI settings this one inherits (`aiSettingsBase`, else `base`).
    var aiBase: String?
    /// The definition's own `ai.model` (`aiDefaults.model`), possibly an alias.
    var definitionModel: String?
    /// The `ai` layers a run resolves (`aiLayers`): its own, then each base's, child to root.
    var aiLayers: AILayers?

    struct AILayers: Hashable, Sendable {
        struct Ancestor: Hashable, Sendable { let agentId: String; let model: String? }
        let targetModel: String?
        let ancestors: [Ancestor]
    }

    init?(json: JSONValue) {
        guard let id = json["id"]?.string else { return nil }
        self.id = id
        name = json["name"]?.string ?? id
        description = json["description"]?.string
        scope = Scope(rawValue: json["scope"]?.string ?? "") ?? .builtIn
        uiSelectable = json["uiSelectable"]?.bool ?? false
        colorHex = json["uiColor"]?.string.flatMap { $0.wholeMatch(of: /#?[0-9A-Fa-f]{6}/) != nil ? $0 : nil }
        subagentRunnable = json["subagentRunnable"]?.bool ?? false
        aiBase = json["aiSettingsBase"]?.string ?? json["base"]?.string
        definitionModel = json["aiDefaults"]?["model"]?.string
        if let layers = json["aiLayers"], layers.object != nil {
            aiLayers = AILayers(
                targetModel: layers["targetDefinitionAiDefaults"]?["model"]?.string,
                ancestors: (layers["ancestors"]?.array ?? []).compactMap { a in
                    a["agentId"]?.string.map { AILayers.Ancestor(agentId: $0, model: a["definitionAiDefaults"]?["model"]?.string) }
                })
        }
    }

    init(id: String, name: String, description: String? = nil, scope: Scope = .builtIn, uiSelectable: Bool = true, colorHex: String? = nil) {
        self.id = id
        self.name = name
        self.description = description
        self.scope = scope
        self.uiSelectable = uiSelectable
        self.colorHex = colorHex
    }

    /// Until the list loads, or when it fails: Exec and Plan (docs/02 §11).
    static let fallback = [
        AgentDescriptor(id: "exec", name: "Exec", description: "Implement changes in the repository"),
        AgentDescriptor(id: "plan", name: "Plan", description: "Create a plan before coding"),
    ]

    /// The agent menu's two sections: selectable built-ins, then custom agents (project or yours).
    /// Agent id -> declared base id, for AgentDefaults' base-chain inheritance.
    static func bases(_ agents: [AgentDescriptor]?) -> [String: String] {
        Dictionary((agents ?? []).compactMap { a in a.aiBase.map { (a.id, $0) } }, uniquingKeysWith: { a, _ in a })
    }

    static func menuSections(_ agents: [AgentDescriptor]?) -> (builtIn: [AgentDescriptor], custom: [AgentDescriptor]) {
        let selectable = (agents.map { $0.isEmpty ? fallback : $0 } ?? fallback).filter(\.uiSelectable)
        return (selectable.filter { $0.scope == .builtIn }, selectable.filter { $0.scope != .builtIn })
    }

    static func selection(_ current: String, preferred: String, afterDiscovery agents: [AgentDescriptor]?) -> String {
        guard let agents else { return current }
        let menu = menuSections(agents)
        let ids = (menu.builtIn + menu.custom).map(\.id)
        if ids.contains(current) { return current }
        return ids.contains(preferred) ? preferred : ids.first ?? "exec"
    }

    /// The tag beside a custom agent, by where its file lives.
    var tag: String? {
        switch scope {
        case .builtIn: nil
        case .project: "Project"
        case .global: "Yours"
        }
    }
}
