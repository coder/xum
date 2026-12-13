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
    /// What `git` would report per workspace: the diff base and each changed file with its diff.
    var changes: [String: JSONValue] = [:]
    /// The models `providers.searchModelCatalog` searches.
    var catalog: [JSONValue] = []
    var mcp: [String: JSONValue] = [:]
    var sandbox: JSONValue = .null
    var limits: JSONValue = .null
    /// One seeded memory file per scope (path, content, pinned), served once the experiment is on.
    var memory: JSONValue = []
    /// Answers no demo write changes the shape of, by procedure.
    var reads: [String: JSONValue] = [:]

    static func load(now: Date = Date(), bundle: Bundle = .main,
                     environment: [String: String] = ProcessInfo.processInfo.environment) -> DemoFixtures {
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
        f.changes = server?["changes"]?.object ?? [:]
        f.catalog = server?["catalog"]?.array ?? []
        f.mcp = server?["mcp"]?.object ?? [:]
        f.sandbox = server?["sandbox"] ?? .null
        f.limits = server?["limits"] ?? .null
        f.memory = server?["memory"] ?? []
        f.reads = server?["reads"]?.object ?? [:]
        f.chats = (moved(json("demo-chats", bundle))?.object ?? [:]).mapValues { $0.array ?? [] }
        f.scripts = (json("demo-turns", bundle)?["scripts"]?.array ?? []).compactMap(DemoScript.init(json:))
        #if DEBUG
        seedUatModels(into: &f, environment: environment)
        #endif
        return f
    }

    /// DEBUG only, for the Settings-search UAT (`XumUITests`): grows the custom Acme provider's
    /// model list so the Models page's Model Fallbacks row sits far below the fold, past long
    /// unanchored stretches the landing has to cross. The shipped demo fixture stays lean.
    #if DEBUG
    private static func seedUatModels(into f: inout DemoFixtures, environment: [String: String]) {
        guard let count = Int(environment["XUM_UAT_ACME_MODELS"] ?? ""), count > 0,
              var acme = f.providers.object?["acme"]?.object else { return }
        acme["models"] = .array((1...count).map { .string(String(format: "acme/demo-%02d", $0)) })
        var providers = f.providers.object ?? [:]
        providers["acme"] = .object(acme)
        f.providers = .object(providers)
    }
    #endif

    private static func json(_ name: String, _ bundle: Bundle) -> JSONValue? {
        guard let url = bundle.url(forResource: name, withExtension: "json"), let data = try? Data(contentsOf: url) else { return nil }
        return JSONValue.parse(data)
    }

    private static let msKeys: Set<String> = ["timestamp", "recency"]
    private static let isoKeys: Set<String> = ["createdAt", "pinnedAt", "archivedAt", "unarchivedAt"]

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
    /// A message holding one of these gets this script; any other message takes the next one.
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

    /// The script for a message: the first whose keyword it holds, else the one after the chat's
    /// `last`, so its sends walk through every kind of turn.
    static func pick(_ scripts: [DemoScript], message: String, after last: String?) -> DemoScript? {
        let text = message.lowercased()
        if let hit = scripts.first(where: { s in s.keywords.contains { text.contains($0) } }) { return hit }
        let next = scripts.firstIndex { $0.id == last }.map { $0 + 1 } ?? 0
        return scripts.isEmpty ? nil : scripts[next % scripts.count]
    }
}

nonisolated extension JSONValue {
    /// The object with `key` set; anything else is returned as it is.
    func setting(_ key: String, _ value: JSONValue) -> JSONValue {
        guard case .object(var o) = self else { return self }
        o[key] = value
        return .object(o)
    }

    /// The object without `key`, or with it when `value` is not null.
    func setting(_ key: String, orRemoving value: JSONValue?) -> JSONValue {
        guard case .object(var o) = self else { return self }
        o[key] = value.flatMap { $0.isNull ? nil : $0 }
        return .object(o)
    }
}
