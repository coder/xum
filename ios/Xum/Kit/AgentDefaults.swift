import Foundation

/// Edits of `agentAiDefaults` as the web's Agents page makes them (TasksSection.tsx:897-1073):
/// entries stay sparse and an entry that sets nothing is dropped.
enum AgentDefaults {
    static let inherit = "__inherit__"
    static let auto = "__auto__"
    /// Their Enabled switch is locked on (TasksSection.tsx).
    static let alwaysEnabled: Set<String> = ["exec", "plan", "compact", "mux"]
    /// Raw streamText agents that never take the send path: no Pro/Cyber and no prompt cache.
    static let headless: Set<String> = ["dream", "name_workspace"]

    typealias Entry = [String: JSONValue]

    static func entry(_ defaults: JSONValue?, _ agentId: String) -> Entry {
        defaults?[agentId]?.object ?? [:]
    }

    static func updated(_ defaults: JSONValue?, _ agentId: String, _ edit: (inout Entry) -> Void) -> JSONValue {
        var all = defaults?.object ?? [:]
        var e = all[agentId]?.object ?? [:]
        edit(&e)
        if e.values.allSatisfy(\.isNull) { all.removeValue(forKey: agentId) } else { all[agentId] = .object(e) }
        return .object(all)
    }

    /// Any concrete model (or Inherit) exits Auto; Auto keeps the concrete model as its fallback.
    static func setModel(_ defaults: JSONValue?, _ agentId: String, _ value: String) -> JSONValue {
        updated(defaults, agentId) { e in
            if value == auto { e["autoModelRouting"] = true; return }
            e.removeValue(forKey: "autoModelRouting")
            if value == inherit || value.trimmingCharacters(in: .whitespaces).isEmpty {
                e.removeValue(forKey: "modelString")
            } else {
                e["modelString"] = .string(value)
            }
        }
    }

    /// Inherit resets the whole reasoning config: a kept reasoning mode would be invisible.
    static func setThinking(_ defaults: JSONValue?, _ agentId: String, _ value: String) -> JSONValue {
        updated(defaults, agentId) { e in
            if value == auto { e["autoThinkingLevel"] = true; return }
            e.removeValue(forKey: "autoThinkingLevel")
            if value == inherit {
                // Speed too: its control hides on models without Fast.
                e.removeValue(forKey: "thinkingLevel")
                e.removeValue(forKey: "reasoningMode")
                e.removeValue(forKey: "serviceTier")
            } else {
                e["thinkingLevel"] = .string(value)
            }
        }
    }

    /// Standard is the wire default and stays implicit unless a base agent supplies another mode.
    static func setReasoningMode(_ defaults: JSONValue?, _ agentId: String, _ mode: String, baseSuppliesNonStandard: Bool) -> JSONValue {
        updated(defaults, agentId) { e in
            if mode != "standard" {
                e["reasoningMode"] = .string(mode)
            } else if baseSuppliesNonStandard {
                e["reasoningMode"] = "standard"
            } else {
                e.removeValue(forKey: "reasoningMode")
            }
        }
    }

    static let cacheTTLOptions = [SettingOption(value: inherit, label: "Inherit"),
                                  SettingOption(value: "5m", label: "5 minutes"), SettingOption(value: "1h", label: "1 hour")]

    static func setCacheTTL(_ defaults: JSONValue?, _ agentId: String, _ value: String) -> JSONValue {
        updated(defaults, agentId) { e in
            if value == inherit { e.removeValue(forKey: "cacheTtl") } else { e["cacheTtl"] = .string(value) }
        }
    }

    /// TasksSection.tsx applySubagentSpeed: a pick equal to what the card inherits (a base's
    /// speed, else Standard) clears the field, so turning Fast off under a Fast base saves Standard.
    static func setServiceTier(_ defaults: JSONValue?, _ agentId: String, _ tier: String, inherited: String?) -> JSONValue {
        updated(defaults, agentId) { e in
            if tier == (inherited ?? "default") { e.removeValue(forKey: "serviceTier") } else { e["serviceTier"] = .string(tier) }
        }
    }

    /// The Exec card's delegated speed; the calling chat's speed is unknown, so off means inherit.
    static func setSubagentServiceTier(_ defaults: JSONValue?, _ tier: String) -> JSONValue {
        updated(defaults, "exec") { e in
            var p = e["subagent"]?.object ?? [:]
            if tier == "default" { p.removeValue(forKey: "serviceTier") } else { p["serviceTier"] = .string(tier) }
            if p.isEmpty { e.removeValue(forKey: "subagent") } else { e["subagent"] = .object(p) }
        }
    }

    /// TasksSection.tsx inheritedSubagentSpeed: each declared base's delegated profile, then its
    /// entry. The implicit Exec fallback gives no speed.
    static func inheritedSubagentSpeed(_ defaults: JSONValue?, _ agentId: String, bases: [String: String]) -> String? {
        var visited: Set<String> = [agentId]
        var base = bases[agentId]
        while let b = base, visited.insert(b).inserted {
            if let tier = defaults?[b]?["subagent"]?["serviceTier"]?.string ?? defaults?[b]?["serviceTier"]?.string { return tier }
            base = bases[b]
        }
        return nil
    }

    /// The Speed picker's rows (ThinkingSelector's Fast and Ultrafast toggles) and the row a
    /// stored tier shows: an inactive premium tier reads as Standard.
    static func speedOptions(ultrafast: Bool) -> [SettingOption] {
        [SettingOption(value: "default", label: "Standard"), SettingOption(value: "priority", label: "Fast")]
            + (ultrafast ? [SettingOption(value: "ultrafast", label: "Ultrafast")] : [])
    }

    static func speedSelection(_ tier: String?, ultrafast: Bool) -> String {
        tier == "priority" || (tier == "ultrafast" && ultrafast) ? tier! : "default"
    }

    static func setEnabled(_ defaults: JSONValue?, _ agentId: String, _ enabled: Bool?) -> JSONValue {
        updated(defaults, agentId) { e in
            if let enabled { e["enabled"] = .bool(enabled) } else { e.removeValue(forKey: "enabled") }
        }
    }

    /// The Exec card's delegated-run profile (`entry.subagent`); its Standard stays explicit
    /// because the calling chat's mode is unknown here.
    static func setSubagent(_ defaults: JSONValue?, _ agentId: String, field: String, _ value: String) -> JSONValue {
        updated(defaults, agentId) { e in
            var p = e["subagent"]?.object ?? [:]
            if value == inherit {
                p.removeValue(forKey: field)
                if field == "thinkingLevel" {
                    p.removeValue(forKey: "reasoningMode")
                    p.removeValue(forKey: "serviceTier")
                }
            } else {
                p[field] = .string(value)
            }
            if p.isEmpty { e.removeValue(forKey: "subagent") } else { e["subagent"] = .object(p) }
        }
    }

    /// The composer's model and thinking below the workspace's saved picks
    /// (workspaceAiSettingsSync.ts resolveWorkspaceAiSelection): the agent's Settings defaults,
    /// then the project's defaults, then the global thinking level. `nil` leaves the caller's own fallback.
    static func composerDefaults(_ config: JSONValue?, agentId: String, projectPath: String?,
                                 bases: [String: String]) -> (model: String?, thinking: ThinkingLevel?) {
        let agent = agentDefaults(config, agentId: agentId, bases: bases)
        let ai = config?["userPreferences"]?["ai"]
        let project = projectPath.flatMap { ai?["projectDefaults"]?[$0] }
        return (agent.model ?? ModelIdentity.normalizeModelInput(project?["model"]?.string),
                agent.thinking ?? [project?["thinkingLevel"], ai?["globalDefaults"]?["thinkingLevel"]].lazy
                    .compactMap { $0?.string.flatMap(ThinkingLevel.init(rawValue:)) }.first)
    }

    /// An agent's Settings model and thinking (resolveConfiguredAiDefaults): its entry, then each
    /// declared base's, the closest that sets each field.
    static func agentDefaults(_ config: JSONValue?, agentId: String, bases: [String: String]) -> (model: String?, thinking: ThinkingLevel?) {
        var chain = [agentId]
        while let b = bases[chain[chain.count - 1]], !chain.contains(b) { chain.append(b) }
        let entries = chain.compactMap { config?["agentAiDefaults"]?[$0] }
        return (entries.lazy.compactMap { ModelIdentity.normalizeModelInput($0["modelString"]?.string) }.first,
                entries.lazy.compactMap { $0["thinkingLevel"]?.string.flatMap(ThinkingLevel.init(rawValue:)) }.first)
    }

    /// The closest base that sets the reasoning mode supplies a non-standard one
    /// (TasksSection.tsx `baseChainSuppliesNonStandardMode`).
    static func baseSuppliesNonStandard(_ defaults: JSONValue?, _ agentId: String, bases: [String: String]) -> Bool {
        baseChainValue(defaults, agentId, "reasoningMode", bases: bases).map { $0 != "standard" } ?? false
    }

    /// TasksSection.tsx `resolveBaseChainDefaults`: one field from the closest base that sets it.
    static func baseChainValue(_ defaults: JSONValue?, _ agentId: String, _ field: String, bases: [String: String]) -> String? {
        var visited: Set<String> = [agentId]
        var cursor = agentId
        while true {
            let base = bases[cursor] ?? (cursor == "plan" ? "plan" : "exec")
            if base == cursor || visited.contains(base) { return nil }
            if let v = defaults?[base]?[field]?.string { return v }
            visited.insert(base)
            cursor = base
        }
    }

    /// The model an agent card gates its levels and modes on (TasksSection.tsx:1152): its own
    /// model, else what a run inherits (definition and base layers), else the default model.
    static func effectiveModel(_ defaults: JSONValue?, agentId: String, agent: AgentDescriptor?,
                               bases: [String: String], defaultModel: String) -> String {
        if let own = defaults?[agentId]?["modelString"]?.string { return own }
        let inherited: String?
        if let layers = agent?.aiLayers {
            inherited = inheritedLayerModel(defaults, agentId: agentId, layers: layers)
        } else {
            inherited = ModelIdentity.normalizeModelInput(agent?.definitionModel)
                ?? baseChainValue(defaults, agentId, "modelString", bases: bases)
        }
        return inherited ?? defaultModel
    }

    /// workspaceModeAi.ts resolveInheritedLayerModel over resolveAgentAiSettings' model tiers,
    /// the agent's own Settings model left out: its definition, then each base's Settings and
    /// definition, child to root. A repeated base's Settings rank only at its first hop.
    static func inheritedLayerModel(_ defaults: JSONValue?, agentId: String, layers: AgentDescriptor.AILayers) -> String? {
        var candidates: [String?] = [layers.targetModel]
        var chain: Set<String> = [agentId]
        for ancestor in layers.ancestors {
            if chain.insert(ancestor.agentId).inserted { candidates.append(defaults?[ancestor.agentId]?["modelString"]?.string) }
            candidates.append(ancestor.model)
        }
        for case let raw? in candidates {
            if let model = ModelIdentity.normalizeModelInput(raw) { return model }
        }
        return nil
    }

    /// The Pro and Cyber choices the composer picker offers for a model (ThinkingSelector.tsx).
    /// A deferred model (an Exec sub-agent card without its own model) allows Pro but never
    /// Cyber, which needs the exact model and route.
    static func reasoningModes(model: String?, routing: ProviderRouting) -> (pro: Bool, cyber: Bool) {
        guard let model else { return (true, false) }
        return (ReasoningModes.proAvailable(model, routing: routing),
                ReasoningModes.cyberAccessProgram(model, routing: routing) != nil)
    }

    static func modelOptions(_ catalog: [String], auto: Bool, current: String?) -> [SettingOption] {
        var o = [SettingOption(value: inherit, label: "Inherit")]
        if auto { o.append(SettingOption(value: AgentDefaults.auto, label: "Auto")) }
        var ids = catalog
        if let current, !ids.contains(current) { ids.insert(current, at: 0) }
        return o + ids.map { SettingOption(value: $0, label: ModelName.display($0)) }
    }

    /// A set model limits the levels to its policy; with an inherited model every level is offered
    /// and the send path clamps it, as the web defers the model's capabilities.
    static func thinkingOptions(model: String?, auto: Bool) -> [SettingOption] {
        var o = [SettingOption(value: inherit, label: "Inherit")]
        if auto { o.append(SettingOption(value: AgentDefaults.auto, label: "Auto")) }
        let levels = model.map(ThinkingPolicy.allowedLevels(for:)) ?? ThinkingPolicy.allLevels
        return o + levels.map { SettingOption(value: $0.rawValue, label: $0.label) }
    }

    /// TasksSection.agents.ts `FALLBACK_AGENTS`, for a server without a project to list from.
    static let fallbackAgents: [AgentDescriptor] = [
        ("plan", "Plan", true, true, "plan"), ("exec", "Exec", true, true, nil), ("compact", "Compact", false, false, nil),
        ("desktop", "Desktop", false, true, "exec"), ("explore", "Explore", false, true, "exec"),
        ("name_workspace", "Name Workspace", false, false, nil), ("dream", "Dream", false, false, nil),
        ("status_page", "Status Page", false, false, nil),
    ].map { id, name, ui, sub, base in
        var a = AgentDescriptor(id: id, name: name, uiSelectable: ui)
        a.subagentRunnable = sub
        a.aiBase = base
        return a
    }

    static func saveCall(_ defaults: JSONValue) -> SettingsCall {
        SettingsCall("config/saveConfig", ["agentAiDefaults": defaults])
    }
}

/// How the Agents page groups and hides agents (TasksSection.agents.ts).
enum AgentGroups {
    struct Grouped: Equatable {
        var ui: [AgentDescriptor] = []
        var subagents: [AgentDescriptor] = []
        var internalAgents: [AgentDescriptor] = []
        var unknown: [String] = []
    }

    static func visible(_ agent: AgentDescriptor, experiments: (String) -> Bool) -> Bool {
        switch agent.id {
        case "desktop": experiments("portable-desktop")
        case "dream": experiments(Experiment.memory) && experiments("memory-consolidation")
        case "status_page": experiments(Experiment.artifacts) && experiments("artifacts-agent-interface") && experiments("artifacts-status-page-agent")
        default: true
        }
    }

    static func group(_ agents: [AgentDescriptor], defaults: JSONValue?, experiments: (String) -> Bool) -> Grouped {
        var g = Grouped()
        let sorted = agents.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        for a in sorted where visible(a, experiments: experiments) {
            if a.uiSelectable { g.ui.append(a) } else if a.subagentRunnable { g.subagents.append(a) } else { g.internalAgents.append(a) }
        }
        let known = Set(agents.map(\.id))
        g.unknown = (defaults?.object?.keys.filter { !known.contains($0) } ?? []).sorted()
        return g
    }
}
