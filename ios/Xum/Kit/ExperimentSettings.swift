import Foundation

/// Settings > Experiments (ExperimentsSection.tsx). Only turns features on and off; the options of
/// an enabled experiment live in the page they belong to, which its row links to.
enum ExperimentSettings {
    struct Definition: Equatable {
        let id: String
        let name: String
        let showInSettings: Bool
        let description: String
    }

    /// EXPERIMENTS in src/common/constants/experiments.ts, in its order (pinned by
    /// src/browser/features/Settings/iosSettingsMirror.test.ts). Platform restrictions are left out:
    /// like the web in a browser, iOS does not know the server's platform, so none applies.
    static let all: [Definition] = [
        Definition(id: "tokenBudget", name: "Token-budget context windows", showInSettings: false,
                   description: "Start fresh context windows instead of automatic summaries, with session_history for retrieval and a /memories/session/ checkpoint. Requires Agent Memory and session_history; continuous compaction and RLM take precedence."),
        Definition(id: "continuous-compaction", name: "Continuous Compaction", showInSettings: false,
                   description: "Compact older context between turns while preserving recent messages verbatim"),
        Definition(id: "programmatic-tool-calling", name: "Programmatic Tool Calling", showInSettings: true,
                   description: "Replace the standard toolset with a sandboxed code_execution tool; bridged tools are called as xum.<tool>(...) from JS"),
        Definition(id: "rlm-mode", name: "RLM Mode", showInSettings: true,
                   description: "Kernel-first exclusive toolset: code_execution becomes the primary tool, backed by a persistent sandbox kernel (vars survive across calls/turns, bulk file loads, result handles, fire-and-forget sub-agents). Requires Programmatic Tool Calling."),
        Definition(id: "configurable-bind-url", name: "Expose API server on LAN/VPN", showInSettings: true,
                   description: "Allow Xum to listen on a non-localhost address so other devices on your LAN/VPN can connect. Anyone on your network with the auth token can access your Xum API. HTTP only; use only on trusted networks (Tailscale recommended)."),
        Definition(id: "multi-project-workspaces", name: "Multi-project workspaces", showInSettings: true,
                   description: "Enable workspaces that can span multiple projects instead of a single project"),
        Definition(id: "agent-browser", name: "Agent Browser", showInSettings: true,
                   description: "Show the Browser tab in the right sidebar for live agent-browser viewing"),
        Definition(id: "portable-desktop", name: "Portable Desktop", showInSettings: true,
                   description: "Enable virtual desktop sessions for GUI-based agent interactions"),
        Definition(id: "memory", name: "Agent Memory", showInSettings: true,
                   description: "Enable the agent memory tool and memory index (global / project / workspace scopes, plus a session scope in token-budget mode)"),
        Definition(id: "memory-consolidation", name: "Memory Consolidation", showInSettings: true,
                   description: "Background dream agent that consolidates memory files after compaction, on idle, and at archive"),
        Definition(id: "claude-skills-compat", name: "Claude compatibility", showInSettings: true,
                   description: "Also read skills from .claude/skills and ~/.claude/skills, plus global instructions from ~/.claude/CLAUDE.md (read-only, lowest precedence)"),
        Definition(id: "skill-dynamic-context", name: "Skill dynamic context injection", showInSettings: true,
                   description: "When you invoke a skill, whole-line !`command` directives in SKILL.md run in the workspace and are replaced with their output before the model sees the skill. Commands come from skill files, so only enable this if you trust the skills in your projects."),
        Definition(id: "artifacts", name: "Artifacts", showInSettings: true,
                   description: "Show files the agent writes to $XUM_SCRATCH_DIR/artifacts in an Artifacts tab, with previews for Markdown, JSON, CSV, images, diffs, Mermaid and sandboxed HTML/SVG. Works on every runtime with a scratch dir (devcontainers need a local Docker daemon)."),
        Definition(id: "artifacts-agent-interface", name: "Agent interface view", showInSettings: true,
                   description: "Show the agent's status page (status.html) instead of the chat transcript by default. Switch back to the chat at any time; the message box stays at the bottom."),
        Definition(id: "artifacts-status-page-agent", name: "Status page agent", showInSettings: true,
                   description: "A dedicated status page agent keeps status.html current with the model you pick under Settings > Agents > Status Page; the main agent only sends it short updates. Needs Agent interface view."),
        Definition(id: "mcp-apps", name: "MCP Apps", showInSettings: true,
                   description: "Show the interactive views (ui:// resources) that MCP server tools declare, each in its own right-sidebar tab, plus the server entry points in the menu bar and command palette. Views run sandboxed and cannot reach the network unless you approve their domains."),
        Definition(id: "auto-model-routing", name: "Auto model routing", showInSettings: true,
                   description: "Add Auto entries to the composer model and thinking selectors. Prompts sent with Auto are classified by difficulty with your chosen AI SDK evaluation model and run on the model and thinking level mapped to the chosen tier"),
        Definition(id: "sessionTapes", name: "Session tapes", showInSettings: true,
                   description: "Record each chat subscription as a JSONL tape under the Xum home (perf/tapes) for local performance replay. Tapes are not masked: they contain the full chat, tool data and metadata, so treat them as sensitive. They stay on the machine running the Xum backend this window is connected to (this machine for the desktop app) and are never uploaded or included in diagnostics. Do not share them. Applies to chats opened after you enable it."),
        Definition(id: "perfFlightRecorder", name: "Performance flight recorder", showInSettings: true,
                   description: "Record event-loop delay, garbage collection, heap and long-frame samples in memory to help diagnose slowness. After a detected stall it also writes a short CPU profile of the activity that follows (not the stall itself) to perf/captures in the Xum home folder (~/.xum by default). Starting a profile pauses the backend for a moment (over a second on a busy machine). Samples and profiles stay on the machine running the Xum backend this window is connected to (this machine for the desktop app); nothing is sent to any other service"),
        Definition(id: "relaxedSessionDurability", name: "Relaxed session durability", showInSettings: true,
                   description: "Stop forcing chat history and other session files to disk (fsync) after each write, and leave flushing to the operating system. On a file system with slow fsync (ZFS, network or busy disks) this keeps the backend from pausing on every message you send. If the machine running the Xum backend crashes or loses power, the last few seconds of chat may be lost; quitting Xum normally loses nothing. Applies at once"),
        Definition(id: "bash-only", name: "Bash-only mode", showInSettings: true,
                   description: "The model's tools are bash and attach_file, without the provider's web search; every other Xum tool and MCP server is a `xum tool` command it runs from bash. Applies to local and worktree workspaces with the agent sandbox off; other chats keep the full toolset. A Xum server not started as the desktop app or the `xum` command, such as the Docker image, keeps the full toolset in every chat. Plan agents cannot be picked in a bash-only chat."),
    ]

    /// SUB_EXPERIMENT_PARENTS in settingsRegistry.tsx: each renders under its parent while the
    /// parent is on, since it is a no-op while the parent is off.
    static let parents: [String: String] = [
        "memory-consolidation": "memory",
        "rlm-mode": "programmatic-tool-calling",
        "artifacts-agent-interface": "artifacts",
        "artifacts-status-page-agent": "artifacts",
    ]

    /// The rows of the flat list: shown in Settings and not nested under a parent.
    static var topLevel: [Definition] { all.filter { $0.showInSettings && parents[$0.id] == nil } }

    /// visibleArtifactsSubExperimentIds: Status page agent does nothing without Agent interface view.
    static func children(of parent: String, enabled: (String) -> Bool) -> [Definition] {
        all.filter { parents[$0.id] == parent }
            .filter { $0.id != "artifacts-status-page-agent" || enabled("artifacts-agent-interface") }
    }

    /// EXPERIMENT_CONFIG_SETTINGS: the page that holds an enabled experiment's options.
    static let configPages: [String: (page: SettingsPage, label: String)] = [
        "configurable-bind-url": (.serverAccess, "Server access"),
        "memory-consolidation": (.memory, "Memory"),
        "artifacts": (.sandbox, "Sandbox & limits"),
        "auto-model-routing": (.models, "Models"),
    ]

    /// Turning LAN access off also resets the bind settings, once the toggle is saved.
    static func calls(toggling id: String, _ enabled: Bool) -> [SettingsCall] {
        var calls = [SettingsCalls.experiment(id, enabled)]
        if id == "configurable-bind-url", !enabled {
            calls.append(SettingsCall("server/setApiServerSettings", ["bindHost": .null, "port": .null, "serveWebUi": .null]))
        }
        return calls
    }

    /// isPortableDesktopBinaryMissing over `desktop/getPrereqStatus`.
    static func portableDesktopMissing(_ status: JSONValue?) -> Bool {
        status?["available"]?.bool != true && status?["reason"]?.string == "binary_not_found"
    }
}
