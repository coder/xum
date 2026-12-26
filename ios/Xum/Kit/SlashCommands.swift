import Foundation

/// A slash menu row, as the web's getSlashCommandSuggestions builds it.
nonisolated struct SlashSuggestion: Identifiable, Equatable, Sendable {
    var id: String
    var display: String
    var description: String
    /// The composer text after picking it.
    var replacement: String
    /// False for a web command the iOS app cannot run (it is listed, dimmed, so the menu
    /// matches the web's).
    var available = true
}

/// An agent skill a user can invoke (`AgentSkillDescriptorSchema` and listInvocableSkills).
nonisolated struct InvocableSkill: Equatable, Sendable {
    var name: String
    var description: String
    var scope: String
    var displayName: String?
    var argumentHint: String?
    var userInvocable: Bool?
    /// The Agent Plugin that provides it.
    var pluginName: String?

    init(name: String, description: String, scope: String, displayName: String? = nil, argumentHint: String? = nil, userInvocable: Bool? = nil,
         pluginName: String? = nil) {
        self.name = name
        self.description = description
        self.scope = scope
        self.displayName = displayName
        self.argumentHint = argumentHint
        self.userInvocable = userInvocable
        self.pluginName = pluginName
    }

    init?(json v: JSONValue, name override: String? = nil) {
        guard let name = v["name"]?.string, let scope = v["scope"]?.string else { return nil }
        self.init(name: override ?? name, description: v["description"]?.string ?? "", scope: scope,
                  displayName: v["displayName"]?.string, argumentHint: v["argumentHint"]?.string,
                  userInvocable: v["userInvocable"]?.bool, pluginName: v["pluginName"]?.string)
    }

    /// `agentSkills.list`: the winning skills, then each shadowed plugin skill as `<plugin>:<name>`.
    static func list(_ result: JSONValue) -> [InvocableSkill] {
        let skills = (result["skills"]?.array ?? []).compactMap { InvocableSkill(json: $0) }
        let shadowed = (result["shadowedPluginSkills"]?.array ?? []).compactMap { v -> InvocableSkill? in
            guard let plugin = v["pluginName"]?.string, let name = v["name"]?.string else { return nil }
            return InvocableSkill(json: v, name: "\(plugin):\(name)")
        }
        return skills + shadowed.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }
}

/// A plugin's slash command (`PluginSlashCommandDescriptorSchema`): picking it inserts its expansion.
nonisolated struct PluginSlashCommand: Equatable, Sendable {
    var name: String
    var description: String?
    var expansion: String
    var pluginName: String

    init?(json v: JSONValue) {
        guard let name = v["name"]?.string, let expansion = v["expansion"]?.string, let plugin = v["pluginName"]?.string else { return nil }
        self.name = name
        description = v["description"]?.string
        self.expansion = expansion
        pluginName = plugin
    }

    init(name: String, description: String?, expansion: String, pluginName: String) {
        self.name = name
        self.description = description
        self.expansion = expansion
        self.pluginName = pluginName
    }
}

/// The web composer's slash commands (src/browser/utils/slashCommands): the menu, and what a
/// typed command does on send.
nonisolated enum SlashCommands {
    struct Builtin: Sendable {
        var key: String
        var description: String
        var appendSpace = true
        /// The iOS app runs it the way the web does.
        var supported = false
        /// Experiments that must all be on for the menu to offer it (experimentVisibility.ts).
        var experiments: [String] = []
    }

    /// The registry in its order.
    static let builtins: [Builtin] = [
        Builtin(key: "clear", description: "Clear history, or use --soft to reset context while preserving history", appendSpace: false, supported: true),
        Builtin(key: "compact", description: "Compact conversation history using AI summarization. Use -t <tokens> to set max output tokens, -m <model> to set compaction model. Add continue message on lines after the command.", supported: true),
        Builtin(key: "dream", description: "Consolidate this workspace's agent memory now (merge duplicates, prune stale facts)", supported: true,
                experiments: ["memory-consolidation", "memory"]),
        Builtin(key: "model", description: "Select AI model", supported: true),
        Builtin(key: "plan", description: "Show or edit the current plan", appendSpace: false, supported: true),
        Builtin(key: "fork", description: "Fork workspace. Optionally include a start message.", supported: true),
        Builtin(key: "new", description: "Create a new workspace from the project's trunk branch. Optionally include a start message.", supported: true),
        Builtin(key: "side", description: "Open a new side chat next to this chat. Closing it discards it.", appendSpace: false, supported: true),
        Builtin(key: "btw", description: "Alias for /side.", appendSpace: false, supported: true),
        Builtin(key: "vim", description: "Toggle Vim mode for the chat input", appendSpace: false),
        Builtin(key: "fast", description: "Toggle Fast mode (faster responses at higher cost)", appendSpace: false, supported: true),
        Builtin(key: "ultrafast", description: "Toggle Ultrafast mode (faster responses at higher cost)", appendSpace: false, supported: true),
        Builtin(key: "idle", description: "Configure idle compaction for this project. Usage: \(idleUsage)", appendSpace: false, supported: true),
        Builtin(key: "idlecleanup", description: "Run this project’s .xum/cleanup code on idle archived worktrees. Usage: \(idleCleanupUsage)", appendSpace: false, supported: true),
        Builtin(key: "heartbeat", description: "Configure workspace heartbeats. Usage: \(heartbeatUsage)", appendSpace: false, supported: true),
        Builtin(key: "goal", description: "Create, view, or clear a workspace goal. Usage: \(goalUsage)", appendSpace: false, supported: true),
        Builtin(key: "workflow", description: "Run an explicit workflow by script path", supported: true),
        Builtin(key: "debug-llm-request", description: "Show the last LLM request sent (debug)", appendSpace: false, supported: true),
    ]
    static let builtinKeys = Set(builtins.map(\.key))
    static let idleUsage = "/idle <hours>|off"
    static let idleCleanupUsage = "/idlecleanup <hours>|off"
    static let heartbeatUsage = "/heartbeat <minutes>|off"
    static let workflowUsage = "/workflow <script_path> [json_args]"
    static let goalUsage = "/goal [-b <amount>] [--turns <n>] <objective>|budget <amount>|clear"
    /// HEARTBEAT_MIN_INTERVAL_MS and HEARTBEAT_MAX_INTERVAL_MS, in minutes.
    static let heartbeatMinutes = 5...1440
    static let unavailableNote = "Not available in the iOS app"
    static let planOpenRefusal = "/plan open opens the plan in your computer's editor, so it is not available in the iOS app. Send /plan to view the plan here."

    /// NAME_MATCH_RANK: how well a typed partial matches a name, best first.
    enum NameMatch: Int {
        case exact, namePrefix, segmentPrefix
    }

    /// rankNameMatch: the partial is the whole name, starts it, or starts one of its `-`/`:`
    /// segments, ignoring case. An empty partial matches every name equally.
    static func nameMatch(_ name: String, _ partial: String) -> NameMatch? {
        let p = partial.trimmingCharacters(in: .whitespaces).lowercased()
        let n = name.lowercased()
        if p.isEmpty { return .namePrefix }
        if n == p { return .exact }
        if n.hasPrefix(p) { return .namePrefix }
        let segments = n.split(separator: /[-:]/, omittingEmptySubsequences: false)
        return segments.contains { $0.hasPrefix(p) } ? .segmentPrefix : nil
    }

    /// filterAndRankByNameMatch: the items whose name matches, best match first, so "/lint" puts
    /// `lint` above `auto-lint`. Equal matches keep their order (`sorted(by:)` does not promise
    /// that, so the position breaks the tie).
    static func rankedByName<T>(_ items: [T], _ partial: String, name: (T) -> String) -> [T] {
        items.enumerated()
            .compactMap { i, item in nameMatch(name(item), partial).map { (rank: $0.rawValue, i: i, item: item) } }
            .sorted { ($0.rank, $0.i) < ($1.rank, $1.i) }
            .map(\.item)
    }

    /// matchesTextByWordPrefix: every word of the partial starts a word of the text; a
    /// partial with no words matches nothing.
    static func matchesWords(_ text: String?, _ partial: String) -> Bool {
        func words(_ s: String) -> [Substring] {
            s.lowercased().split(whereSeparator: { !($0.isLetter || $0.isNumber) })
        }
        let partialWords = words(partial)
        guard let text, !partialWords.isEmpty else { return false }
        let textWords = words(text)
        return partialWords.allSatisfy { p in textWords.contains { $0.hasPrefix(p) } }
    }

    /// The menu for the composer text: only while it starts with "/" and the first word is
    /// still being typed. Name matches come first, best match first, then rows found only by their
    /// shown description (selectMatchingSuggestions); equal matches list built-in commands, then
    /// skills, then plugin commands.
    /// `experiments` are the IDs the server has on.
    static func suggestions(_ input: String, skills: [InvocableSkill], plugins: [PluginSlashCommand],
                            experiments: Set<String> = []) -> [SlashSuggestion] {
        guard input.hasPrefix("/") else { return [] }
        let rest = input.dropFirst()
        if rest.first == " " { return [] }
        if let m = rest.wholeMatch(of: /model +(\S*)/) { return modelArgumentSuggestions(String(m.output.1)) }
        if rest.contains(where: \.isWhitespace) { return [] }
        let partial = String(rest)
        let commands = builtins.filter { $0.experiments.allSatisfy(experiments.contains) }.map { b in
            (b.key, SlashSuggestion(id: "command:\(b.key)", display: "/\(b.key)",
                                    description: b.supported ? b.description : "\(b.description) (\(unavailableNote))",
                                    replacement: "/\(b.key)\(b.appendSpace ? " " : "")", available: b.supported))
        }
        let invocable = skills.filter { $0.userInvocable != false && !builtinKeys.contains($0.name) }
        let skillRows = invocable.map { s in
            let scope = s.scope == "global" ? "user" : s.scope
            return (s.name, SlashSuggestion(id: "skill:\(s.name)", display: s.argumentHint.map { "/\(s.name) \($0)" } ?? "/\(s.name)",
                                            description: "\(s.displayName.map { "\($0): " } ?? "")\(s.description) (\(scope))",
                                            replacement: "/\(s.name) "))
        }
        let claimed = Set(invocable.map(\.name))
        let pluginRows = plugins.filter { !builtinKeys.contains($0.name) && !claimed.contains($0.name) }.map { c in
            (c.name, SlashSuggestion(id: "plugin-command:\(c.name)", display: "/\(c.name)",
                                     description: "\(c.description ?? "Plugin command") (plugin:\(c.pluginName))", replacement: c.expansion))
        }
        // suggestions.ts buildModelAliasCandidates, in MODEL_ABBREVIATIONS order (sorted).
        let aliasRows = ModelIdentity.aliases.keys.sorted().map { alias in
            (alias, SlashSuggestion(id: "model-oneshot:\(alias)", display: "/\(alias)",
                                    description: "Send with \(ModelName.display(ModelIdentity.aliases[alias])) (one message, +level for thinking)",
                                    replacement: "/\(alias) "))
        }
        let candidates = commands + skillRows + pluginRows + aliasRows
        let byName = rankedByName(candidates, partial) { $0.0 }
        let byDescription = candidates.filter { nameMatch($0.0, partial) == nil && matchesWords($0.1.description, partial) }
        return (byName + byDescription).map(\.1)
    }

    /// The /model definition's stage-1 suggestions: the aliases the typed partial starts.
    private static func modelArgumentSuggestions(_ partial: String) -> [SlashSuggestion] {
        let p = partial.lowercased()
        return ModelIdentity.aliases.keys.sorted().filter { p.isEmpty || $0.lowercased().hasPrefix(p) }.map { alias in
            SlashSuggestion(id: "command:model:\(alias)", display: alias, description: ModelIdentity.aliases[alias] ?? "",
                            replacement: "/model \(alias)")
        }
    }

    /// A picked row replaces the whole composer text; the caret goes after it.
    static func apply(_ suggestion: SlashSuggestion) -> (text: String, cursor: Int) {
        (suggestion.replacement, suggestion.replacement.count)
    }

    enum Command: Equatable, Sendable {
        case clear(soft: Bool)
        case compact(maxOutputTokens: Int?, model: String?, continueMessage: String?)
        /// `text` is what the model reads ("Using skill …"), `arguments` the trimmed argument text.
        case skill(InvocableSkill, text: String, arguments: String)
        /// A web command this app does not run.
        case unavailable(String)
        /// The web's toast text for a command it refuses.
        case invalid(String)
        /// `/<alias>[+level] message`: this message only, with that model and/or thinking level.
        case modelOneShot(OneShot)
        /// `/model <alias|provider:model>`: the composer's model from now on.
        case modelSet(String)
        case planShow
        case fork(startMessage: String?)
        case new(startMessage: String?)
        case side
        /// `/fast` or `/ultrafast`: toggles the chat's speed.
        case speedToggle(ultrafast: Bool)
        /// nil turns it off.
        case idle(hours: Int?)
        /// nil turns it off.
        case idleCleanup(hours: Int?)
        case heartbeat(minutes: Int?)
        case workflow(scriptPath: String, args: JSONValue)
        case debugLlmRequest
        case dream
        case goal(Goal)
    }

    /// The registry's goal-* commands.
    enum Goal: Equatable, Sendable {
        case show, pause, resume, clear
        case complete(summary: String?)
        case budget(cents: Int)
        /// A nil budget or turn cap was not typed: the goal defaults decide it.
        case set(objective: String, budgetCents: Int?, turnCap: Int?)
    }

    /// SIDE_CHAT_DISALLOWED_COMMAND_KEYS: a side chat shares its main chat's workspace, so it
    /// cannot start work there or change its settings.
    static let sideChatRefusedKeys: Set<String> = ["clear", "compact", "dream", "fork", "new", "side", "btw", "plan",
                                                   "heartbeat", "idle", "idlecleanup", "fast", "ultrafast", "workflow", "goal"]
    static let sideChatRefusal = "Command not available in side chats. Close the side chat to return to the main chat."

    /// By the typed key, as the web gates invalid parses of these commands too.
    static func refusedInSideChat(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/"), let key = tokenize(String(trimmed.dropFirst())).first else { return false }
        return sideChatRefusedKeys.contains(key)
    }

    static func missingArgs(_ command: String, usage: String) -> Command {
        .invalid("/\(command) requires arguments. Usage: \(usage)")
    }

    static func invalidArgs(_ command: String, input: String, usage: String) -> Command {
        .invalid("'\(input)' is not valid for /\(command). Usage: \(usage)")
    }

    static func unknown(_ command: String, _ sub: String?) -> Command {
        .invalid("Unknown command: /\(command)\(sub.map { " \($0)" } ?? "")")
    }

    static let invalidModelFormat = "Invalid model format: expected \"provider:model\""
    /// WORKFLOW_FREEFORM_ARGS_ERROR_MESSAGE.
    static let workflowFreeformArgs = "Freeform workflow arguments are unsupported. Use JSON args or ask the agent to run the workflow."

    struct OneShot: Equatable, Sendable {
        /// The alias's model, nil for a thinking-only `/+level`.
        var model: String?
        var thinking: ThinkingInput?
        var message: String
    }

    /// thinking.ts ParsedThinkingInput: a named level, or an index into the model's ladder.
    enum ThinkingInput: Equatable, Sendable {
        case level(ThinkingLevel)
        case index(Int)

        /// policy.ts resolveThinkingInput: a named level passes through, an index picks from the
        /// model's allowed levels (lowest first) and clamps at their ends.
        @MainActor func resolve(for model: String) -> ThinkingLevel {
            switch self {
            case .level(let level): return level
            case .index(let i):
                let ladder = ThinkingPolicy.allowedLevels(for: model)
                return ladder[max(0, min(i, ladder.count - 1))]
            }
        }

        /// thinking.ts parseThinkingInput (DISPLAY_LABEL_TO_LEVEL, then 0...MAX_THINKING_INDEX).
        static func parse(_ value: String) -> ThinkingInput? {
            let v = value.trimmingCharacters(in: .whitespaces).lowercased()
            let named: [String: ThinkingLevel] = ["off": .off, "low": .low, "med": .medium, "medium": .medium,
                                                  "high": .high, "xhigh": .xhigh, "max": .max]
            if let level = named[v] { return .level(level) }
            if let n = Int(v), String(n) == v, (0...9).contains(n) { return .index(n) }
            return nil
        }
    }

    /// parser.ts parseOneshotCommandKey: `alias`, `alias+level` or `+level`.
    private static func oneShotKey(_ key: String) -> (model: String?, thinking: ThinkingInput?)? {
        guard let plus = key.firstIndex(of: "+") else {
            return ModelIdentity.aliases[key].map { ($0, nil) }
        }
        let modelPart = String(key[..<plus])
        guard let thinking = ThinkingInput.parse(String(key[key.index(after: plus)...])) else { return nil }
        if modelPart.isEmpty { return (nil, thinking) }
        guard let model = ModelIdentity.aliases[modelPart] else { return nil }
        return (model, thinking)
    }

    /// The web's model-help toast for an alias sent without a message.
    static let modelHelp = "Select AI model for this session or send a one-shot message"

    /// What a typed send of `text` is, or nil for a plain message (the web's parseCommand and
    /// resolveSkillInvocation).
    static func parse(_ text: String, skills: [InvocableSkill]) -> Command? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/") else { return nil }
        let tokens = tokenize(String(trimmed.dropFirst()))
        guard let key = tokens.first else { return nil }
        var raw = String(trimmed.dropFirst(key.count + 1))
        while raw.hasPrefix(" ") { raw.removeFirst() }
        let args = Array(tokens.dropFirst()).map(unquote)
        switch key {
        case "clear":
            if args.isEmpty { return .clear(soft: false) }
            if args == ["--soft"] { return .clear(soft: true) }
            return .invalid("Unknown command: /clear \(args[0])")
        case "compact":
            return parseCompact(raw)
        case "dream":
            return .dream
        case "model":
            guard let token = args.first else { return .invalid(modelHelp) }
            if args.count > 1 { return unknown("model", args[1]) }
            return ModelIdentity.normalizeModelInput(token).map { .modelSet($0) } ?? .invalid(invalidModelFormat)
        case "plan":
            // Like /vim, a desktop action: the web opens the plan file in the computer's editor.
            if args.first == "open" { return .unavailable(planOpenRefusal) }
            return args.isEmpty ? .planShow : unknown("plan", args[0])
        case "fork", "new":
            let message = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return key == "fork" ? .fork(startMessage: message.isEmpty ? nil : message) : .new(startMessage: message.isEmpty ? nil : message)
        case "side", "btw":
            // Opening a side chat is separate from asking in it: the question goes in its own composer.
            let input = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return input.isEmpty ? .side : invalidArgs(key, input: input, usage: "/\(key)")
        case "fast", "ultrafast":
            return args.isEmpty ? .speedToggle(ultrafast: key == "ultrafast") : invalidArgs(key, input: args.joined(separator: " "), usage: "/\(key)")
        case "idle":
            guard let arg = args.first?.lowercased() else { return missingArgs("idle", usage: idleUsage) }
            if ["off", "disable", "0"].contains(arg) { return .idle(hours: nil) }
            // parseInt: the leading digits count.
            guard let hours = Int(arg.prefix(while: { $0.isASCII && $0.isNumber })), hours >= 1 else { return invalidArgs("idle", input: arg, usage: idleUsage) }
            return .idle(hours: hours)
        case "idlecleanup":
            guard let arg = args.first?.lowercased() else { return missingArgs("idlecleanup", usage: idleCleanupUsage) }
            guard args.count == 1 else { return invalidArgs(key, input: raw, usage: idleCleanupUsage) }
            if ["off", "disable", "0"].contains(arg) { return .idleCleanup(hours: nil) }
            guard let hours = WorktreeCleanupMode.hours(arg) else { return invalidArgs(key, input: arg, usage: idleCleanupUsage) }
            return .idleCleanup(hours: hours)
        case "heartbeat":
            guard !args.isEmpty else { return missingArgs("heartbeat", usage: heartbeatUsage) }
            let input = args.joined(separator: " ")
            let arg = args[0].lowercased()
            guard args.count == 1 else { return invalidArgs("heartbeat", input: input, usage: heartbeatUsage) }
            if ["off", "disable", "0"].contains(arg) { return .heartbeat(minutes: nil) }
            guard arg.allSatisfy({ $0.isASCII && $0.isNumber }), let minutes = Int(arg), heartbeatMinutes.contains(minutes) else {
                return invalidArgs("heartbeat", input: input, usage: heartbeatUsage)
            }
            return .heartbeat(minutes: minutes)
        case "workflow":
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return missingArgs("workflow", usage: workflowUsage) }
            let split = trimmed.firstIndex(where: \.isWhitespace) ?? trimmed.endIndex
            let argsText = trimmed[split...].trimmingCharacters(in: .whitespacesAndNewlines)
            guard argsText.isEmpty || JSONValue.parse(Data(argsText.utf8)) != nil else { return .invalid(workflowFreeformArgs) }
            return .workflow(scriptPath: String(trimmed[..<split]), args: argsText.isEmpty ? [:] : JSONValue.parse(Data(argsText.utf8)) ?? [:])
        case "debug-llm-request":
            return .debugLlmRequest
        case "goal":
            return parseGoal(raw)
        case _ where builtinKeys.contains(key):
            return .unavailable("/\(key) is not available in the iOS app.")
        default:
            break
        }
        // After the built-ins and before skills, as the web's parseCommand runs before skill lookup.
        if let o = oneShotKey(key) {
            guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return .invalid(modelHelp) }
            return .modelOneShot(OneShot(model: o.model, thinking: o.thinking, message: raw))
        }
        let after = String(text.drop(while: \.isWhitespace).dropFirst(key.count + 1))
        if after.isEmpty || after.first?.isWhitespace == true,
           let skill = skills.first(where: { $0.userInvocable != false && $0.name == key }) {
            let message = String(after.drop(while: \.isWhitespace))
            return .skill(skill, text: message.isEmpty ? "Use skill \(skill.name)" : "Using skill \(skill.name): \(message)",
                          arguments: after.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return .invalid("Unknown command: /\(key)\(args.first.map { " \($0)" } ?? "")")
    }

    /// The registry's /compact handler: `-t`, `-m` and `-c` flags on the first line, the
    /// continue message on the lines after it.
    private static func parseCompact(_ raw: String) -> Command {
        let lines = raw.components(separatedBy: "\n")
        let multiline = lines.count > 1
        let rest = lines.dropFirst().joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let tokens = tokenize(lines[0]).map(unquote)
        if let bad = tokens.first(where: { $0.hasPrefix("-") && !["-t", "-c", "-m"].contains($0) }) {
            return .invalid("Unknown command: /compact Unknown flag: \(bad)")
        }
        var flags: [String: String] = [:]
        var positional: [String] = []
        var i = 0
        while i < tokens.count {
            let t = tokens[i]
            if ["-t", "-c", "-m"].contains(t) {
                flags[String(t.dropFirst())] = i + 1 < tokens.count ? tokens[i + 1] : ""
                i += 2
            } else {
                positional.append(t)
                i += 1
            }
        }
        var maxTokens: Int?
        if let t = flags["t"] {
            guard let n = Int(t), n > 0 else { return .invalid("Unknown command: /compact -t requires a positive number, got \(t)") }
            maxTokens = n
        }
        if let first = positional.first, !multiline {
            return .invalid("Unknown command: /compact Unexpected argument: \(first)")
        }
        let typedModel = flags["m"].map { $0.trimmingCharacters(in: .whitespaces) }.flatMap { $0.isEmpty ? nil : $0 }
        // handleCompactCommand: the server takes only provider:model-id, so an alias resolves here.
        let model = ModelIdentity.normalizeModelInput(typedModel)
        if let typedModel, model == nil {
            return .invalid("Invalid model format: \"\(typedModel)\". Use an alias or provider:model-id.")
        }
        let c = flags["c"]?.trimmingCharacters(in: .whitespaces)
        let continueMessage = c.flatMap { $0.isEmpty ? nil : $0 } ?? (rest.isEmpty ? nil : rest)
        return .compact(maxOutputTokens: maxTokens, model: model, continueMessage: continueMessage)
    }

    /// The registry's goalCommandDefinition: subcommand and flags on the first line; for an
    /// objective, the lines after it join the first line's text.
    private static func parseGoal(_ raw: String) -> Command {
        let newline = raw.firstIndex(of: "\n")
        let header = newline.map { String(raw[..<$0]) } ?? raw
        let rawBody = newline.map { String(raw[raw.index(after: $0)...]) } ?? ""
        // parseCommandHeaderBody: blank lines around the body go, its indentation stays.
        var lines = rawBody.split(separator: "\n", omittingEmptySubsequences: false)
        let blank = { (l: Substring) in l.allSatisfy { $0 == " " || $0 == "\t" } }
        while lines.count > 1, blank(lines[0]) { lines.removeFirst() }
        while lines.count > 1, blank(lines[lines.count - 1]) { lines.removeLast() }
        let bodyText = lines.joined(separator: "\n")
        let body = bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : bodyText
        let tokens = tokenize(header).map(unquote)
        func invalid(_ input: String, _ usage: String = goalUsage) -> Command { invalidArgs("goal", input: input, usage: usage) }

        guard !tokens.isEmpty || body != nil else { return .goal(.show) }
        let action = tokens.first?.lowercased()
        let simple: [String: Goal] = ["clear": .clear, "pause": .pause, "resume": .resume]
        if let action, let goal = simple[action] { return body.map { invalid($0) } ?? .goal(goal) }
        if action == "complete" {
            if let body { return invalid(body) }
            let rest = tokens.dropFirst()
            if let flag = rest.first(where: { $0.hasPrefix("-") && $0 != "--summary" }) {
                return .invalid("Unknown flag for /goal: \(flag). Usage: \(goalUsage)")
            }
            // minimist with `summary` a string: the flag takes the next word; repeated, it is a list.
            var summaries: [String] = [], positional: [String] = []
            var i = rest.startIndex
            while i < rest.endIndex {
                if rest[i] == "--summary" {
                    let next = rest.index(after: i)
                    let takes = next < rest.endIndex && !rest[next].hasPrefix("-")
                    summaries.append(takes ? rest[next] : "")
                    i = takes ? rest.index(after: next) : next
                } else {
                    positional.append(rest[i])
                    i = rest.index(after: i)
                }
            }
            if !positional.isEmpty { return invalid(positional.joined(separator: " "), "/goal complete --summary \"<summary>\"") }
            let summary = summaries.count == 1 ? summaries[0].trimmingCharacters(in: .whitespacesAndNewlines) : ""
            return .goal(.complete(summary: summary.isEmpty ? nil : summary))
        }
        if action == "budget" {
            if let body { return invalid(body) }
            let budgetUsage = "/goal budget <amount>"
            let rest = Array(tokens.dropFirst())
            guard let amount = rest.first else { return missingArgs("goal", usage: budgetUsage) }
            guard rest.count == 1 else { return invalid(rest.joined(separator: " "), budgetUsage) }
            guard case .value(let cents?) = GoalFormat.budget(amount) else { return invalid(amount, budgetUsage) }
            return .goal(.budget(cents: cents))
        }

        var budget: Int?, turnCap: Int?
        var start = 0
        if tokens.first == "-b" {
            guard tokens.count > 1 else { return missingArgs("goal", usage: goalUsage) }
            guard case .value(let cents?) = GoalFormat.budget(tokens[1]) else { return invalid(tokens[1]) }
            budget = cents
            start = 2
        }
        if start < tokens.count, tokens[start] == "--turns" {
            // parseGoalTurnCap: Number(value), a safe positive integer.
            guard start + 1 < tokens.count else { return missingArgs("goal", usage: goalUsage) }
            let input = tokens[start + 1]
            guard let n = Double(input), n > 0, n <= 9_007_199_254_740_991, n.rounded() == n else { return invalid(input) }
            turnCap = Int(n)
            start += 2
        }
        // Only the leading flags are syntax: the rest is the objective, flag-looking words included.
        let headerObjective = tokens[start...].joined(separator: " ").trimmingCharacters(in: .whitespaces)
        let leadingBlankLine = rawBody.prefix(while: \.isWhitespace).contains(where: \.isNewline)
        let objective = [headerObjective, body ?? ""].filter { !$0.isEmpty }
            .joined(separator: !headerObjective.isEmpty && leadingBlankLine ? "\n\n" : "\n")
        guard !objective.isEmpty else { return missingArgs("goal", usage: goalUsage) }
        return .goal(.set(objective: objective, budgetCents: budget, turnCap: turnCap))
    }

    /// What /model does with `model` (provider:model-id) given `providers.getConfig`, as the
    /// web's model-set handler decides it.
    enum ModelSet: Equatable {
        case refuse(String)
        /// `save`: the provider's model list with the new ID appended, for a custom model the
        /// provider does not list yet.
        case apply(save: (provider: String, models: [JSONValue])?)

        static func == (a: ModelSet, b: ModelSet) -> Bool {
            switch (a, b) {
            case (.refuse(let x), .refuse(let y)): x == y
            case (.apply(let x), .apply(let y)): x?.provider == y?.provider && x?.models == y?.models
            default: false
            }
        }
    }

    static func modelSet(_ model: String, providers: JSONValue?, providersLoadFailed: Bool,
                         builtIns: [String] = ModelName.builtIn) -> ModelSet {
        let provider = ModelName.provider(model)
        let modelId = String(model.dropFirst(provider.count + 1))
        let config = providers?[provider]
        guard ProviderDefinitions.all[provider] != nil || ModelIdentity.isCustomProvider(config) else {
            return .refuse(providersLoadFailed ? "Could not verify provider \"\(provider)\": backend unreachable. Please retry."
                                               : "Unknown provider \"\(provider)\"")
        }
        guard providers != nil, !builtIns.contains(ModelIdentity.normalizeToCanonical(model)),
              ModelIdentity.explicitGatewayPrefix(model) == nil else { return .apply(save: nil) }
        let existing = config?["models"]?.array ?? []
        if existing.contains(where: { ModelIdentity.modelEntryId($0) == modelId }) { return .apply(save: nil) }
        return .apply(save: (provider, existing + [.string(modelId)]))
    }

    /// Words and "quoted strings" (the parser's tokenizeSlashCommandTokens).
    /// iOS Smart Punctuation types `--` as an em dash and `"` as curly quotes, and a pasted
    /// command can carry them: a dash that starts a word is a flag's `--` and curly double quotes
    /// are straight, so flags and quoted words read as typed.
    private static func tokenize(_ s: String) -> [String] {
        let plain = s.replacing(/(^|\s)[\u{2013}\u{2014}](?=\p{L})/) { String($0.1) + "--" }
            .replacing(/[\u{201C}\u{201D}]/, with: "\"")
        return plain.matches(of: /(?:[^\s"]+|"[^"]*")+/).map { String($0.output) }
    }

    private static func unquote(_ t: String) -> String {
        t.count >= 2 && t.hasPrefix("\"") && t.hasSuffix("\"") ? String(t.dropFirst().dropLast()) : t
    }

    // MARK: - /compact request

    static let wordsPerToken = 1.3
    static let defaultWordTarget = 2000

    /// buildCompactionPrompt (src/common/constants/ui.ts).
    static func compactionPrompt(targetWords: Int) -> String {
        """
        Summarize this conversation for a new Assistant to continue helping the user.

        Your summary must be approximately \(targetWords) words.

        Include:
        - The user's overall goal and current task
        - Key decisions made and their rationale
        - Current state of the work (what's done, what's in progress)
        - Important technical details (file paths, function names, configurations)
        - Any errors encountered and how they were resolved
        - Unresolved issues or blockers

        Do not include:
        - Suggestions for next steps
        - Conversational filler or pleasantries
        - Redundant information

        Write in a factual, dense style. Every sentence should convey essential context.
        """
    }

    /// The web's executeCompaction `workspace.sendMessage` body (prepareCompactionMessage with
    /// applyCompactionOverrides). `base` is the composer's send options; `compactDefaults` is the
    /// app config's `agentAiDefaults.compact`.
    static func compactionRequest(workspaceId: String, maxOutputTokens: Int?, model: String?, continueMessage: String?,
                                  attachments: [DraftAttachment], base: [String: JSONValue], compactDefaults: JSONValue?,
                                  skillRefs: [InlineSkills.Ref] = [], followUpMetadata: JSONValue? = nil,
                                  reviews: JSONValue? = nil, nestedFollowUp: JSONValue? = nil,
                                  followUpSendOptions: JSONValue? = nil) -> JSONValue {
        let staged = attachments.filter { if case .staged = $0.kind { true } else { false } }
        let parts = attachments.compactMap(\.filePart)
        let hasReviews = !(reviews?.array ?? []).isEmpty
        let hasContent = nestedFollowUp != nil || continueMessage != nil || !parts.isEmpty || !staged.isEmpty || hasReviews
        var followUp: [String: JSONValue]?
        if hasContent {
            // The web's fc spread keeps the whole nested follow-up (a retried failed /compact's
            // stored content, including reviews and automatic-turn provenance) and fills in only
            // what it lacks; a whitelist rebuild would silently drop fields the backend reads.
            var f: [String: JSONValue] = nestedFollowUp?.object ?? [:]
            f["text"] = .string(StagedAttachmentNotice.append(continueMessage ?? "", staged))
            if !parts.isEmpty { f["fileParts"] = .array(parts.map(\.json)) }
            if hasReviews { f["reviews"] = reviews }
            f["model"] = base["model"]
            f["agentId"] = base["agentId"] ?? "exec"
            // Security: a restricted send's preserved options ride the follow-up (the web's
            // pickPreservedSendOptions); recovery must not redispatch it allow-all or with
            // workspace agents the original turn excluded. Captured before the compact agent's
            // overrides, so they do not leak into the resumed task (the web builds fc from the
            // caller's options before applyCompactionOverrides).
            for key in followUpSendOptionKeys {
                if let v = followUpSendOptions?[key] ?? base[key] { f[key] = v }
            }
            // The refs ride the follow-up, not the compaction request: snapshots the /compact turn
            // persisted would land before the boundary and be summarized away. A retried row keeps
            // its original metadata (the web's buildFollowUpFromSource preserves skill refs).
            if let m = followUpMetadata ?? InlineSkills.metadata(nil, adding: skillRefs) { f["muxMetadata"] = m }
            followUp = f
        }
        let followText = followUp?["text"]?.string ?? ""
        let isDefaultResume = followText.trimmingCharacters(in: .whitespacesAndNewlines) == "Continue" && parts.isEmpty
        let words = maxOutputTokens.map { Int((Double($0) / wordsPerToken).rounded()) } ?? defaultWordTarget
        var message = compactionPrompt(targetWords: words)
        if followUp != nil, !isDefaultResume { message += "\n\nThe user wants to continue with: \(followText)" }

        let preferred = model ?? compactDefaults?["modelString"]?.string.flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0.trimmingCharacters(in: .whitespaces) }
        let effective = preferred ?? base["model"]?.string ?? ""
        var commandLine = "/compact"
        if let maxOutputTokens { commandLine += " -t \(maxOutputTokens)" }
        if let model { commandLine += " -m \(model)" }
        let continueText = followUp != nil && !isDefaultResume && !followText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? followText : nil

        var parsed: [String: JSONValue] = [:]
        if let preferred { parsed["model"] = .string(preferred) }
        if let maxOutputTokens { parsed["maxOutputTokens"] = .number(Double(maxOutputTokens)) }
        if let followUp { parsed["followUpContent"] = .object(followUp) }

        var options = base
        options["agentId"] = "compact"
        options["skipAiSettingsPersistence"] = true
        options["model"] = .string(effective)
        if let t = compactDefaults?["thinkingLevel"]?.string { options["thinkingLevel"] = .string(t) }
        if let maxOutputTokens { options["maxOutputTokens"] = .number(Double(maxOutputTokens)) }
        options["toolPolicy"] = [["regex_match": ".*", "action": "disable"]]
        options["muxMetadata"] = [
            "type": "compaction-request",
            "rawCommand": .string(continueText.map { "\(commandLine)\n\($0)" } ?? commandLine),
            "commandPrefix": .string(commandLine),
            "parsed": .object(parsed),
            "requestedModel": .string(effective),
        ]
        return ["workspaceId": .string(workspaceId), "message": .string(message), "options": .object(options)]
    }

    /// The web's pickPreservedSendOptions fields (src/common/types/message.ts): a restricted
    /// send's options ride its compaction follow-up so recovery never redispatches it allow-all.
    static let followUpSendOptionKeys = ["thinkingLevel", "reasoningMode", "serviceTier",
                                         "additionalSystemInstructions", "providerOptions",
                                         "disableWorkspaceAgents", "toolPolicy", "strictAgentResolution",
                                         "skipAiSettingsPersistence"]

    /// buildAgentSkillMetadata for a slash invocation.
    static func skillMetadata(_ skill: InvocableSkill, rawCommand: String, arguments: String) -> JSONValue {
        [
            "type": "agent-skill", "rawCommand": .string(rawCommand), "commandPrefix": .string("/\(skill.name)"),
            "skillName": .string(skill.name), "scope": .string(skill.scope), "arguments": .string(arguments),
            "agentSkillRefs": [["skillName": .string(skill.name), "scope": .string(skill.scope), "source": "slash"]],
        ]
    }
}
