import SwiftUI

/// Server > Appearance: the web's General section (src/browser/features/Settings/Sections/GeneralSection.tsx).
/// These are the server's user preferences, shared by Xum on the computer and in browsers.
struct ServerAppearanceSettingsView: View {
    static let themes = ServerTheme.allCases.map { SettingOption(value: $0.rawValue, label: $0.label) }
    static let launch = [
        SettingOption(value: "dashboard", label: "Recent project"),
        SettingOption(value: "new-chat", label: "New chat on recent project"),
        SettingOption(value: "last-workspace", label: "Last visited workspace"),
    ]
    static let density = [SettingOption(value: "normal", label: "Normal"), SettingOption(value: "hyper", label: "Hyper")]
    static let bashSummary = [
        SettingOption(value: "command", label: "Command"),
        SettingOption(value: "intent-command", label: "Intent and command"),
        SettingOption(value: "intent", label: "Intent"),
    ]

    var body: some View {
        ServerSettingsPage(title: "Appearance") { s in
            Section {
                // ThemeContext.tsx:38
                SettingPicker(title: "Theme", detail: "Choose your preferred theme", options: Self.themes,
                              selection: s.preference(["appearance", "theme"])?.string ?? "auto") {
                    await s.setPreference(["appearance", "theme"], .string($0))
                }
                .settingsAnchor(.theme)
                // GeneralSection.tsx:120
                SettingPicker(title: "Launch behavior", detail: "What to show when Xum starts", options: Self.launch,
                              selection: s.preference(["navigation", "launchBehavior"])?.string ?? "dashboard") {
                    await s.setPreference(["navigation", "launchBehavior"], .string($0))
                }
                .settingsAnchor(.launchBehavior)
            } footer: {
                SettingsFooter("Applies to Xum on the computer, in browsers and on this iPhone. This iPhone > Appearance can override the theme here.")
            }
            Section {
                // GeneralSection.tsx:142, :151, :162
                prefSwitch(s, "Flat chat list", "Show all chats in a single list with project avatars instead of project folders.",
                           ["ui", "sidebarFlatMode"], false)
                .settingsAnchor(.flatChatList)
                prefSwitch(s, "Group sidebar workspaces by age",
                           "Collect older workspaces under collapsible \"Older than X days\" sections. When off, all workspaces are listed together.",
                           ["ui", "sidebarAgeGrouping"], true)
                .settingsAnchor(.sidebarAgeGrouping)
                prefSwitch(s, "Hide sub-agents in the sidebar",
                           "Show only top-level workspaces. Parents summarize hidden sub-agent and workflow activity in their status line.",
                           ["ui", "sidebarHideSubAgents"], false)
                .settingsAnchor(.hideSubAgents)
            } header: { SettingsHeader("Sidebar") }
            Section {
                // GeneralSection.tsx:84
                SettingSwitch(title: "Full-width chat transcript",
                              detail: "Let messages use the full chat pane instead of the default readable column.",
                              isOn: s.bool(.chatTranscriptFullWidth)) { await s.setToggle(.chatTranscriptFullWidth, $0) }
                .settingsAnchor(.fullWidthTranscript)
                // useTranscriptDensity.ts:5
                SettingPicker(title: "Transcript density",
                              detail: "Control how much detail the transcript shows. Hyper collapses completed work into expandable summaries.",
                              options: Self.density,
                              selection: s.preference(["appearance", "transcriptDensity"])?.string ?? "normal") {
                    await s.setPreference(["appearance", "transcriptDensity"], .string($0))
                }
                .settingsAnchor(.transcriptDensity)
                // GeneralSection.tsx:196
                SettingPicker(title: "Collapsed bash summaries",
                              detail: "Choose whether collapsed bash tools show the raw command, the model's intent, or both.",
                              options: Self.bashSummary,
                              selection: s.preference(["appearance", "bashCollapsedSummaryMode"])?.string ?? "intent-command") {
                    await s.setPreference(["appearance", "bashCollapsedSummaryMode"], .string($0))
                }
                .settingsAnchor(.collapsedBashSummary)
            } header: { SettingsHeader("Transcript") }
        }
    }

    private func prefSwitch(_ s: ServerSettingsStore, _ title: String, _ detail: String, _ path: [String], _ fallback: Bool) -> some View {
        SettingSwitch(title: title, detail: detail, isOn: s.preference(path)?.bool ?? fallback) {
            await s.setPreference(path, .bool($0))
        }
    }
}

/// Server > Terminal & editor (TerminalEditorSection.tsx). The terminal and editor rows set how
/// Xum on the computer draws its terminal and opens files; SSH Host and API Debug Logs are server state.
struct TerminalEditorSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var sshHost: String?
    @State private var sshLoaded = false

    static let editors = [
        SettingOption(value: "vscode", label: "VS Code"), SettingOption(value: "cursor", label: "Cursor"),
        SettingOption(value: "zed", label: "Zed"), SettingOption(value: "custom", label: "Custom"),
    ]
    static let positions = [
        SettingOption(value: "top-left", label: "Top left"), SettingOption(value: "top-right", label: "Top right"),
        SettingOption(value: "bottom-left", label: "Bottom left"), SettingOption(value: "bottom-right", label: "Bottom right"),
    ]

    var body: some View {
        ServerSettingsPage(title: "Terminal & editor", load: loadSSHHost) { s in
            let font = s.preference(["appearance", "terminalFontConfig"])
            let badge = TerminalBadge(json: s.preference(["appearance", "terminalBadgeConfig"]))
            Section {
                // TerminalEditorSection.tsx:125: a blank family clears it.
                SettingTextField(title: "Terminal Font", detail: "Set this to a monospace font you like.",
                                 placeholder: "Geist Mono, ui-monospace, monospace",
                                 value: font?["fontFamily"]?.string ?? "") { v in
                    let trimmed = v.trimmingCharacters(in: .whitespaces)
                    await s.setPreference(["appearance", "terminalFontConfig", "fontFamily"], trimmed.isEmpty ? .null : .string(v))
                }
                .settingsAnchor(.terminalFont)
                // :130, positive values only.
                SettingTextField(title: "Terminal Font Size", detail: "Font size for the integrated terminal", placeholder: "13",
                                 value: font?["fontSize"]?.double.map { Self.number($0) } ?? "13", keyboard: .decimalPad) { v in
                    guard let n = Double(v), n.isFinite, n > 0 else { return }
                    await s.setPreference(["appearance", "terminalFontConfig", "fontSize"], .number(n))
                }
                .settingsAnchor(.terminalFontSize)
                // :209
                SettingSwitch(title: "Terminal Badge", detail: "Show a scroll-fixed workspace/tab watermark over the terminal",
                              isOn: badge.enabled) { on in await setBadge(s, badge) { $0.enabled = on } }
                .settingsAnchor(.terminalBadge)
                if badge.enabled {
                    SettingTextField(title: "Terminal Badge Template", detail: "Tokens: {workspace}, {tab}, {project}, {index}",
                                     value: badge.template) { v in await setBadge(s, badge) { $0.template = v } }
                                     .settingsAnchor(.terminalBadge)
                    SettingPicker(title: "Terminal Badge Position", detail: "Corner of the terminal to pin the badge to",
                                  options: Self.positions, selection: badge.position) { v in
                        await setBadge(s, badge) { $0.position = v }
                    }
                    .settingsAnchor(.terminalBadge)
                    // :198, percent 1 to 100 stored as a fraction.
                    SettingTextField(title: "Terminal Badge Opacity", detail: "Percent (1-100)",
                                     value: String(Int((badge.opacity * 100).rounded())), keyboard: .numberPad) { v in
                        guard let p = Double(v), p > 0, p <= 100 else { return }
                        await setBadge(s, badge) { $0.opacity = p / 100 }
                    }
                    .settingsAnchor(.terminalBadge)
                    SettingTextField(title: "Terminal Badge Font Size", detail: "Font size for the badge text",
                                     value: Self.number(badge.fontSize), keyboard: .decimalPad) { v in
                        guard let n = Double(v), n.isFinite, n > 0 else { return }
                        await setBadge(s, badge) { $0.fontSize = n }
                    }
                    .settingsAnchor(.terminalBadge)
                }
            } header: { SettingsHeader("Terminal") }
            Section {
                let editor = s.preference(["appearance", "editorConfig"])
                let kind = editor?["editor"]?.string ?? "vscode"
                let custom = editor?["customCommand"]?.string
                // :313
                SettingPicker(title: "Editor", detail: "Editor to open files in", options: Self.editors, selection: kind) { v in
                    await s.send(SettingsCalls.editor(v, customCommand: custom)) {
                        $0 = $0.mergePatched(with: ["userPreferences": ["appearance": ["editorConfig": ["editor": .string(v)]]]])
                    }
                }
                .settingsAnchor(.editor)
                if kind == "custom" {
                    // :344
                    SettingTextField(title: "Custom Command", detail: "Command to run (path will be appended)",
                                     placeholder: "e.g., nvim", value: custom ?? "") { v in
                        await s.send(SettingsCalls.editor(kind, customCommand: v))
                    }
                    .settingsAnchor(.editor)
                }
                if sshLoaded {
                    // :387, empty clears.
                    SettingTextField(title: "SSH Host", detail: "SSH hostname for 'Open in Editor' deep links",
                                     placeholder: model.servers.currentClient?.baseURL.host() ?? "", value: sshHost ?? "") { v in
                        await setSSHHost(s, v)
                    }
                    .settingsAnchor(.sshHost)
                }
            } header: { SettingsHeader("Editor") }
            Section {
                // :443
                SettingSwitch(title: "API Debug Logs", detail: "Record the full input and output of every AI API call",
                              isOn: s.bool(.llmDebugLogs)) { await s.setToggle(.llmDebugLogs, $0) }
                .settingsAnchor(.apiDebugLogs)
            } header: { SettingsHeader("Debugging") }
        }
    }

    static func number(_ d: Double) -> String { SettingsNumbers.text(d) }

    private func setBadge(_ s: ServerSettingsStore, _ current: TerminalBadge, _ edit: (inout TerminalBadge) -> Void) async {
        var next = current
        edit(&next)
        let call = SettingsCalls.terminalBadge(next)
        await s.send(call) { c in
            if let patch = call.body?["patches"]?[0] { c = c.mergePatched(with: ["userPreferences": patch]) }
        }
    }

    private func loadSSHHost() async {
        guard let client = model.servers.currentClient else { return }
        // TerminalEditorSection.tsx:379
        if let v = try? await client.call(SettingsCalls.getSSHHost.procedure) {
            sshHost = v.string
            sshLoaded = true
        }
    }

    private func setSSHHost(_ s: ServerSettingsStore, _ value: String) async {
        let call = SettingsCalls.setSSHHost(value)
        await s.send(call)
        if s.saveError == nil { sshHost = value.isEmpty ? nil : value } else { await loadSSHHost() }
    }
}

/// Server > Behavior (TasksSection.tsx part "behavior", CompactionStrategySetting.tsx).
struct BehaviorSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var agents: [AgentDescriptor]?

    var body: some View {
        ServerSettingsPage(title: "Behavior", load: loadAgents) { s in
            let tasks = TaskSettings(json: s.config?["taskSettings"])
            Section {
                let current = s.preference(["ai", "globalDefaults", "agentId"])?.string ?? "exec"
                // TasksSection.tsx:893
                SettingPicker(title: "Default new-workspace agent", detail: "New chats start with this agent.",
                              options: AgentChoices.defaultAgentOptions(agents ?? [], current: current), selection: current) {
                    await s.setPreference(["ai", "globalDefaults", "agentId"], .string($0))
                }
                .settingsAnchor(.defaultAgent)
            }
            Section {
                // TasksSection.tsx:877, :881, :887 then the saveConfig autosave.
                SettingNumberField(title: "Max Parallel Agent Tasks", detail: "How many agent tasks can run at once.",
                                   value: tasks.maxParallelAgentTasks, range: TaskSettings.parallelRange) { n in
                    await saveTasks(s, tasks) { $0.maxParallelAgentTasks = n }
                }
                .settingsAnchor(.parallelAgentTasks)
                SettingNumberField(title: "Max Task Nesting Depth", detail: "How deep agent tasks can spawn their own tasks.",
                                   value: tasks.maxTaskNestingDepth, range: TaskSettings.depthRange) { n in
                    await saveTasks(s, tasks) { $0.maxTaskNestingDepth = n }
                }
                .settingsAnchor(.taskNestingDepth)
                SettingSwitch(title: "Plan: Implement replaces conversation with plan",
                              detail: "When enabled, clicking Implement on a plan proposal clears previous messages and shows the plan before switching to Exec.",
                              isOn: tasks.planImplementReplaces) { on in await saveTasks(s, tasks) { $0.planImplementReplaces = on } }
                .settingsAnchor(.planImplement)
            } header: { SettingsHeader("Agent tasks") }
            Section {
                let memory = s.experiment(Experiment.memory)
                let strategy = CompactionStrategy.resolve(continuous: s.experiment(Experiment.continuousCompaction),
                                                          tokenBudget: s.experiment(Experiment.tokenBudget), memory: memory)
                // CompactionStrategySetting.tsx:43
                SettingPicker(title: "Compaction strategy", detail: "How to manage context as conversations grow.",
                              options: CompactionStrategy.allCases.filter { memory || $0 != .tokenBudget }
                                  .map { SettingOption(value: $0.rawValue, label: $0.label) },
                              selection: strategy.rawValue) { v in
                    guard let next = CompactionStrategy(rawValue: v) else { return }
                    await s.send(SettingsCalls.compactionStrategy(next))
                }
                .settingsAnchor(.compactionStrategy)
                // CompactionStrategySetting.tsx TokenBudgetCarrySkillsSetting; missing means off.
                if strategy == .tokenBudget {
                    SettingSwitch(title: "Re-attach invoked skills after a rollover",
                                  detail: "On: the new context window starts with copies of the skills you invoked with /skill or $skill. Off: it only lists the skills the last window loaded, and the agent re-reads the ones it needs.",
                                  isOn: s.preference(["ai", "tokenBudgetCarrySkills"])?.bool ?? false) {
                        await s.setPreference(["ai", "tokenBudgetCarrySkills"], .bool($0))
                    }
                    .settingsAnchor(.compactionStrategy)
                }
            } footer: {
                if s.experiment(Experiment.tokenBudget), s.experiment(Experiment.memory), !s.experiment(Experiment.continuousCompaction),
                   s.experiment(Experiment.programmaticToolCalling), s.experiment(Experiment.rlm) {
                    SettingsFooter("Token Budget is saved but inactive while Programmatic Tool Calling and RLM Mode are both enabled. Disable either in Experiments to use it.")
                        .foregroundStyle(XumColor.warning)
                }
            }
        }
    }

    private func saveTasks(_ s: ServerSettingsStore, _ current: TaskSettings, _ edit: (inout TaskSettings) -> Void) async {
        var next = current
        edit(&next)
        let call = SettingsCalls.taskSettings(next)
        await s.send(call) { c in
            if let t = call.body?["taskSettings"] { c = c.mergePatched(with: ["taskSettings": t]) }
        }
    }

    private func loadAgents() async {
        guard let client = model.servers.currentClient, let discovery = try? SettingsView.agentDiscovery(model) else { return }
        agents = await AgentChoices.load(client, discovery: discovery)
    }
}
