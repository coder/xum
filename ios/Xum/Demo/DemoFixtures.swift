import Foundation

/// The demo server's bundled data (`Demo/Fixtures`): the shapes a real server sends, with content
/// written for the demo. Times are kept relative to `fixtureNow`, so the demo always looks recent.
nonisolated struct DemoFixtures: Sendable {
    var version: JSONValue = .null
    /// `projects.list`: `[path, config]` pairs.
    var projects: JSONValue = []
    var workspaces: [JSONValue] = []
    var activity: [String: JSONValue] = [:]
    var config: JSONValue = .null
    var providers: JSONValue = .null
    var agents: JSONValue = []
    var skills: JSONValue = .null
    var pluginSlashCommands: JSONValue = []
    /// History rows by workspace id.
    var chats: [String: [JSONValue]] = [:]
    var scripts: [DemoScript] = []

    static func load(now: Date = Date(), bundle: Bundle = .main) -> DemoFixtures {
        var f = DemoFixtures()
        let server = json("demo-server", bundle)
        let shift = now.timeIntervalSince1970 * 1000 - (server?["fixtureNow"]?.double ?? 0)
        func moved(_ v: JSONValue?) -> JSONValue? { v.map { shifted($0, by: shift) } }
        f.version = server?["version"] ?? .null
        f.projects = moved(server?["projects"]) ?? []
        f.workspaces = moved(server?["workspaces"])?.array ?? []
        f.activity = moved(server?["activity"])?.object ?? [:]
        f.config = server?["config"] ?? .null
        f.providers = server?["providers"] ?? .null
        f.agents = server?["agents"] ?? []
        f.skills = server?["skills"] ?? .null
        f.pluginSlashCommands = server?["pluginSlashCommands"] ?? []
        f.chats = (moved(json("demo-chats", bundle))?.object ?? [:]).mapValues { $0.array ?? [] }
        f.scripts = (json("demo-turns", bundle)?["scripts"]?.array ?? []).compactMap(DemoScript.init(json:))
        return f
    }

    private static func json(_ name: String, _ bundle: Bundle) -> JSONValue? {
        guard let url = bundle.url(forResource: name, withExtension: "json"), let data = try? Data(contentsOf: url) else { return nil }
        return JSONValue.parse(data)
    }

    private static let msKeys: Set<String> = ["timestamp", "recency"]
    private static let isoKeys: Set<String> = ["createdAt", "pinnedAt"]

    /// Moves every time field by `ms`, whatever its depth.
    static func shifted(_ v: JSONValue, by ms: Double) -> JSONValue {
        switch v {
        case .array(let a):
            return .array(a.map { shifted($0, by: ms) })
        case .object(let o):
            return .object(Dictionary(uniqueKeysWithValues: o.map { key, value in
                if msKeys.contains(key), let n = value.double { return (key, .number((n + ms).rounded())) }
                if isoKeys.contains(key), let s = value.string, let d = ISO8601DateFormatter.xum.date(from: s) {
                    return (key, .string(ISO8601DateFormatter.xum.string(from: d.addingTimeInterval(ms / 1000))))
                }
                return (key, shifted(value, by: ms))
            }))
        default:
            return v
        }
    }
}

/// One scripted reply (`demo-turns.json`): what the agent thinks, calls and says.
nonisolated struct DemoScript: Sendable {
    enum Step: Sendable {
        case reasoning(String)
        case text(String)
        /// `approval`: the call first waits on a sandbox approval card; `denied` is its result
        /// when the user says no.
        case tool(name: String, args: JSONValue, liveOutput: String?, result: JSONValue, approval: String?, denied: JSONValue?)
        /// An `ask_user_question` call, which waits for the user's answer.
        case question(args: JSONValue)
    }

    var id: String
    /// A message holding one of these gets this script; scripts without any take turns.
    var keywords: [String]
    var steps: [Step]

    init?(json: JSONValue) {
        guard let id = json["id"]?.string else { return nil }
        self.id = id
        keywords = (json["keywords"]?.array ?? []).compactMap(\.string)
        steps = (json["steps"]?.array ?? []).compactMap { s in
            switch s["type"]?.string {
            case "reasoning": s["text"]?.string.map(Step.reasoning)
            case "text": s["text"]?.string.map(Step.text)
            case "tool":
                s["toolName"]?.string.map {
                    .tool(name: $0, args: s["args"] ?? [:], liveOutput: s["liveOutput"]?.string, result: s["result"] ?? .null,
                          approval: s["approval"]?["reason"]?.string, denied: s["deniedResult"])
                }
            case "question": s["args"].map(Step.question)
            default: nil
            }
        }
    }

    /// The script for a message: the first whose keyword it holds, else the `turn`th of the rest.
    static func pick(_ scripts: [DemoScript], message: String, turn: Int) -> DemoScript? {
        let text = message.lowercased()
        if let hit = scripts.first(where: { s in s.keywords.contains { text.contains($0) } }) { return hit }
        let plain = scripts.filter(\.keywords.isEmpty)
        return plain.isEmpty ? scripts.first : plain[turn % plain.count]
    }
}

nonisolated extension JSONValue {
    /// The object with `key` set; anything else is returned as it is.
    func setting(_ key: String, _ value: JSONValue) -> JSONValue {
        guard case .object(var o) = self else { return self }
        o[key] = value
        return .object(o)
    }
}
