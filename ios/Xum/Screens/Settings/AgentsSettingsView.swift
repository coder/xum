import SwiftUI

/// Server > Agents: per-agent model, reasoning, prompt cache and enablement defaults
/// (TasksSection.tsx part "agents"). Every edit saves `config.saveConfig {agentAiDefaults}`.
struct AgentsSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var all: [AgentDescriptor]?
    @State private var enabledIDs: Set<String>?
    @State private var providers: JSONValue?

    var body: some View {
        ServerSettingsPage(title: "Agents", load: load) { s in
            let defaults = s.config?["agentAiDefaults"]
            let agents = (all?.isEmpty == false ? all : nil) ?? AgentDefaults.fallbackAgents
            let g = AgentGroups.group(agents, defaults: defaults) { s.experiment($0) }
            group("UI agents", g.ui, s, agents)
            let execSubagents = agents.contains { $0.id == "exec" && $0.uiSelectable && $0.subagentRunnable }
            if execSubagents || !g.subagents.isEmpty {
                Section {
                    if execSubagents {
                        NavigationLink {
                            SubagentDefaultsView()
                        } label: {
                            SettingTitle(title: "Exec sub-agents", detail: "Model and reasoning for tasks Exec starts")
                        }
                        .surfaceListRow(minHeight: 60)
                    }
                    rows(g.subagents, s, agents)
                } header: { SettingsHeader("Sub-agents") }
            }
            group("Internal", g.internalAgents, s, agents)
            if !g.unknown.isEmpty {
                Section {
                    ForEach(g.unknown, id: \.self) { id in
                        NavigationLink {
                            AgentDefaultsDetailView(agentId: id, agent: nil, enabled: nil, providers: providers, bases: [:])
                        } label: { SettingTitle(title: id, detail: "Not found on this server") }
                            .surfaceListRow(minHeight: 60)
                    }
                } header: { SettingsHeader("Unknown agents") }
            }
        }
    }

    @ViewBuilder
    private func group(_ title: String, _ list: [AgentDescriptor], _ s: ServerSettingsStore, _ agents: [AgentDescriptor]) -> some View {
        if !list.isEmpty {
            Section {
                rows(list, s, agents)
            } header: { SettingsHeader(title) }
        }
    }

    private func rows(_ list: [AgentDescriptor], _ s: ServerSettingsStore, _ agents: [AgentDescriptor]) -> some View {
                ForEach(list) { agent in
                    NavigationLink {
                        AgentDefaultsDetailView(agentId: agent.id, agent: agent,
                                                enabled: enabledIDs.map { $0.contains(agent.id) } ?? true,
                                                providers: providers,
                                                bases: Dictionary(agents.compactMap { a in a.aiBase.map { (a.id, $0) } }, uniquingKeysWith: { a, _ in a }))
                    } label: {
                        SettingTitle(title: agent.name, detail: summary(agent.id, s))
                    }
                    .surfaceListRow(minHeight: 60)
                }
    }

    private func summary(_ id: String, _ s: ServerSettingsStore) -> String {
        let e = AgentDefaults.entry(s.config?["agentAiDefaults"], id)
        var parts: [String] = []
        if e["autoModelRouting"]?.bool == true { parts.append("Auto") } else if let m = e["modelString"]?.string { parts.append(ModelName.display(m)) }
        if let t = e["thinkingLevel"]?.string { parts.append(t) }
        if e["enabled"]?.bool == false { parts.append("Disabled") }
        return parts.isEmpty ? "Inherit" : parts.joined(separator: " · ")
    }

    /// TasksSection.tsx:738: both lists in parallel; the plain one tells which agents are enabled.
    private func load() async {
        guard let client = model.servers.currentClient, let discovery = try? SettingsView.agentDiscovery(model) else { return }
        var withDisabled = discovery.object ?? [:]
        withDisabled["includeDisabled"] = true
        async let enabled = AgentChoices.load(client, discovery: discovery)
        async let full = AgentChoices.load(client, discovery: .object(withDisabled))
        async let prov = try? client.call("providers/getConfig")
        let (e, f, p) = await (enabled, full, prov)
        all = f ?? e
        enabledIDs = e.map { Set($0.map(\.id)) }
        providers = p
    }
}

/// One agent's defaults.
struct AgentDefaultsDetailView: View {
    @Environment(AppModel.self) private var model
    let agentId: String
    let agent: AgentDescriptor?
    let enabled: Bool?
    let providers: JSONValue?
    let bases: [String: String]

    private var s: ServerSettingsStore { model.serverSettings }

    var body: some View {
        let defaults = s.config?["agentAiDefaults"]
        let e = AgentDefaults.entry(defaults, agentId)
        let autoOn = s.experiment(Experiment.autoModelRouting) && (agent?.uiSelectable ?? true)
        let model = e["modelString"]?.string
        List {
            if let agent, let description = agent.description {
                Section { SettingsFooter(description) }
            }
            if let enabled {
                Section {
                    // TasksSection.tsx:1049, reset :1067
                    let stored = e["enabled"]?.bool
                    SettingSwitch(title: "Enabled", isOn: AgentDefaults.alwaysEnabled.contains(agentId) || (stored ?? enabled)) { on in
                        await save(AgentDefaults.setEnabled(defaults, agentId, on))
                    }
                    .disabled(AgentDefaults.alwaysEnabled.contains(agentId))
                    if stored != nil, !AgentDefaults.alwaysEnabled.contains(agentId) {
                        Button("Reset") { Task { await save(AgentDefaults.setEnabled(defaults, agentId, nil)) } }.surfaceListRow()
                    }
                }
            }
            Section {
                SettingPicker(title: "Model", options: modelOptions(auto: autoOn, current: model),
                              selection: e["autoModelRouting"]?.bool == true ? AgentDefaults.auto : model ?? AgentDefaults.inherit) { v in
                    await save(AgentDefaults.setModel(defaults, agentId, v))
                }
                if agentId != "status_page" {
                    SettingPicker(title: "Reasoning", options: thinkingOptions(auto: autoOn, model: model),
                                  selection: e["autoThinkingLevel"]?.bool == true ? AgentDefaults.auto : e["thinkingLevel"]?.string ?? AgentDefaults.inherit) { v in
                        await save(AgentDefaults.setThinking(defaults, agentId, v))
                    }
                    let mode = e["reasoningMode"]?.string
                    if !AgentDefaults.headless.contains(agentId), e["thinkingLevel"] != nil,
                       AgentDefaults.proAvailable(model, providers: providers) || (mode != nil && mode != "standard") {
                        SettingPicker(title: "Mode", options: modeOptions(mode, model: model), selection: mode ?? "standard") { v in
                            await save(AgentDefaults.setReasoningMode(defaults, agentId, v,
                                                                      baseSuppliesNonStandard: AgentDefaults.baseSuppliesNonStandard(defaults, agentId, bases: bases)))
                        }
                    }
                }
                if !AgentDefaults.headless.contains(agentId), agentId != "status_page" {
                    // TasksSection.tsx:459
                    SettingPicker(title: "Prompt cache", detail: "Anthropic models only",
                                  options: [SettingOption(value: AgentDefaults.inherit, label: "Inherit"),
                                            SettingOption(value: "5m", label: "5 minutes"), SettingOption(value: "1h", label: "1 hour")],
                                  selection: e["cacheTtl"]?.string ?? AgentDefaults.inherit) { v in
                        await save(AgentDefaults.setCacheTTL(defaults, agentId, v))
                    }
                }
            } footer: {
                if let error = s.saveError { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle(agent?.name ?? agentId)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func modeOptions(_ current: String?, model: String?) -> [SettingOption] {
        var o = [SettingOption(value: "standard", label: "Standard")]
        if AgentDefaults.proAvailable(model, providers: providers) || current == "pro" {
            o.append(SettingOption(value: "pro", label: "Pro"))
        }
        if current == "cyber" { o.append(SettingOption(value: "cyber", label: "Cyber")) }
        return o
    }

    private func modelOptions(auto: Bool, current: String?) -> [SettingOption] {
        AgentDefaults.modelOptions(model.modelChoices, auto: auto, current: current)
    }

    private func thinkingOptions(auto: Bool, model: String?) -> [SettingOption] {
        AgentDefaults.thinkingOptions(model: model, auto: auto)
    }

    private func save(_ next: JSONValue) async {
        await s.send(AgentDefaults.saveCall(next)) { c in
            c = c.mergePatched(with: ["agentAiDefaults": .null]).mergePatched(with: ["agentAiDefaults": next])
        }
    }
}

/// Exec's delegated-run profile (TasksSection.tsx:1012).
struct SubagentDefaultsView: View {
    @Environment(AppModel.self) private var model
    private var s: ServerSettingsStore { model.serverSettings }

    var body: some View {
        let defaults = s.config?["agentAiDefaults"]
        let p = AgentDefaults.entry(defaults, "exec")["subagent"]
        List {
            Section {
                SettingPicker(title: "Model",
                              options: [SettingOption(value: AgentDefaults.inherit, label: "Use calling chat's Exec")]
                                  + AgentDefaults.modelOptions(model.modelChoices, auto: false, current: p?["modelString"]?.string).dropFirst(),
                              selection: p?["modelString"]?.string ?? AgentDefaults.inherit) { v in
                    await save(AgentDefaults.setSubagent(defaults, "exec", field: "modelString", v))
                }
                SettingPicker(title: "Reasoning", options: AgentDefaults.thinkingOptions(model: p?["modelString"]?.string, auto: false),
                              selection: p?["thinkingLevel"]?.string ?? AgentDefaults.inherit) { v in
                    await save(AgentDefaults.setSubagent(defaults, "exec", field: "thinkingLevel", v))
                }
                SettingPicker(title: "Mode", options: [
                    SettingOption(value: AgentDefaults.inherit, label: "Inherit"), SettingOption(value: "standard", label: "Standard"),
                    SettingOption(value: "pro", label: "Pro"),
                ] + (p?["reasoningMode"]?.string == "cyber" ? [SettingOption(value: "cyber", label: "Cyber")] : []),
                              selection: p?["reasoningMode"]?.string ?? AgentDefaults.inherit) { v in
                    await save(AgentDefaults.setSubagent(defaults, "exec", field: "reasoningMode", v))
                }
            } footer: {
                SettingsFooter(s.saveError ?? "Inherit follows the calling chat's Exec settings.")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Exec sub-agents")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func save(_ next: JSONValue) async {
        await s.send(AgentDefaults.saveCall(next)) { c in
            c = c.mergePatched(with: ["agentAiDefaults": .null]).mergePatched(with: ["agentAiDefaults": next])
        }
    }
}
