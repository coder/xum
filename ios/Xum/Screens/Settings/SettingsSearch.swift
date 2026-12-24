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
    let icon: String
    let group: SettingsSearchGroup
    let description: String
    let keywords: [String]

    var id: SettingsPage { page }
}

/// The row a search result lands on: the page it opens scrolls the row into view and keeps a
/// tint over it while that focus target is current (SettingsFocusContext.tsx). Cards and
/// experiment rows carry their id, because one page renders many of them.
enum SettingsRowAnchor: Hashable {
    case theme, launchBehavior, flatChatList, sidebarAgeGrouping, hideSubAgents
    case fullWidthTranscript, transcriptDensity, collapsedBashSummary
    case terminalFont, terminalFontSize, terminalBadge, editor, sshHost, apiDebugLogs
    case defaultAgent, parallelAgentTasks, planImplement, compactionStrategy
    case heartbeatTool, heartbeatInterval, heartbeatPrompt, customInstructions
    case globalMemories, dreamCost, dreamEdits, dreamTimeout
    case routePriority, addCustomProvider, bashAiCalls, evaluationCredential
    case modelsFilter, addCustomModel, builtInModels, modelFallbacks, autoRoutingTiers, voiceAssistant
    case mcpToolSearch, mcpServers, mcpAddServer, pluginsInstalled
    case runtimeScope, defaultIsolation, projectIsolation, workspaceIsolation
    case coderArchive, worktreeArchive, worktreeCleanup, defaultProjectDir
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
    let description: String
    var keywords: [String] = []
    var anchor: SettingsRowAnchor? = nil
}

/// The scroll target a search result hands to the page it opens. A fresh intent per selection:
/// selecting the same result again must re-offer the landing even though page and anchor compare
/// equal (the sidebar keeps the page mounted).
struct SettingsRowFocus: Equatable {
    let page: SettingsPage
    let anchor: SettingsRowAnchor?
    let intent = UUID()
}

struct SettingsSearchContext {
    let experiments: Set<String>
    let providersConfig: JSONValue?
    let inDemo: Bool

    func visible(_ section: SettingsSearchSection) -> Bool {
        switch section.page {
        case .memory: experiments.contains(Experiment.memory)
        case .serverAccess: !inDemo
        default: true
        }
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

    return index.compactMap { entry -> SettingsSearchResult? in
        scoreEntry(entry, tokens: tokens, phrase: phrase).map { SettingsSearchResult(entry: entry, score: $0) }
    }.sorted { $0.score > $1.score }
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
    let description = entry.description.lowercased()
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
}

// MARK: - Index (the port of settingsRegistry.tsx; copy matches the web so results rank the same)

/// Server pages in navigation order. Device settings such as Notifications are not web sections.
extension SettingsSearchSection {
    static let all: [Self] = [
        .serverAppearance, .terminal, .behavior, .agents, .heartbeat, .instructions, .memory,
        .providers, .models, .mcp, .plugins, .runtimes, .sandbox, .projectTrust, .secrets,
        .serverAccess, .experiments, .backup,
    ]

    static let serverAppearance = SettingsSearchSection(page: .serverAppearance, label: "Appearance", icon: "paintpalette", group: .general,
        description: "Theme, startup, sidebar and transcript display.",
        keywords: ["general", "ui", "look"])
    static let terminal = SettingsSearchSection(page: .terminal, label: "Terminal & editor", icon: "apple.terminal", group: .general,
        description: "Terminal font and badge, external editor and debug logs.",
        keywords: ["shell", "font", "ide", "vscode", "cursor", "zed"])
    static let behavior = SettingsSearchSection(page: .behavior, label: "Behavior", icon: "slider.horizontal.3", group: .agents,
        description: "Default agent, task limits, plan handoff and context compaction.",
        keywords: ["tasks", "parallel", "nesting", "compaction", "context"])
    static let agents = SettingsSearchSection(page: .agents, label: "Agents", icon: "cpu", group: .agents,
        description: "Model, reasoning and prompt cache defaults per agent.",
        keywords: ["sub-agents", "agent defaults", "model", "reasoning", "thinking", "prompt cache", "exec", "plan"])
    static let heartbeat = SettingsSearchSection(page: .heartbeat, label: "Heartbeats", icon: "waveform.path.ecg", group: .agents,
        description: "Let agents schedule recurring follow-ups.",
        keywords: ["heartbeat tool", "interval", "default prompt", "recurring", "schedule"])
    static let instructions = SettingsSearchSection(page: .instructions, label: "Instructions", icon: "scroll", group: .agents,
        description: "Custom instructions appended to every workspace of a project.",
        keywords: ["system prompt", "custom instructions", "AGENTS.md", "rules"])
    static let memory = SettingsSearchSection(page: .memory, label: "Memory", icon: "brain", group: .agents,
        description: "Memory files the agent shares across projects and workspaces.",
        keywords: ["global memories", "memory files"])
    static let providers = SettingsSearchSection(page: .providers, label: "Providers", icon: "key", group: .models,
        description: "API keys and endpoints for AI providers.",
        keywords: ["api key", "base url", "anthropic", "openai", "chatgpt", "codex", "google", "gemini",
                   "vertex", "bedrock", "aws", "xai", "openrouter", "ollama", "github copilot", "coder",
                   "gateway", "route priority", "custom provider", "login", "oauth", "service tier",
                   "count ai calls from bash commands"])
    static let models = SettingsSearchSection(page: .models, label: "Models", icon: "square.stack.3d.up", group: .models,
        description: "Custom models, default model, context windows and fallbacks.",
        keywords: ["custom models", "built-in models", "default model", "hide model", "context window",
                   "1m context", "min thinking", "model fallbacks", "refuses", "aliases"])
    static let mcp = SettingsSearchSection(page: .mcp, label: "MCP", icon: "powerplug", group: .models,
        description: "Global MCP servers and tool search.",
        keywords: ["model context protocol", "mcp servers", "add server", "tool search", "oauth", "stdio", "tools"])
    static let plugins = SettingsSearchSection(page: .plugins, label: "Plugins", icon: "puzzlepiece.extension", group: .models,
        description: "Install agent plugins from git repositories.",
        keywords: ["install plugin", "skills", "hooks", "update all", "marketplace", "uninstall"])
    static let runtimes = SettingsSearchSection(page: .runtimes, label: "Runtimes", icon: "shippingbox", group: .workspaces,
        description: "Where workspaces run, isolation, archiving and project folders.",
        keywords: ["isolation", "local", "ssh", "docker", "dev container", "devcontainer", "worktree",
                   "coder workspace", "vs code workspace file", "override project settings"])
    static let sandbox = SettingsSearchSection(page: .sandbox, label: "Sandbox & limits", icon: "shield.lefthalf.filled", group: .workspaces,
        description: "Agent command sandbox, network access and resource limits.",
        keywords: ["agent sandbox", "network", "allowed hosts", "loopback", "resource limits",
                   "cpu limit", "memory limit", "cgroup", "cores", "gib"])
    static let projectTrust = SettingsSearchSection(page: .projectTrust, label: "Project trust", icon: "checkmark.shield", group: .workspaces,
        description: "Which projects may run hooks and scripts from their repository.",
        keywords: ["security", "trust", "revoke trust", "hooks", "scripts"])
    static let secrets = SettingsSearchSection(page: .secrets, label: "Secrets", icon: "lock", group: .workspaces,
        description: "Secrets injected into workspaces, globally or per project.",
        keywords: ["environment variables", "env", "inject", "tokens", "credentials"])
    static let serverAccess = SettingsSearchSection(page: .serverAccess, label: "Server access", icon: "shield", group: .workspaces,
        description: "Browser sessions signed in to this server.",
        keywords: ["sessions", "devices", "revoke", "log out"])
    static let experiments = SettingsSearchSection(page: .experiments, label: "Experiments", icon: "flask", group: .advanced,
        description: "Features still in development.",
        keywords: ["experimental", "beta", "feature flags"])
    static let backup = SettingsSearchSection(page: .backup, label: "Backup", icon: "archivebox", group: .advanced,
        description: "Back up portable settings to a git repository.",
        keywords: ["restore", "dotfiles", "git repository", "sync"])
}

/// One iOS setting row, described once: the page renders the row, search offers it
/// (SETTING_DEFINITIONS in settingsRegistry.tsx, with iOS platform handling folded in).
private struct SettingDefinition {
    let section: SettingsSearchSection
    var id: String? = nil
    let label: String
    let description: String
    var keywords: [String] = []
    var experiment: String? = nil
    /// A custom provider shadowing this built-in lacks the control.
    var builtInOnly: String? = nil
    var anchor: SettingsRowAnchor? = nil
}

func settingSlug(_ label: String) -> String {
    label.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: "-")
}

private func providerField(_ provider: String, _ id: String, _ label: String, _ description: String,
                           _ keywords: [String] = [], builtInOnly: Bool = false) -> SettingDefinition {
    SettingDefinition(section: .providers, id: id, label: label, description: description,
                      keywords: [provider] + keywords, builtInOnly: builtInOnly ? provider : nil, anchor: .providerCard(provider))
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
                      description: "Tokens: {workspace}, {tab}, {project}, {index}", anchor: .terminalBadge),
    SettingDefinition(section: .terminal, label: "Terminal Badge Position",
                      description: "Corner of the terminal to pin the badge to", anchor: .terminalBadge),
    SettingDefinition(section: .terminal, label: "Terminal Badge Opacity",
                      description: "Percent (1-100)", anchor: .terminalBadge),
    SettingDefinition(section: .terminal, label: "Terminal Badge Font Size",
                      description: "Font size for the badge text", anchor: .terminalBadge),
    SettingDefinition(section: .terminal, label: "Editor", description: "Editor to open files in",
                      keywords: ["open in editor", "vs code", "vscode", "cursor", "zed", "ide"], anchor: .editor),
    SettingDefinition(section: .terminal, label: "Custom Command",
                      description: "Command to run (path will be appended)", keywords: ["editor", "nvim", "vim"], anchor: .editor),
    SettingDefinition(section: .terminal, label: "SSH Host",
                      description: "SSH hostname for 'Open in Editor' deep links", keywords: ["hostname", "remote"], anchor: .sshHost),
    SettingDefinition(section: .terminal, label: "API Debug Logs",
                      description: "Record the full input and output of every AI API call",
                      keywords: ["debug", "logging", "devtools", "requests"], anchor: .apiDebugLogs),

    // Behavior
    SettingDefinition(section: .behavior, label: "Default new-workspace agent",
                      description: "New chats start with this agent.", keywords: ["exec", "plan", "new chat"], anchor: .defaultAgent),
    SettingDefinition(section: .behavior, label: "Max Parallel Agents",
                      description: "Workspace CLI turns and agent tasks share this limit. New work waits when all slots are in use.", keywords: ["concurrency", "sub-agents", "parallel", "tasks"], anchor: .parallelAgentTasks),
    SettingDefinition(section: .behavior, id: "plan-implement-replaces", label: "Plan: Implement replaces conversation with plan",
                      description: "When enabled, clicking Implement on a plan proposal clears previous messages and shows the plan before switching to Exec.",
                      keywords: ["propose plan", "clear history"], anchor: .planImplement),
    SettingDefinition(section: .behavior, label: "Compaction strategy",
                      description: "How to manage context as conversations grow.",
                      keywords: ["context", "summarize", "continuous", "token budget", "compact"], anchor: .compactionStrategy),
    SettingDefinition(section: .behavior, label: "Re-attach invoked skills after a rollover",
                      description: "On: the new context window starts with copies of the skills you invoked with /skill or $skill. Off: it only lists the skills the last window loaded, and the agent re-reads the ones it needs.",
                      keywords: ["token budget", "skills", "rollover", "context window"], anchor: .compactionStrategy),

    // Agents
    SettingDefinition(section: .agents, label: "Agent defaults",
                      description: "Model, reasoning and prompt cache per agent.",
                      keywords: ["model", "reasoning", "thinking", "prompt cache", "exec", "plan", "sub-agents"]),

    // Heartbeats
    SettingDefinition(section: .heartbeat, id: "heartbeat-enable", label: "Let agents set up their own heartbeats",
                      description: "Give agents a heartbeat tool to schedule recurring follow-ups.",
                      keywords: ["heartbeat tool", "recurring", "follow-up"], anchor: .heartbeatTool),
    SettingDefinition(section: .heartbeat, id: "heartbeat-interval", label: "Default heartbeat interval",
                      description: "Minutes between heartbeats for workspaces without their own interval.",
                      keywords: ["minutes", "threshold"], anchor: .heartbeatInterval),
    SettingDefinition(section: .heartbeat, id: "heartbeat-prompt", label: "Default heartbeat prompt",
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
                      keywords: ["consolidation", "usd", "cost"], experiment: Experiment.memoryConsolidation, anchor: .dreamCost),
    SettingDefinition(section: .memory, label: "Dream edit limit",
                      description: "Most memory edits one consolidation run may make.",
                      keywords: ["consolidation", "edits"], experiment: Experiment.memoryConsolidation, anchor: .dreamEdits),
    SettingDefinition(section: .memory, label: "Dream run timeout",
                      description: "Minutes a consolidation run may take.",
                      keywords: ["consolidation", "minutes"], experiment: Experiment.memoryConsolidation, anchor: .dreamTimeout),

    // Providers
    SettingDefinition(section: .providers, id: "provider-route-priority", label: "Gateway route priority",
                      description: "Drag to choose gateway order for auto routing.", keywords: ["gateway", "order", "routing"], anchor: .routePriority),
    SettingDefinition(section: .providers, id: "custom-provider-add", label: "Add a custom provider",
                      description: "Providers that use OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages.",
                      keywords: ["openai compatible", "base url", "api format", "self-hosted"], anchor: .addCustomProvider),
    SettingDefinition(section: .providers, id: "bash-ai-calls", label: "Count AI calls from bash commands",
                      description: "Include model calls made by agent shell commands in usage and costs.",
                      keywords: ["costs", "usage", "proxy", "billing"], anchor: .bashAiCalls),
    SettingDefinition(section: .providers, id: "evaluation-credential", label: "Evaluation API key",
                      description: "Credential for the Auto model and thinking routing evaluation.",
                      keywords: ["typesafe", "auto routing"], experiment: Experiment.autoModelRouting,
                      builtInOnly: "typesafe", anchor: .evaluationCredential),
    providerField("anthropic", "anthropic-cache-ttl", "Prompt cache TTL", "How long Anthropic keeps cached prompts.", ["1 hour", "5 minutes"]),
    providerField("anthropic", "anthropic-keep-warm", "Keep prompt cache warm",
                  "Refresh a waiting chat's prompt cache before it expires.", ["keep-warm", "refresh", "cache read"]),
    providerField("anthropic", "anthropic-beta", "Anthropic beta features", "Opt in to beta features."),
    providerField("openai", "openai-oauth", "ChatGPT (Codex) OAuth", "Sign in with ChatGPT to use your plan.", ["login", "codex", "chatgpt"]),
    providerField("openai", "openai-default-auth", "Default auth", "Use ChatGPT OAuth or the OpenAI API key when both are set."),
    providerField("openai", "openai-service-tier", "Service tier", "OpenAI service tier.", ["flex", "priority"]),
    providerField("openai", "openai-wire-format", "Wire format", "Responses or Chat Completions.", ["responses", "chat completions"]),
    providerField("openai", "openai-websocket", "WebSocket transport", "Use OpenAI's Responses WebSocket transport (experimental)."),
    providerField("openai", "openai-cyber", "Enable cyber model", "Show a Cyber thinking option."),
    providerField("openai", "openai-response-storage", "Response storage", "Whether OpenAI stores responses.", ["store"]),
    providerField("xai", "xai-processing-mode", "Processing mode", "Standard or fast (priority).", ["grok"]),
    providerField("github-copilot", "copilot-login", "GitHub Copilot login", "Sign in to GitHub Copilot.", ["copilot", "oauth"]),
    providerField("coder", "coder-login", "Coder login", "Connect Xum to your Coder deployment.", ["deployment url", "oauth"], builtInOnly: true),
    providerField("coder", "coder-model-routing", "Coder model routing", "Which Coder provider native models use when route priority picks Coder.", builtInOnly: true),
    providerField("bedrock", "bedrock-credentials", "Bedrock credentials", "Region, AWS profile, bearer token or access keys.",
                  ["aws", "region", "profile", "access key"], builtInOnly: true),
    providerField("google-vertex", "vertex-credentials", "Vertex AI credentials", "Project, location and service account key file.",
                  ["gcp", "service account", "location"], builtInOnly: true),

    // Models
    SettingDefinition(section: .models, id: "models-filter", label: "Filter models", description: "Find a model in the custom and built-in lists.",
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
    SettingDefinition(section: .models, id: "voice-assistant", label: "Voice assistant",
                      description: "Choose the OpenAI speech model and voice for spoken replies.",
                      keywords: ["listen", "audio", "text to speech", "tts"], experiment: Experiment.voiceAssistant, anchor: .voiceAssistant),
    SettingDefinition(section: .models, id: "auto-routing", label: "Auto routing tiers",
                      description: "Evaluation model and the difficulty tiers Auto picks between.",
                      keywords: ["evaluation model", "difficulty", "tiers", "classify", "auto"], experiment: Experiment.autoModelRouting, anchor: .autoRoutingTiers),

    // MCP
    SettingDefinition(section: .mcp, id: "mcp-tool-search", label: "Tool search",
                      description: "Defer MCP tool definitions until the model discovers them.",
                      keywords: ["tool_catalog_search", "deferred loading"], anchor: .mcpToolSearch),
    SettingDefinition(section: .mcp, label: "MCP servers",
                      description: "Enable, test, edit or remove configured servers; OAuth and tool allowlists.",
                      keywords: ["oauth", "allowlist", "tools", "view domains"], anchor: .mcpServers),
    SettingDefinition(section: .mcp, id: "mcp-add-server", label: "Add MCP server",
                      description: "Name, transport (stdio, HTTP, SSE), command or URL, headers.",
                      keywords: ["stdio", "http", "sse", "transport", "headers", "command", "url"], anchor: .mcpAddServer),

    // Plugins
    SettingDefinition(section: .plugins, id: "plugins-installed", label: "Installed plugins",
                      description: "Add, update, review components and hooks, or uninstall plugins.",
                      keywords: ["add plugin", "install", "update all", "check for updates", "uninstall", "hooks"], anchor: .pluginsInstalled),

    // Runtimes
    SettingDefinition(section: .runtimes, id: "coder-archive", label: "Coder workspace on archive",
                      description: "Action to take on dedicated Coder workspaces when archiving a chat. Delete is permanent.",
                      keywords: ["archiving", "stop", "delete"], anchor: .coderArchive),
    SettingDefinition(section: .runtimes, id: "worktree-archive", label: "Worktree archive behavior",
                      description: "Control whether archived xum-managed worktrees stay on disk, are deleted, or are snapshotted so they can be restored on unarchive.",
                      keywords: ["archiving", "snapshot", "checkout"], anchor: .worktreeArchive),
    SettingDefinition(section: .runtimes, id: "worktree-cleanup", label: "Kept-checkout cleanup",
                      description: "Choose when archived worktrees run a project's .xum/cleanup hook.",
                      keywords: ["idle", "archiving", "generated outputs"], anchor: .worktreeCleanup),
    SettingDefinition(section: .runtimes, id: "default-project-dir", label: "Default project directory",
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
    SettingDefinition(section: .sandbox, id: "agent-sandbox", label: "Run agent commands in a sandbox",
                      description: "macOS only. Writes stay in the workspace; credentials stay hidden.",
                      keywords: ["sandbox", "network", "allowed hosts", "loopback", "any host", "seatbelt"], anchor: .agentSandbox),
    SettingDefinition(section: .sandbox, label: "Resource limits",
                      description: "CPU and memory that all local agent commands share (Linux, cgroup v2).",
                      keywords: ["cpu limit", "memory limit", "cores", "gib", "cgroup"], anchor: .resourceLimits),
    SettingDefinition(section: .sandbox, id: "artifacts-cdn", label: "Allow CDN assets in artifacts",
                      description: "HTML and SVG artifacts run in a sandbox whose content policy blocks network requests, except scripts, styles and fonts from a few public CDNs (cdnjs, unpkg, jsDelivr, jQuery, Tailwind) and Google Fonts. This is not a full network block: a hostile artifact could still leak data, for example through WebRTC or the paths of those CDN requests. Turn this off to block every CDN.",
                      keywords: ["artifacts", "content security policy", "csp", "scripts", "fonts"], experiment: Experiment.artifacts, anchor: .artifactsCdn),

    // Project trust
    SettingDefinition(section: .projectTrust, id: "project-trust", label: "Trusted projects",
                      description: "Trusted projects can run hooks and scripts from the repository.",
                      keywords: ["trust", "revoke trust", "hooks", "scripts"], anchor: .trustedProjects),

    // Secrets
    SettingDefinition(section: .secrets, id: "secrets-editor", label: "Secrets",
                      description: "Add secrets globally or per project, and choose which are injected.",
                      keywords: ["add secret", "inject", "environment variables", "env", "global", "project"]),

    // Server access
    SettingDefinition(section: .serverAccess, id: "server-sessions", label: "Server access sessions",
                      description: "Browser sessions signed in to this server; revoke the ones you no longer trust.",
                      keywords: ["revoke", "log out", "devices", "revoke other sessions"], anchor: .serverSessions),
    SettingDefinition(section: .serverAccess, id: "lan-bind", label: "LAN / VPN access",
                      description: "Bind host, port and web UI for the API server.",
                      keywords: ["bind host", "port", "tailscale", "0.0.0.0", "web ui", "auth token", "network"],
                      experiment: Experiment.configurableBindURL, anchor: .lanBind),

    // Backup
    SettingDefinition(section: .backup, label: "Backup repository",
                      description: "Repository URL, branch and subdirectory the backup writes to.",
                      keywords: ["repository url", "branch", "subdirectory", "git", "dotfiles"], anchor: .backupRepository),
    SettingDefinition(section: .backup, id: "backup-contents", label: "What to back up and restore",
                      description: "Instructions, agents, skills, memory, preferences, plugins, MCP and projects.",
                      keywords: ["instructions", "skills", "plugins", "mcp", "projects", "preferences"], anchor: .backupContents),
    SettingDefinition(section: .backup, id: "backup-access", label: "Backup repository access",
                      description: "Check that this machine can reach the backup repository.",
                      keywords: ["validate", "ssh", "credentials"], anchor: .backupAccess),
    SettingDefinition(section: .backup, id: "backup-preview", label: "Preview backup changes",
                      description: "Review what a backup would write and what a restore would change.",
                      keywords: ["preview", "back up now", "restore"], anchor: .backupPreview),
]

/// Build the search index for the sections the user can see. Gated sections that are hidden
/// (Memory without its experiment, Server access in the demo) contribute no entries, so search
/// never offers a place the nav does not have.
func buildSettingsSearchIndex(_ context: SettingsSearchContext) -> [SettingsSearchEntry] {
    var index = SettingsSearchSection.all.filter(context.visible).map { section in
        SettingsSearchEntry(id: "section:\(section.page.rawValue)", kind: .section, section: section,
                            label: section.label, description: section.description, keywords: section.keywords)
    }
    let providers = context.providersConfig
    for definition in settingDefinitions where context.visible(definition.section) {
        if let experiment = definition.experiment, !context.experiments.contains(experiment) { continue }
        if let provider = definition.builtInOnly, ProviderSettings.isCustom(providers?[provider]) { continue }
        index.append(SettingsSearchEntry(
            id: "setting:\(definition.id ?? settingSlug(definition.label))", kind: .setting, section: definition.section,
            label: definition.label, description: definition.description, keywords: definition.keywords, anchor: definition.anchor))
    }

    for id in ProviderSettings.groups(providers).flatMap(\.ids) {
        index.append(SettingsSearchEntry(
            id: "provider:\(id)", kind: .provider, section: .providers,
            label: ProviderSettings.displayName(id, config: providers), description: "API key, endpoint and provider options",
            keywords: ["provider", "api key", id], anchor: .providerCard(id)))
    }

    // A sub-experiment renders only while its parent is on: its result falls back to the parent
    // row, so opening it always lands on a visible control.
    for experiment in ExperimentSettings.all where experiment.showInSettings {
        let parent = ExperimentSettings.parents[experiment.id]
        index.append(SettingsSearchEntry(
            id: "experiment:\(experiment.id)", kind: .experiment, section: .experiments,
            label: experiment.name, description: experiment.description,
            anchor: .experimentRow(parent ?? experiment.id)))
    }
    return index
}

// MARK: Row landing

/// The scoped search focus of the settings page this view belongs to (nil when this page is not
/// the focus target): tagged rows tint from its anchor, the page's List re-offers the landing on
/// its fresh intent.
private struct SettingsFocusKey: EnvironmentKey {
    static let defaultValue: SettingsRowFocus? = nil
}

extension EnvironmentValues {
    var settingsFocus: SettingsRowFocus? {
        get { self[SettingsFocusKey.self] }
        set { self[SettingsFocusKey.self] = newValue }
    }
}

extension View {
    /// Wrap a settings destination List so a search result lands on its anchored row: the landing
    /// is offered on appear, on a fresh focus intent, and when the List's data readiness changes
    /// (a row can exist only after the page's loads land). Pull-to-refresh must not re-offer, so
    /// a readiness value changes only with the initial load, never with a refresh.
    func settingsLanding<Readiness: Equatable>(readiness: Readiness = true) -> some View {
        modifier(SettingsLandingModifier(readiness: readiness))
    }

    /// Tag a row as an anchor's landing point and tint it while that anchor is highlighted.
    /// The `.id` sits outside the modifier so it is the row's outermost id: that is the identity
    /// the List's ScrollViewReader scrolls to, even while the lazy List has not built the row.
    func settingsAnchor(_ anchor: SettingsRowAnchor) -> some View {
        modifier(SettingsAnchorModifier(anchor: anchor)).id(anchor)
    }
}

/// The landing machinery every settings destination List shares: one ScrollViewReader around the
/// List, and the offers described on `settingsLanding`.
private struct SettingsLandingModifier<Readiness: Equatable>: ViewModifier {
    let readiness: Readiness
    @Environment(\.settingsFocus) private var focus

    func body(content: Content) -> some View {
        ScrollViewReader { proxy in
            content
                .onAppear { offer(proxy) }
                .onChange(of: focus) { _, _ in offer(proxy) }
                .onChange(of: readiness) { _, _ in offer(proxy) }
        }
    }

    /// Scroll the List to the row the focus names. ScrollViewReader reaches any row that carries
    /// the anchor as its outermost List-row id.
    private func offer(_ proxy: ScrollViewProxy) {
        guard let anchor = focus?.anchor else { return }
        proxy.scrollTo(anchor, anchor: .center)
    }
}

private struct SettingsAnchorModifier: ViewModifier {
    let anchor: SettingsRowAnchor
    @Environment(\.settingsFocus) private var focus

    func body(content: Content) -> some View {
        content
            .overlay {
                // surfaceListRow draws the row surface; the tint sits over it and never eats taps.
                Rectangle()
                    .fill(XumColor.surfaceTertiary.opacity(0.5))
                    .allowsHitTesting(false)
                    .opacity(focus?.anchor == anchor ? 1 : 0)
            }
    }
}
