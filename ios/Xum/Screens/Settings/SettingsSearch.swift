import SwiftUI

/// Settings search (issue #8626): the port of the web's Settings search
/// (src/browser/features/Settings/settingsSearch.ts + settingsRegistry.tsx) onto the iOS pages.
/// The scoring and the highlight split must match the web exactly, so a query ranks the same
/// results in the same order on both.

enum SettingsSearchKind: String {
    case section, setting, experiment, provider
}

/// The web's SETTINGS_GROUPS (settingsRegistry.tsx).
enum SettingsSearchGroup: String, CaseIterable {
    case general, agents, models, workspaces, advanced

    var label: String {
        switch self {
        case .general: "General"
        case .agents: "Agents"
        case .models: "Models & tools"
        case .workspaces: "Workspaces & security"
        case .advanced: "Advanced"
        }
    }
}

/// The web's SettingsSectionMeta for one iOS page: nav label, group and search copy.
struct SettingsSearchSection: Identifiable, Hashable {
    let page: SettingsPage
    let label: String
    let group: SettingsSearchGroup
    let description: String
    let keywords: [String]

    var id: SettingsPage { page }
}

extension SettingsPage {
    /// The web's section route id (SETTINGS_SECTION_META ids), which search entry ids reuse.
    var webSectionID: String {
        switch self {
        case .serverAppearance: "general"
        case .terminal: "terminal"
        case .behavior: "behavior"
        case .agents: "tasks"
        case .heartbeat: "heartbeat"
        case .instructions: "instructions"
        case .memory: "memory"
        case .providers: "providers"
        case .models: "models"
        case .mcp: "mcp"
        case .plugins: "plugins"
        case .runtimes: "runtimes"
        case .sandbox: "sandbox"
        case .projectTrust: "security"
        case .secrets: "secrets"
        case .serverAccess: "server-access"
        case .experiments: "experiments"
        case .backup: "backup"
        case .notifications: "notifications"
        }
    }
}

/// The row a search result lands on: the page it opens scrolls the row into view and keeps a
/// tint over it while that focus target is current (SettingsFocusContext.tsx). Cards and
/// experiment rows carry their id, because one page renders many of them.
enum SettingsRowAnchor: Hashable {
    case theme, launchBehavior, flatChatList, sidebarAgeGrouping, hideSubAgents
    case fullWidthTranscript, transcriptDensity, collapsedBashSummary
    case terminalFont, terminalFontSize, terminalBadge, editor, sshHost, apiDebugLogs
    case defaultAgent, parallelAgentTasks, taskNestingDepth, planImplement, compactionStrategy
    case heartbeatTool, heartbeatInterval, heartbeatPrompt, customInstructions
    case globalMemories, dreamCost, dreamEdits, dreamTimeout
    case routePriority, addCustomProvider, bashAiCalls, evaluationCredential
    case modelsFilter, addCustomModel, builtInModels, modelFallbacks, autoRoutingTiers
    case mcpToolSearch, mcpServers, mcpAddServer, pluginsInstalled
    case runtimeScope, defaultIsolation, projectIsolation, workspaceIsolation
    case coderArchive, worktreeArchive, defaultProjectDir
    case agentSandbox, resourceLimits, artifactsCdn, trustedProjects
    case serverSessions, lanBind
    case backupRepository, backupContents, backupAccess, backupPreview
    case providerCard(String)
    case experimentRow(String)
}

/// One search result source: what it is, the page it opens and the copy it matches on.
struct SettingsSearchEntry: Identifiable {
    /// Unique across the index.
    let id: String
    let kind: SettingsSearchKind
    let section: SettingsSearchSection
    let label: String
    let description: String?
    let keywords: [String]
    /// Provider whose card the result lands on when it opens Providers.
    let expandProvider: String?
    /// Row the opened page scrolls to and highlights; nil opens the page at its top.
    let anchor: SettingsRowAnchor?

    init(
        id: String, kind: SettingsSearchKind, section: SettingsSearchSection, label: String,
        description: String? = nil, keywords: [String] = [], expandProvider: String? = nil,
        anchor: SettingsRowAnchor? = nil
    ) {
        self.id = id
        self.kind = kind
        self.section = section
        self.label = label
        self.description = description
        self.keywords = keywords
        self.expandProvider = expandProvider
        self.anchor = anchor
    }
}

/// The scroll target a search result hands to the page it opens.
struct SettingsRowFocus: Equatable {
    let page: SettingsPage
    let anchor: SettingsRowAnchor?
}

struct SettingsSearchProvider {
    let id: String
    let label: String
}

/// What decides which settings exist right now: experiments, the provider list the Providers page
/// shows, and whether the demo hides the server's own access settings.
struct SettingsSearchContext {
    let experiments: Set<String>
    let providers: [SettingsSearchProvider]
    let customProviderIds: Set<String>
    let inDemo: Bool

    func isExperimentEnabled(_ id: String) -> Bool { experiments.contains(id) }
}

extension SettingsSearchContext {
    /// The provider list the Providers page shows: built-ins in their display order, then the
    /// configured custom providers (getProviderIdsForUi in customProviders.ts).
    static func providers(_ config: JSONValue?) -> [SettingsSearchProvider] {
        let all = config?.object ?? [:]
        var ids: [String] = []
        for kind in [ProviderKind.direct, .gateway, .local] {
            for id in ProviderDefinitions.order
            where ProviderDefinitions.all[id]?.kind == kind && !ProviderSettings.isCustom(all[id]) {
                ids.append(id)
            }
        }
        ids += all.keys.filter { ProviderSettings.isCustom(all[$0]) }.sorted()
        return ids.map { id in
            let label = ProviderSettings.isCustom(all[id]) ? all[id]?["displayName"]?.string ?? id
                : ProviderDefinitions.all[id]?.displayName ?? id
            return SettingsSearchProvider(id: id, label: label)
        }
    }

    /// Configured custom providers, whose cards replace the built-in ones they shadow.
    static func customProviderIds(_ config: JSONValue?) -> Set<String> {
        Set((config?.object ?? [:]).filter { ProviderSettings.isCustom($0.value) }.keys)
    }
}

struct SettingsSearchResult: Identifiable {
    let entry: SettingsSearchEntry
    let score: Int

    var id: String { entry.id }
}

// MARK: - Engine (a faithful port of settingsSearch.ts)

/// Every query word must match somewhere in the entry. Results are ordered by score, then by
/// index order (nav order), so equal matches keep a stable, predictable order.
func searchSettings(_ index: [SettingsSearchEntry], _ query: String) -> [SettingsSearchResult] {
    let tokens = tokenize(query)
    if tokens.isEmpty { return [] }
    let phrase = tokens.joined(separator: " ")

    var results: [(result: SettingsSearchResult, order: Int)] = []
    for (order, entry) in index.enumerated() {
        if let score = scoreEntry(entry, tokens: tokens, phrase: phrase) {
            results.append((SettingsSearchResult(entry: entry, score: score), order))
        }
    }
    return results.sorted { $0.result.score > $1.result.score || ($0.result.score == $1.result.score && $0.order < $1.order) }
        .map(\.result)
}

/// Results grouped by section, sections ordered by their best result.
func groupSettingsSearchResults(_ results: [SettingsSearchResult]) -> [(section: SettingsSearchSection, results: [SettingsSearchResult])] {
    var groups: [(section: SettingsSearchSection, results: [SettingsSearchResult])] = []
    var byPage: [SettingsPage: Int] = [:]
    for result in results {
        if let i = byPage[result.entry.section.page] {
            groups[i].results.append(result)
        } else {
            byPage[result.entry.section.page] = groups.count
            groups.append((result.entry.section, [result]))
        }
    }
    return groups
}

func tokenize(_ query: String) -> [String] {
    query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        .components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }
}

/// True when the token starts a word in the text: at index 0, or after a character that is not
/// an ASCII lowercase letter or digit.
func startsWord(_ text: String, _ token: String) -> Bool {
    guard !token.isEmpty else { return true }
    let lower = text.lowercased()
    var from = lower.startIndex
    while let range = lower.range(of: token, range: from..<lower.endIndex) {
        if range.lowerBound == lower.startIndex {
            return true
        }
        let previous = lower.index(before: range.lowerBound)
        if !isAsciiLowerAlnum(lower[previous]) { return true }
        from = lower.index(after: range.lowerBound)
    }
    return false
}

private func isAsciiLowerAlnum(_ character: Character) -> Bool {
    guard let scalar = character.unicodeScalars.first, character.unicodeScalars.count == 1 else { return false }
    let value = scalar.value
    return (0x61...0x7A).contains(value) || (0x30...0x39).contains(value)
}

/// Weight of the best field a token matches, or 0. Labels beat keywords beat the section name
/// beat descriptions, so typing a setting's name lists that setting first.
private func tokenWeight(_ token: String, _ label: String, _ keywords: String, _ sectionLabel: String, _ description: String) -> Int {
    if startsWord(label, token) { return 8 }
    if label.contains(token) { return 5 }
    if startsWord(keywords, token) { return 4 }
    if startsWord(sectionLabel, token) { return 3 }
    if keywords.contains(token) { return 2 }
    if startsWord(description, token) { return 2 }
    if description.contains(token) { return 1 }
    return 0
}

/// Settings also match their section's name ("terminal font" finds Terminal Font Size). A section
/// entry matches its group's name instead, so "security" lists the group's sections without
/// listing every setting inside them.
private func sectionLabelFor(_ entry: SettingsSearchEntry) -> String {
    let text = entry.kind == .section ? entry.section.group.label : entry.section.label
    return text.lowercased()
}

/// The whole query as one phrase in the label: at its start beats anywhere in it.
private func phraseBonus(_ label: String, _ phrase: String) -> Int {
    if label.hasPrefix(phrase) { return 10 }
    return label.contains(phrase) ? 5 : 0
}

/// Score of an entry for the query words, or nil when a word matches nowhere.
private func scoreEntry(_ entry: SettingsSearchEntry, tokens: [String], phrase: String) -> Int? {
    let label = entry.label.lowercased()
    let keywords = entry.keywords.joined(separator: " | ").lowercased()
    let sectionLabel = sectionLabelFor(entry)
    let description = (entry.description ?? "").lowercased()
    var sum = 0
    for token in tokens {
        let weight = tokenWeight(token, label, keywords, sectionLabel, description)
        if weight == 0 { return nil }
        sum += weight
    }
    return sum + phraseBonus(label, phrase)
}

// MARK: - Highlights (a faithful port of splitHighlights.ts)

struct HighlightSegment: Equatable {
    var text: String
    let match: Bool
}

/// Split text into plain and matched segments for every query word, so results can render the
/// matches with a mark style. Matching is case-insensitive, but marks apply to the original
/// text's characters: lowercasing can expand a character (İ lowercases to two UTF-16 units), so
/// a match found in the lowercased buffer maps back through each character's lowercased length
/// before segmentation.
func splitHighlights(_ text: String, _ query: String) -> [HighlightSegment] {
    let tokens = tokenize(query)
    var chars: [Character] = []
    var lowerWidths: [Int] = []
    var lower: [UInt16] = []
    for char in text {
        let run = Array(String(char).lowercased().utf16)
        chars.append(char)
        lowerWidths.append(run.count)
        lower.append(contentsOf: run)
    }
    var marked = [Bool](repeating: false, count: chars.count)
    for token in tokens {
        let needle = Array(token.utf16)
        guard !needle.isEmpty, needle.count <= lower.count else { continue }
        var start = 0
        while start + needle.count <= lower.count {
            if Array(lower[start..<start + needle.count]) == needle {
                var unit = 0
                for (index, width) in lowerWidths.enumerated() {
                    if unit + width > start, unit < start + needle.count { marked[index] = true }
                    unit += width
                }
            }
            start += 1
        }
    }
    var segments: [HighlightSegment] = []
    var index = 0
    while index < chars.count {
        var end = index + 1
        while end < chars.count, marked[end] == marked[index] { end += 1 }
        segments.append(HighlightSegment(text: String(chars[index..<end]), match: marked[index]))
        index = end
    }
    return segments.isEmpty ? [HighlightSegment(text: text, match: false)] : segments
}

/// Label and description of a result with every query word marked, as the web's <mark> renders them.
func highlightedText(_ text: String, query: String) -> AttributedString {
    var attributed = AttributedString()
    for segment in splitHighlights(text, query) {
        var run = AttributedString(segment.text)
        if segment.match {
            run.backgroundColor = XumColor.surfaceTertiary
            run.foregroundColor = XumColor.contentPrimary
        }
        attributed.append(run)
    }
    return attributed
}// MARK: - Index (the port of settingsRegistry.tsx; copy matches the web so results rank the same)

/// The web's SETTINGS_SECTION_META for the pages iOS has. Keybinds and Remote connection have no
/// iOS page, so they are not listed (the PR notes them as not ported).
extension SettingsSearchSection {
    static let all: [SettingsSearchSection] = [
        SettingsSearchSection(page: .serverAppearance, label: "Appearance", group: .general,
                              description: "Theme, startup, sidebar and transcript display.",
                              keywords: ["general", "ui", "look"]),
        SettingsSearchSection(page: .terminal, label: "Terminal & editor", group: .general,
                              description: "Terminal font and badge, external editor and debug logs.",
                              keywords: ["shell", "font", "ide", "vscode", "cursor", "zed"]),
        SettingsSearchSection(page: .behavior, label: "Behavior", group: .agents,
                              description: "Default agent, task limits, plan handoff and context compaction.",
                              keywords: ["tasks", "parallel", "nesting", "compaction", "context"]),
        SettingsSearchSection(page: .agents, label: "Agents", group: .agents,
                              description: "Model, reasoning and prompt cache defaults per agent.",
                              keywords: ["sub-agents", "agent defaults", "model", "reasoning", "thinking", "prompt cache", "exec", "plan"]),
        SettingsSearchSection(page: .heartbeat, label: "Heartbeats", group: .agents,
                              description: "Let agents schedule recurring follow-ups.",
                              keywords: ["heartbeat tool", "interval", "default prompt", "recurring", "schedule"]),
        SettingsSearchSection(page: .instructions, label: "Instructions", group: .agents,
                              description: "Custom instructions appended to every workspace of a project.",
                              keywords: ["system prompt", "custom instructions", "AGENTS.md", "rules"]),
        SettingsSearchSection(page: .memory, label: "Memory", group: .agents,
                              description: "Memory files the agent shares across projects and workspaces.",
                              keywords: ["global memories", "memory files"]),
        SettingsSearchSection(page: .providers, label: "Providers", group: .models,
                              description: "API keys and endpoints for AI providers.",
                              keywords: ["api key", "base url", "anthropic", "openai", "chatgpt", "codex", "google", "gemini",
                                         "vertex", "bedrock", "aws", "xai", "openrouter", "ollama", "github copilot", "coder",
                                         "gateway", "route priority", "custom provider", "login", "oauth", "service tier",
                                         "count ai calls from bash commands"]),
        SettingsSearchSection(page: .models, label: "Models", group: .models,
                              description: "Custom models, default model, context windows and fallbacks.",
                              keywords: ["custom models", "built-in models", "default model", "hide model", "context window",
                                         "1m context", "min thinking", "model fallbacks", "refuses", "aliases"]),
        SettingsSearchSection(page: .mcp, label: "MCP", group: .models,
                              description: "Global MCP servers and tool search.",
                              keywords: ["model context protocol", "mcp servers", "add server", "tool search", "oauth", "stdio", "tools"]),
        SettingsSearchSection(page: .plugins, label: "Plugins", group: .models,
                              description: "Install agent plugins from git repositories.",
                              keywords: ["install plugin", "skills", "hooks", "update all", "marketplace", "uninstall"]),
        SettingsSearchSection(page: .runtimes, label: "Runtimes", group: .workspaces,
                              description: "Where workspaces run, isolation, archiving and project folders.",
                              keywords: ["isolation", "local", "ssh", "docker", "dev container", "devcontainer", "worktree",
                                         "coder workspace", "vs code workspace file", "override project settings"]),
        SettingsSearchSection(page: .sandbox, label: "Sandbox & limits", group: .workspaces,
                              description: "Agent command sandbox, network access and resource limits.",
                              keywords: ["agent sandbox", "network", "allowed hosts", "loopback", "resource limits",
                                         "cpu limit", "memory limit", "cgroup", "cores", "gib"]),
        SettingsSearchSection(page: .projectTrust, label: "Project trust", group: .workspaces,
                              description: "Which projects may run hooks and scripts from their repository.",
                              keywords: ["security", "trust", "revoke trust", "hooks", "scripts"]),
        SettingsSearchSection(page: .secrets, label: "Secrets", group: .workspaces,
                              description: "Secrets injected into workspaces, globally or per project.",
                              keywords: ["environment variables", "env", "inject", "tokens", "credentials"]),
        SettingsSearchSection(page: .serverAccess, label: "Server access", group: .workspaces,
                              description: "Browser sessions signed in to this server.",
                              keywords: ["sessions", "devices", "revoke", "log out"]),
        SettingsSearchSection(page: .experiments, label: "Experiments", group: .advanced,
                              description: "Features still in development.",
                              keywords: ["experimental", "beta", "feature flags"]),
        SettingsSearchSection(page: .backup, label: "Backup", group: .advanced,
                              description: "Back up portable settings to a git repository.",
                              keywords: ["restore", "dotfiles", "git repository", "sync"]),
    ]

    static func section(_ page: SettingsPage) -> SettingsSearchSection { all.first { $0.page == page }! }
}

/// One iOS setting row, described once: the page renders the row, search offers it
/// (SETTING_DEFINITIONS in settingsRegistry.tsx, with iOS platform handling folded in).
private struct SettingDefinition {
    let section: SettingsPage
    let label: String
    var description: String? = nil
    var keywords: [String] = []
    /// Setting that reveals this row (a sub-option shown only while its parent is on); search
    /// highlights the parent instead when the sub-option is hidden.
    var parent: String? = nil
    /// Only the built-in provider card renders this control: a custom provider that shadows the
    /// built-in id renders its own card without it, so search drops the row then.
    var builtInCardOnly = false
    /// Experiment that must be on for the row to exist; search hides it otherwise.
    var experiment: String? = nil
    /// Provider whose card holds the field: search opens Providers at that card.
    var expandProvider: String? = nil
    /// Row the opened page scrolls to and highlights; nil opens the page at its top.
    var anchor: SettingsRowAnchor? = nil

    /// A provider field without its own row still lands on its provider's card (the web's
    /// fallbackAnchorOf): the field's page is the Providers page and the card is the visible
    /// control the result names.
    var landingAnchor: SettingsRowAnchor? {
        anchor ?? expandProvider.map(SettingsRowAnchor.providerCard)
    }
}

/// A field inside a provider's detail page: it opens Providers at that provider's card.
private func providerField(_ provider: String, _ label: String, _ description: String, _ keywords: [String] = []) -> SettingDefinition {
    var definition = SettingDefinition(section: .providers, label: label, description: description)
    definition.keywords = [provider] + keywords
    definition.expandProvider = provider
    definition.anchor = .providerCard(provider)
    return definition
}

private let settingDefinitions: [SettingDefinition] = [
    // Appearance
    SettingDefinition(section: .serverAppearance, label: "Theme", description: "Choose your preferred theme",
                      keywords: ["dark", "light", "color", "mode"], anchor: .theme),
    SettingDefinition(section: .serverAppearance, label: "Launch behavior", description: "What to show when Xum starts",
                      keywords: ["startup", "start", "open", "restore"], anchor: .launchBehavior),
    SettingDefinition(section: .serverAppearance, label: "Flat chat list",
                      description: "Show all chats in a single list with project avatars instead of project folders.",
                      keywords: ["sidebar", "folders"], anchor: .flatChatList),
    SettingDefinition(section: .serverAppearance, label: "Group sidebar workspaces by age",
                      description: "Collect older workspaces under collapsible \"Older than X days\" sections. When off, all workspaces are listed together.",
                      keywords: ["older"], anchor: .sidebarAgeGrouping),
    SettingDefinition(section: .serverAppearance, label: "Hide sub-agents in the sidebar",
                      description: "Show only top-level workspaces. Parents summarize hidden sub-agent and workflow activity in their status line.", anchor: .hideSubAgents),
    SettingDefinition(section: .serverAppearance, label: "Full-width chat transcript",
                      description: "Let messages use the full chat pane instead of the default readable column.",
                      keywords: ["wide", "chat width"], anchor: .fullWidthTranscript),
    SettingDefinition(section: .serverAppearance, label: "Transcript density",
                      description: "Control how much detail the transcript shows. Hyper collapses completed work into expandable summaries.",
                      keywords: ["hyper", "compact", "collapse"], anchor: .transcriptDensity),
    SettingDefinition(section: .serverAppearance, label: "Collapsed bash summaries",
                      description: "Choose whether collapsed bash tools show the raw command, the model's intent, or both.",
                      keywords: ["shell", "intent", "command"], anchor: .collapsedBashSummary),

    // Terminal & editor
    SettingDefinition(section: .terminal, label: "Terminal Font", description: "Set this to a monospace font you like.",
                      keywords: ["font family", "nerd font", "monospace"], anchor: .terminalFont),
    SettingDefinition(section: .terminal, label: "Terminal Font Size", description: "Font size for the integrated terminal", anchor: .terminalFontSize),
    SettingDefinition(section: .terminal, label: "Terminal Badge",
                      description: "Show a scroll-fixed workspace/tab watermark over the terminal", keywords: ["watermark"], anchor: .terminalBadge),
    SettingDefinition(section: .terminal, label: "Terminal Badge Template",
                      description: "Tokens: {workspace}, {tab}, {project}, {index}", parent: "terminal-badge", anchor: .terminalBadge),
    SettingDefinition(section: .terminal, label: "Terminal Badge Position",
                      description: "Corner of the terminal to pin the badge to", parent: "terminal-badge", anchor: .terminalBadge),
    SettingDefinition(section: .terminal, label: "Terminal Badge Opacity",
                      description: "Percent (1-100)", parent: "terminal-badge", anchor: .terminalBadge),
    SettingDefinition(section: .terminal, label: "Terminal Badge Font Size",
                      description: "Font size for the badge text", parent: "terminal-badge", anchor: .terminalBadge),
    SettingDefinition(section: .terminal, label: "Editor", description: "Editor to open files in",
                      keywords: ["open in editor", "vs code", "vscode", "cursor", "zed", "ide"], anchor: .editor),
    SettingDefinition(section: .terminal, label: "Custom Command",
                      description: "Command to run (path will be appended)", keywords: ["editor", "nvim", "vim"], parent: "editor", anchor: .editor),
    SettingDefinition(section: .terminal, label: "SSH Host",
                      description: "SSH hostname for 'Open in Editor' deep links", keywords: ["hostname", "remote"], anchor: .sshHost),
    SettingDefinition(section: .terminal, label: "API Debug Logs",
                      description: "Record the full input and output of every AI API call",
                      keywords: ["debug", "logging", "devtools", "requests"], anchor: .apiDebugLogs),

    // Behavior
    SettingDefinition(section: .behavior, label: "Default new-workspace agent",
                      description: "New chats start with this agent.", keywords: ["exec", "plan", "new chat"], anchor: .defaultAgent),
    SettingDefinition(section: .behavior, label: "Max Parallel Agent Tasks",
                      description: "How many agent tasks can run at once.", keywords: ["concurrency", "sub-agents", "parallel"], anchor: .parallelAgentTasks),
    SettingDefinition(section: .behavior, label: "Max Task Nesting Depth",
                      description: "How deep agent tasks can spawn their own tasks.", keywords: ["sub-agents", "depth", "nested"], anchor: .taskNestingDepth),
    SettingDefinition(section: .behavior, label: "Plan: Implement replaces conversation with plan",
                      description: "When enabled, clicking Implement on a plan proposal clears previous messages and shows the plan before switching to Exec.",
                      keywords: ["propose plan", "clear history"], anchor: .planImplement),
    SettingDefinition(section: .behavior, label: "Compaction strategy",
                      description: "How to manage context as conversations grow.",
                      keywords: ["context", "summarize", "continuous", "token budget", "compact"], anchor: .compactionStrategy),
    SettingDefinition(section: .behavior, label: "Re-attach invoked skills after a rollover",
                      description: "On: the new context window starts with copies of the skills you invoked with /skill or $skill. Off: it only lists the skills the last window loaded, and the agent re-reads the ones it needs.",
                      keywords: ["token budget", "skills", "rollover", "context window"], parent: "compaction-strategy", anchor: .compactionStrategy),

    // Agents
    SettingDefinition(section: .agents, label: "Agent defaults",
                      description: "Model, reasoning and prompt cache per agent.",
                      keywords: ["model", "reasoning", "thinking", "prompt cache", "exec", "plan", "sub-agents"]),

    // Heartbeats
    SettingDefinition(section: .heartbeat, label: "Let agents set up their own heartbeats",
                      description: "Give agents a heartbeat tool to schedule recurring follow-ups.",
                      keywords: ["heartbeat tool", "recurring", "follow-up"], anchor: .heartbeatTool),
    SettingDefinition(section: .heartbeat, label: "Default heartbeat interval",
                      description: "Minutes between heartbeats for workspaces without their own interval.",
                      keywords: ["minutes", "threshold"], anchor: .heartbeatInterval),
    SettingDefinition(section: .heartbeat, label: "Default heartbeat prompt",
                      description: "Used when a workspace does not set its own heartbeat message.", keywords: ["message"], anchor: .heartbeatPrompt),

    // Instructions
    SettingDefinition(section: .instructions, label: "Custom instructions",
                      description: "Appended to the system prompt of every workspace in the selected project.",
                      keywords: ["system prompt", "rules", "AGENTS.md", "project"], anchor: .customInstructions),

    // Memory
    SettingDefinition(section: .memory, label: "Global memories",
                      description: "Memory files the agent shares across every project and workspace.",
                      keywords: ["memory files"], anchor: .globalMemories),
    SettingDefinition(section: .memory, label: "Dream cost ceiling",
                      description: "Spending limit for a memory consolidation run.",
                      keywords: ["consolidation", "usd", "cost"], experiment: "memory-consolidation", anchor: .dreamCost),
    SettingDefinition(section: .memory, label: "Dream edit limit",
                      description: "Most memory edits one consolidation run may make.",
                      keywords: ["consolidation", "edits"], experiment: "memory-consolidation", anchor: .dreamEdits),
    SettingDefinition(section: .memory, label: "Dream run timeout",
                      description: "Minutes a consolidation run may take.",
                      keywords: ["consolidation", "minutes"], experiment: "memory-consolidation", anchor: .dreamTimeout),

    // Providers
    SettingDefinition(section: .providers, label: "Gateway route priority",
                      description: "Drag to choose gateway order for auto routing.", keywords: ["gateway", "order", "routing"], anchor: .routePriority),
    SettingDefinition(section: .providers, label: "Add a custom provider",
                      description: "Providers that use OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages.",
                      keywords: ["openai compatible", "base url", "api format", "self-hosted"], anchor: .addCustomProvider),
    SettingDefinition(section: .providers, label: "Count AI calls from bash commands",
                      description: "Include model calls made by agent shell commands in usage and costs.",
                      keywords: ["costs", "usage", "proxy", "billing"], anchor: .bashAiCalls),
    SettingDefinition(section: .providers, label: "Evaluation API key",
                      description: "Credential for the Auto model and thinking routing evaluation.",
                      keywords: ["typesafe", "auto routing"], builtInCardOnly: true, experiment: "auto-model-routing",
                      expandProvider: "typesafe", anchor: .evaluationCredential),
    providerField("anthropic", "Prompt cache TTL", "How long Anthropic keeps cached prompts.", ["1 hour", "5 minutes"]),
    providerField("anthropic", "Keep prompt cache warm",
                  "Refresh a waiting chat's prompt cache before it expires.", ["keep-warm", "refresh", "cache read"]),
    providerField("anthropic", "Anthropic beta features", "Opt in to beta features."),
    providerField("openai", "ChatGPT (Codex) OAuth", "Sign in with ChatGPT to use your plan.", ["login", "codex", "chatgpt"]),
    providerField("openai", "Default auth", "Use ChatGPT OAuth or the OpenAI API key when both are set."),
    providerField("openai", "Service tier", "OpenAI service tier.", ["flex", "priority"]),
    providerField("openai", "Wire format", "Responses or Chat Completions.", ["responses", "chat completions"]),
    providerField("openai", "WebSocket transport", "Use OpenAI's Responses WebSocket transport (experimental)."),
    providerField("openai", "Enable cyber model", "Show a Cyber thinking option."),
    providerField("openai", "Response storage", "Whether OpenAI stores responses.", ["store"]),
    providerField("xai", "Processing mode", "Standard or fast (priority).", ["grok"]),
    providerField("github-copilot", "GitHub Copilot login", "Sign in to GitHub Copilot.", ["copilot", "oauth"]),
    SettingDefinition(section: .providers, label: "Coder login", description: "Connect Xum to your Coder deployment.",
                      keywords: ["coder", "deployment url", "oauth"], builtInCardOnly: true, expandProvider: "coder"),
    SettingDefinition(section: .providers, label: "Coder model routing",
                      description: "Which Coder provider native models use when route priority picks Coder.",
                      keywords: ["coder"], builtInCardOnly: true, expandProvider: "coder"),
    SettingDefinition(section: .providers, label: "Bedrock credentials",
                      description: "Region, AWS profile, bearer token or access keys.",
                      keywords: ["bedrock", "aws", "region", "profile", "access key"], builtInCardOnly: true, expandProvider: "bedrock"),
    SettingDefinition(section: .providers, label: "Vertex AI credentials",
                      description: "Project, location and service account key file.",
                      keywords: ["google-vertex", "gcp", "service account", "location"], builtInCardOnly: true, expandProvider: "google-vertex"),

    // Models
    SettingDefinition(section: .models, label: "Filter models", description: "Find a model in the custom and built-in lists.",
                      keywords: ["search"], anchor: .modelsFilter),
    SettingDefinition(section: .models, label: "Custom models",
                      description: "Add a model by id, set its context window, route and minimum thinking.",
                      keywords: ["add model", "model id", "context window", "1m context", "default model", "hide"], anchor: .addCustomModel),
    SettingDefinition(section: .models, label: "Built-in models",
                      description: "Show, hide or set the default among the built-in models.",
                      keywords: ["default model", "hide model", "context window", "min thinking"], anchor: .builtInModels),
    SettingDefinition(section: .models, label: "Model fallbacks",
                      description: "When a model refuses to respond, retry the turn with other models in order.",
                      keywords: ["refuses", "retry", "fallback chain"], anchor: .modelFallbacks),
    SettingDefinition(section: .models, label: "Auto routing tiers",
                      description: "Evaluation model and the difficulty tiers Auto picks between.",
                      keywords: ["evaluation model", "difficulty", "tiers", "classify", "auto"], experiment: "auto-model-routing", anchor: .autoRoutingTiers),

    // MCP
    SettingDefinition(section: .mcp, label: "Tool search",
                      description: "Defer MCP tool definitions until the model discovers them.",
                      keywords: ["tool_catalog_search", "deferred loading"], anchor: .mcpToolSearch),
    SettingDefinition(section: .mcp, label: "MCP servers",
                      description: "Enable, test, edit or remove configured servers; OAuth and tool allowlists.",
                      keywords: ["oauth", "allowlist", "tools", "view domains"], anchor: .mcpServers),
    SettingDefinition(section: .mcp, label: "Add MCP server",
                      description: "Name, transport (stdio, HTTP, SSE), command or URL, headers.",
                      keywords: ["stdio", "http", "sse", "transport", "headers", "command", "url"], anchor: .mcpAddServer),

    // Plugins
    SettingDefinition(section: .plugins, label: "Installed plugins",
                      description: "Add, update, review components and hooks, or uninstall plugins.",
                      keywords: ["add plugin", "install", "update all", "check for updates", "uninstall", "hooks"], anchor: .pluginsInstalled),

    // Runtimes
    SettingDefinition(section: .runtimes, label: "Coder workspace on archive",
                      description: "Action to take on dedicated Coder workspaces when archiving a chat. Delete is permanent.",
                      keywords: ["archiving", "stop", "delete"], anchor: .coderArchive),
    SettingDefinition(section: .runtimes, label: "Worktree archive behavior",
                      description: "Control whether archived xum-managed worktrees stay on disk, are deleted, or are snapshotted so they can be restored on unarchive.",
                      keywords: ["archiving", "snapshot", "checkout"], anchor: .worktreeArchive),
    SettingDefinition(section: .runtimes, label: "Default project directory",
                      description: "Parent folder for new projects and cloned repositories",
                      keywords: ["clone", "folder", "path", "projects"], anchor: .defaultProjectDir),
    SettingDefinition(section: .runtimes, label: "Runtime scope",
                      description: "Manage runtimes globally or per project.", keywords: ["project override", "override project settings"], anchor: .runtimeScope),
    SettingDefinition(section: .runtimes, label: "Default isolation",
                      description: "Where new workspaces run, and how they are isolated.",
                      keywords: ["local", "ssh", "coder", "worktree", "docker", "dev container", "new workspace"], anchor: .defaultIsolation),
    SettingDefinition(section: .runtimes, label: "Project isolation",
                      description: "Where workspaces run: SSH hosts and Coder workspaces.",
                      keywords: ["ssh", "remote host", "coder workspace", "template"], anchor: .projectIsolation),
    SettingDefinition(section: .runtimes, label: "Workspace isolation",
                      description: "How each workspace is separated: none, worktree, Docker or dev container.",
                      keywords: ["worktree", "docker", "container", "devcontainer", "dev container", "image"], anchor: .workspaceIsolation),

    // Sandbox & limits
    SettingDefinition(section: .sandbox, label: "Run agent commands in a sandbox",
                      description: "macOS only. Writes stay in the workspace; credentials stay hidden.",
                      keywords: ["sandbox", "network", "allowed hosts", "loopback", "any host", "seatbelt"], anchor: .agentSandbox),
    SettingDefinition(section: .sandbox, label: "Resource limits",
                      description: "CPU and memory that all local agent commands share (Linux, cgroup v2).",
                      keywords: ["cpu limit", "memory limit", "cores", "gib", "cgroup"], anchor: .resourceLimits),
    SettingDefinition(section: .sandbox, label: "Allow CDN assets in artifacts",
                      description: "HTML and SVG artifacts run in a sandbox whose content policy blocks network requests, except scripts, styles and fonts from a few public CDNs (cdnjs, unpkg, jsDelivr, jQuery, Tailwind) and Google Fonts. This is not a full network block: a hostile artifact could still leak data, for example through WebRTC or the paths of those CDN requests. Turn this off to block every CDN.",
                      keywords: ["artifacts", "content security policy", "csp", "scripts", "fonts"], experiment: "artifacts", anchor: .artifactsCdn),

    // Project trust
    SettingDefinition(section: .projectTrust, label: "Trusted projects",
                      description: "Trusted projects can run hooks and scripts from the repository.",
                      keywords: ["trust", "revoke trust", "hooks", "scripts"], anchor: .trustedProjects),

    // Secrets
    SettingDefinition(section: .secrets, label: "Secrets",
                      description: "Add secrets globally or per project, and choose which are injected.",
                      keywords: ["add secret", "inject", "environment variables", "env", "global", "project"]),

    // Server access
    SettingDefinition(section: .serverAccess, label: "Server access sessions",
                      description: "Browser sessions signed in to this server; revoke the ones you no longer trust.",
                      keywords: ["revoke", "log out", "devices", "revoke other sessions"], anchor: .serverSessions),
    SettingDefinition(section: .serverAccess, label: "LAN / VPN access",
                      description: "Bind host, port and web UI for the API server.",
                      keywords: ["bind host", "port", "tailscale", "0.0.0.0", "web ui", "auth token", "network"],
                      experiment: "configurable-bind-url", anchor: .lanBind),

    // Backup
    SettingDefinition(section: .backup, label: "Backup repository",
                      description: "Repository URL, branch and subdirectory the backup writes to.",
                      keywords: ["repository url", "branch", "subdirectory", "git", "dotfiles"], anchor: .backupRepository),
    SettingDefinition(section: .backup, label: "What to back up and restore",
                      description: "Instructions, agents, skills, memory, preferences, plugins, MCP and projects.",
                      keywords: ["instructions", "skills", "plugins", "mcp", "projects", "preferences"], anchor: .backupContents),
    SettingDefinition(section: .backup, label: "Backup repository access",
                      description: "Check that this machine can reach the backup repository.",
                      keywords: ["validate", "ssh", "credentials"], anchor: .backupAccess),
    SettingDefinition(section: .backup, label: "Preview backup changes",
                      description: "Review what a backup would write and what a restore would change.",
                      keywords: ["preview", "back up now", "restore"], anchor: .backupPreview),
]

/// Build the search index for the sections the user can see. Gated sections that are hidden
/// (Memory without its experiment, Server access in the demo) contribute no entries, so search
/// never offers a place the nav does not have.
func buildSettingsSearchIndex(_ context: SettingsSearchContext) -> [SettingsSearchEntry] {
    func visible(_ page: SettingsPage) -> Bool {
        switch page {
        case .memory: return context.isExperimentEnabled("memory")
        case .serverAccess: return !context.inDemo
        default: return true
        }
    }

    var index: [SettingsSearchEntry] = []
    let sections = SettingsSearchSection.all.filter { visible($0.page) }
    for section in sections {
        index.append(SettingsSearchEntry(id: "section:\(section.page.webSectionID)", kind: .section, section: section,
                                         label: section.label, description: section.description, keywords: section.keywords))
    }

    for definition in settingDefinitions where visible(definition.section) {
        if let experiment = definition.experiment, !context.isExperimentEnabled(experiment) { continue }
        if definition.builtInCardOnly, let provider = definition.expandProvider, context.customProviderIds.contains(provider) { continue }
        let section = SettingsSearchSection.section(definition.section)
        index.append(SettingsSearchEntry(
            id: "setting:\(definition.labelID)", kind: .setting, section: section,
            label: definition.label, description: definition.description, keywords: definition.keywords,
            expandProvider: definition.expandProvider, anchor: definition.landingAnchor))
    }

    // One result per listed provider; it opens Providers at that provider's card.
    for provider in context.providers {
        index.append(SettingsSearchEntry(
            id: "provider:\(provider.id)", kind: .provider, section: SettingsSearchSection.section(.providers),
            label: provider.label, description: "API key, endpoint and provider options",
            keywords: ["provider", "api key", provider.id], expandProvider: provider.id,
            anchor: .providerCard(provider.id)))
    }

    // A sub-experiment renders only while its parent is on: its result falls back to the parent
    // row, so opening it always lands on a visible control.
    for experiment in ExperimentSettings.all where experiment.showInSettings {
        let parent = ExperimentSettings.parents[experiment.id]
        index.append(SettingsSearchEntry(
            id: "experiment:\(experiment.id)", kind: .experiment, section: SettingsSearchSection.section(.experiments),
            label: experiment.name, description: experiment.description,
            anchor: .experimentRow(parent ?? experiment.id)))
    }
    return index
}

private extension SettingDefinition {
    /// The web definition id (SETTING_DEFINITIONS keys): the snake_case form of the label.
    var labelID: String {
        switch label {
        case "Plan: Implement replaces conversation with plan": return "plan-implement-replaces"
        case "Let agents set up their own heartbeats": return "heartbeat-enable"
        case "Default heartbeat interval": return "heartbeat-interval"
        case "Default heartbeat prompt": return "heartbeat-prompt"
        case "Custom instructions": return "custom-instructions"
        case "Global memories": return "global-memories"
        case "Dream cost ceiling": return "dream-cost-ceiling"
        case "Dream edit limit": return "dream-edit-limit"
        case "Dream run timeout": return "dream-run-timeout"
        case "Gateway route priority": return "provider-route-priority"
        case "Add a custom provider": return "custom-provider-add"
        case "Count AI calls from bash commands": return "bash-ai-calls"
        case "Evaluation API key": return "evaluation-credential"
        case "Prompt cache TTL": return "anthropic-cache-ttl"
        case "Keep prompt cache warm": return "anthropic-keep-warm"
        case "Anthropic beta features": return "anthropic-beta"
        case "ChatGPT (Codex) OAuth": return "openai-oauth"
        case "Default auth": return "openai-default-auth"
        case "Service tier": return "openai-service-tier"
        case "Wire format": return "openai-wire-format"
        case "WebSocket transport": return "openai-websocket"
        case "Enable cyber model": return "openai-cyber"
        case "Response storage": return "openai-response-storage"
        case "Processing mode": return "xai-processing-mode"
        case "GitHub Copilot login": return "copilot-login"
        case "Coder login": return "coder-login"
        case "Coder model routing": return "coder-model-routing"
        case "Bedrock credentials": return "bedrock-credentials"
        case "Vertex AI credentials": return "vertex-credentials"
        case "Filter models": return "models-filter"
        case "Custom models": return "custom-models"
        case "Built-in models": return "built-in-models"
        case "Model fallbacks": return "model-fallbacks"
        case "Auto routing tiers": return "auto-routing"
        case "Tool search": return "mcp-tool-search"
        case "MCP servers": return "mcp-servers"
        case "Add MCP server": return "mcp-add-server"
        case "Installed plugins": return "plugins-installed"
        case "Coder workspace on archive": return "coder-archive"
        case "Worktree archive behavior": return "worktree-archive"
        case "Default project directory": return "default-project-dir"
        case "Runtime scope": return "runtime-scope"
        case "Default isolation": return "default-isolation"
        case "Project isolation": return "project-isolation"
        case "Workspace isolation": return "workspace-isolation"
        case "Run agent commands in a sandbox": return "agent-sandbox"
        case "Resource limits": return "resource-limits"
        case "Allow CDN assets in artifacts": return "artifacts-cdn"
        case "Trusted projects": return "project-trust"
        case "Secrets": return "secrets-editor"
        case "Server access sessions": return "server-sessions"
        case "LAN / VPN access": return "lan-bind"
        case "Backup repository": return "backup-repository"
        case "What to back up and restore": return "backup-contents"
        case "Backup repository access": return "backup-access"
        case "Preview backup changes": return "backup-preview"
        default:
            return label.lowercased()
                .map { character in character.isLetter || character.isNumber ? character : "-" }
                .reduce("") { $0.contains("--") && $1 == "-" ? $0 : $0 + String($1) }
                .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        }
    }
}
// MARK: Row anchors

/// The anchor currently highlighted, read by the tagged rows.
private struct SettingsActiveAnchorKey: EnvironmentKey {
    static let defaultValue: SettingsRowAnchor? = nil
}

/// Asks the page's anchor scope to scroll toward the row the current search focus names. Rows call
/// it with their own anchor when they materialize: the scope's focus task runs once at navigation,
/// before a page that loads its data (Providers) has its rows, and ScrollViewReader cannot scroll
/// to a List row the lazy list has not built. A materialized row moves the viewport down to its
/// own top edge, which builds the rows below it, until the focus row itself appears and lands on
/// itself. Like the web's useSearchFocus, which runs in the row once it mounts.
private struct SettingsScrollRequestKey: EnvironmentKey {
    static let defaultValue: (SettingsRowAnchor) -> Void = { _ in }
}

extension EnvironmentValues {
    var settingsActiveAnchor: SettingsRowAnchor? {
        get { self[SettingsActiveAnchorKey.self] }
        set { self[SettingsActiveAnchorKey.self] = newValue }
    }

    var settingsScrollRequest: (SettingsRowAnchor) -> Void {
        get { self[SettingsScrollRequestKey.self] }
        set { self[SettingsScrollRequestKey.self] = newValue }
    }
}

extension View {
    /// Wrap a page's content in a scope that scrolls to and highlights the row a search result
    /// asked for. Each SettingsPage content case gets one.
    func settingsAnchorScope(_ page: SettingsPage) -> some View {
        SettingsAnchorScope(page: page) { self }
    }

    /// Tag a row as an anchor's landing point and tint it while that anchor is highlighted.
    func settingsAnchor(_ anchor: SettingsRowAnchor) -> some View {
        modifier(SettingsAnchorModifier(anchor: anchor))
    }
}

private struct SettingsAnchorScope<Content: View>: View {
    let page: SettingsPage
    let content: Content
    @Environment(AppModel.self) private var model
    /// Rows that already walked for the current focus, so a row that comes and goes while the user
    /// scrolls cannot move the viewport again.
    @State private var walked: Set<SettingsRowAnchor> = []
    /// The focus row appeared and landed; bystanders stop walking so they cannot displace it.
    @State private var landed = false

    init(page: SettingsPage, @ViewBuilder content: () -> Content) {
        self.page = page
        self.content = content()
    }

    var body: some View {
        ScrollViewReader { proxy in
            content
                .environment(\.settingsActiveAnchor,
                             model.settingsRowFocus?.page == page ? model.settingsRowFocus?.anchor : nil)
                .environment(\.settingsScrollRequest) { requester in
                    guard let focus = model.settingsRowFocus, focus.page == page, let target = focus.anchor
                    else { return }
                    if requester == target {
                        guard !landed else { return }
                        landed = true
                        proxy.scrollTo(target, anchor: .center)
                    } else if !landed, !walked.contains(requester) {
                        walked.insert(requester)
                        // The row is on screen (it asked), so this scroll works. Putting the row's
                        // top at the viewport top moves the viewport down and builds the rows below
                        // it; the focus row appears on a later wave and lands on itself.
                        proxy.scrollTo(requester, anchor: .top)
                    }
                }
                .task(id: model.settingsRowFocus) {
                    guard let focus = model.settingsRowFocus, focus.page == page, let anchor = focus.anchor
                    else { return }
                    proxy.scrollTo(anchor, anchor: .center)
                }
                .onChange(of: model.settingsRowFocus) { _, _ in
                    walked = []
                    landed = false
                }
                // Like the web's SettingsFocusContext the highlight stays while this focus target is
                // current; leaving the page clears it, opening another result replaces it.
                .onDisappear {
                    if model.settingsRowFocus?.page == page { model.settingsRowFocus = nil }
                }
        }
    }
}

private struct SettingsAnchorModifier: ViewModifier {
    let anchor: SettingsRowAnchor
    @Environment(\.settingsActiveAnchor) private var active
    @Environment(\.settingsScrollRequest) private var requestScroll

    func body(content: Content) -> some View {
        content
            .id(anchor)
            .overlay {
                // surfaceListRow draws the row surface; the tint sits over it and never eats taps.
                Rectangle()
                    .fill(XumColor.surfaceTertiary.opacity(0.5))
                    .allowsHitTesting(false)
                    .opacity(active == anchor ? 1 : 0)
            }
            // The scope's focus task runs before the page's data may have loaded, so a materialized
            // row asks the scope to walk toward the focus row, or lands on it when it is the row.
            .onAppear {
                if active != nil { requestScroll(anchor) }
            }
            .onChange(of: active) { _, new in
                if new != nil { requestScroll(anchor) }
            }
    }
}
