import Foundation

/// A step row's human label over its target, as the web's per-tool cards head them
/// (MemoryToolCall.tsx, ArtifactToolCall.tsx, ...). Tools without one, MCP tools among them,
/// keep the raw name and the generic summary.
struct ToolHeadline: Equatable {
    var title: String
    var detail: String?

    /// The SF Symbols of the web's TOOL_NAME_TO_ICON (ToolPrimitives.tsx) beyond the step kinds.
    static let icons: [String: String] = [
        "bash_output": "terminal",
        "bash_background_list": "list.bullet",
        "bash_background_terminate": "stop",
        "workflow_run": "sparkles",
        "workflow_resume": "arrow.counterclockwise",
        "agent_report": "doc.text",
        "agent_skill_read": "graduationcap",
        "agent_skill_read_file": "graduationcap",
        "agent_skill_list": "square.grid.2x2",
        "models_list": "cpu",
        "ask_user_question": "questionmark.bubble",
        "session_history": "clock.arrow.circlepath",
        "new_context": "arrow.counterclockwise",
        "memory": "brain",
        "attach_file": "paperclip",
        "artifact": "sidebar.right",
        "artifact_list": "sidebar.right",
        "artifact_read": "sidebar.right",
        "desktop_screenshot": "display",
        "desktop_move_mouse": "arrow.up.and.down.and.arrow.left.and.right",
        "desktop_click": "cursorarrow.click",
        "desktop_double_click": "cursorarrow.click.2",
        "desktop_drag": "hand.draw",
        "desktop_scroll": "arrow.up.arrow.down",
        "desktop_type": "keyboard",
        "desktop_key_press": "keyboard",
        "computer": "display",
        "todo_write": "list.bullet",
        "todo_read": "list.bullet",
        "web_fetch": "globe",
        "web_search": "globe",
        "notify": "bell",
        "tool_catalog_search": "magnifyingglass",
        "tool_search": "magnifyingglass",
        "review_pane_update": "sparkles",
        "review_pane_get": "eye",
        "analytics_query": "cylinder",
        "task": "arrow.triangle.branch",
        "task_await": "arrow.triangle.branch",
        "task_list": "arrow.triangle.branch",
        "task_retitle": "pencil",
        "task_stop": "stop",
        "task_remove": "trash",
        "task_send_message": "ellipsis.bubble",
        "task_apply_git_patch": "arrow.triangle.merge",
        "task_workspace_lifecycle": "square.3.layers.3d",
        "set_goal": "target",
        "get_goal": "target",
        "complete_goal": "checkmark.circle",
        "heartbeat": "waveform.path.ecg",
        "timeline_event": "sparkles",
        "status_update": "rectangle.topthird.inset.filled",
    ]

    private static let historyVerbs = [
        "list_windows": "List windows", "list_items": "List items", "search": "Search",
        "read_item": "Read item", "list_sessions": "List sessions", "read": "Read",
    ]

    static func of(_ t: ToolCall) -> ToolHeadline? {
        func arg(_ key: String) -> String? {
            guard let s = t.input[key]?.string, !s.isEmpty else { return nil }
            return ChatFormat.firstLine(s)
        }
        switch t.name {
        case "memory":
            let target = arg("command") == "rename"
                ? [arg("old_path") ?? arg("path"), arg("new_path")].compactMap { $0 }.joined(separator: " → ")
                : arg("path")
            return ToolHeadline(title: "Memory", detail: joined(arg("command"), target))
        case "artifact":
            let path = arg("path")
            let title = arg("title").flatMap { $0 == path.map(basename) ? nil : $0 }
            return ToolHeadline(title: "Artifact", detail: [path, title].compactMap { $0 }.joined(separator: " · ").nilIfEmpty)
        case "artifact_list": return ToolHeadline(title: "List artifacts", detail: arg("scope") == "shelf" ? "shelf" : nil)
        case "artifact_read": return ToolHeadline(title: "Read artifact", detail: joined(arg("scope"), arg("path")))
        case "agent_skill_read": return ToolHeadline(title: "Read skill", detail: arg("name"))
        case "agent_skill_read_file": return ToolHeadline(title: "Read skill file", detail: joined(arg("name"), arg("filePath")))
        case "agent_skill_list": return ToolHeadline(title: "List skills")
        case "attach_file": return ToolHeadline(title: "Attach file", detail: arg("path"))
        case "web_fetch":
            return ToolHeadline(title: "Fetch", detail: arg("url").map { URL(string: $0)?.host() ?? $0 })
        case "web_search": return ToolHeadline(title: "Web search", detail: arg("query"))
        case "notify": return ToolHeadline(title: "Notify", detail: arg("title"))
        case "timeline_event": return ToolHeadline(title: "Timeline", detail: arg("description"))
        case "session_history":
            return ToolHeadline(title: arg("action").flatMap { historyVerbs[$0] } ?? "Session history", detail: arg("query"))
        case "task": return ToolHeadline(title: "Task", detail: arg("title") ?? arg("prompt"))
        case "task_await": return ToolHeadline(title: "Wait for tasks")
        case "todo_read": return ToolHeadline(title: "Read todos")
        case "set_goal": return ToolHeadline(title: "Set goal", detail: arg("objective"))
        case "get_goal": return ToolHeadline(title: "Goal")
        case "complete_goal": return ToolHeadline(title: "Complete goal", detail: arg("summary"))
        default: return nil
        }
    }

    private static func joined(_ parts: String?...) -> String? {
        parts.compactMap { $0 }.joined(separator: " ").nilIfEmpty
    }

    private static func basename(_ path: String) -> String {
        path.split(separator: "/").last.map(String.init) ?? path
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
