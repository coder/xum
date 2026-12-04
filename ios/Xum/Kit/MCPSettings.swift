import Foundation

/// One `mcp.list` entry (src/common/orpc/schemas/mcp.ts `MCPServerInfo`).
struct MCPServer: Identifiable, Equatable {
    enum Transport: String, CaseIterable { case stdio, http, sse, auto }

    var id: String { name }
    let name: String
    let transport: Transport
    /// The command (stdio) or URL (remote).
    let target: String
    let headers: [MCPHeader]
    let disabled: Bool
    /// nil allows every tool.
    let toolAllowlist: [String]?
    /// Set for servers a plugin provides: they cannot be edited or removed here.
    let pluginName: String?
    /// The managed Claude Design server.
    let managed: Bool

    var isRemote: Bool { transport != .stdio }
    var editable: Bool { pluginName == nil && !managed && name != MCPCalls.claudeDesignServer }

    init?(name: String, json: JSONValue) {
        guard json.object != nil else { return nil }
        self.name = name
        transport = Transport(rawValue: json["transport"]?.string ?? "stdio") ?? .stdio
        target = (transport == .stdio ? json["command"]?.string : json["url"]?.string) ?? ""
        headers = MCPHeader.parse(json["headers"])
        disabled = json["disabled"]?.bool ?? false
        toolAllowlist = json["toolAllowlist"]?.array?.compactMap(\.string)
        pluginName = json["plugin"]?["pluginName"]?.string
        managed = json["managed"]?.string != nil
    }

    /// The map `mcp.list` returns, by name.
    static func list(_ json: JSONValue) -> [MCPServer] {
        (json.object ?? [:]).compactMap { MCPServer(name: $0.key, json: $0.value) }.sorted { $0.name < $1.name }
    }

    static func transportLabel(_ t: Transport) -> String {
        switch t {
        case .stdio: "Stdio"
        case .http: "HTTP (Streamable)"
        case .sse: "SSE (Legacy)"
        case .auto: "Auto (HTTP → SSE)"
        }
    }
}

/// An HTTP header of a remote MCP server: a plain value or a global secret's key.
struct MCPHeader: Identifiable, Equatable {
    var id = UUID()
    var name: String
    var value: String
    var isSecret: Bool

    static func == (a: MCPHeader, b: MCPHeader) -> Bool { a.name == b.name && a.value == b.value && a.isSecret == b.isSecret }

    static func parse(_ json: JSONValue?) -> [MCPHeader] {
        (json?.object ?? [:]).sorted { $0.key < $1.key }.compactMap { k, v in
            if let s = v.string { return MCPHeader(name: k, value: s, isSecret: false) }
            if let key = v["secret"]?.string { return MCPHeader(name: k, value: key, isSecret: true) }
            return nil
        }
    }

    /// `mcpHeaderRowsToRecord` (src/browser/utils/mcpHeaders.ts): fully empty rows are skipped;
    /// an unknown secret key is only a warning.
    static func record(_ headers: [MCPHeader], knownSecretKeys: Set<String>? = nil) -> (headers: JSONValue?, errors: [String], warnings: [String]) {
        var errors: [String] = [], warnings: [String] = []
        var out: [String: JSONValue] = [:]
        var seen: [String: String] = [:]
        let newline = { (s: String) in s.contains("\n") || s.contains("\r") }
        for row in headers {
            let name = row.name.trimmingCharacters(in: .whitespaces)
            if name.isEmpty, row.value.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            if name.isEmpty { errors.append("Header name is required"); continue }
            if newline(name) { errors.append("Header name '\(name)' must not contain newlines"); continue }
            if name.contains(":") { errors.append("Header name '\(name)' must not include ':'"); continue }
            if let prior = seen[name.lowercased()] { errors.append("Duplicate header '\(name)' (conflicts with '\(prior)')"); continue }
            seen[name.lowercased()] = name
            if !row.isSecret {
                if newline(row.value) { errors.append("Header '\(name)' value must not contain newlines"); continue }
                out[name] = .string(row.value)
                continue
            }
            let secret = row.value.trimmingCharacters(in: .whitespaces)
            if secret.isEmpty { errors.append("Secret name is required for header '\(name)'"); continue }
            if newline(secret) { errors.append("Secret name '\(secret)' must not contain newlines"); continue }
            out[name] = ["secret": .string(secret)]
            if let known = knownSecretKeys, !known.contains(secret) { warnings.append("Secret '\(secret)' is not defined in this project") }
        }
        return (out.isEmpty ? nil : .object(out), errors, warnings)
    }
}

/// An `mcp.test` answer.
enum MCPTestOutcome: Equatable {
    case ok(tools: [String], serverName: String?)
    case failed(String, oauth: Bool)

    init(_ json: JSONValue) {
        if json["success"]?.bool == true {
            self = .ok(tools: json["tools"]?.array?.compactMap(\.string) ?? [], serverName: json["serverInfo"]?["name"]?.string)
        } else {
            self = .failed(json["error"]?.string ?? "The test failed", oauth: json["oauthChallenge"]?.object != nil)
        }
    }
}

/// The MCP page's calls (src/browser/features/Settings/Sections/MCPSettingsSection.tsx).
enum MCPCalls {
    static let claudeDesignServer = "claude_design"
    static let list = SettingsCall("mcp/list", .object([:]))

    static func setEnabled(_ name: String, _ enabled: Bool) -> SettingsCall {
        SettingsCall("mcp/setEnabled", ["name": .string(name), "enabled": .bool(enabled)])
    }

    static func remove(_ name: String) -> SettingsCall {
        SettingsCall("mcp/remove", ["name": .string(name)])
    }

    static func setToolAllowlist(_ name: String, _ tools: [String]) -> SettingsCall {
        SettingsCall("mcp/setToolAllowlist", ["name": .string(name), "toolAllowlist": .array(tools.map(JSONValue.string))])
    }

    static func test(name: String) -> SettingsCall {
        SettingsCall("mcp/test", ["name": .string(name)])
    }

    /// A draft test: stdio sends only the command (the web never runs a stdio server on its own);
    /// a remote draft sends the name too so stored OAuth credentials apply.
    static func testDraft(name: String, transport: MCPServer.Transport, target: String, headers: [MCPHeader]) -> SettingsCall {
        var o: [String: JSONValue] = [:]
        if transport == .stdio {
            o["command"] = .string(target)
        } else {
            let n = name.trimmingCharacters(in: .whitespaces)
            if !n.isEmpty { o["name"] = .string(n) }
            o["transport"] = .string(transport.rawValue)
            o["url"] = .string(target)
            if let h = MCPHeader.record(headers).headers { o["headers"] = h }
        }
        return SettingsCall("mcp/test", .object(o))
    }

    /// `mcp.add` is add-or-replace; Edit saves through it too.
    static func add(name: String, transport: MCPServer.Transport, target: String, headers: [MCPHeader]) -> SettingsCall {
        var o: [String: JSONValue] = ["name": .string(name.trimmingCharacters(in: .whitespaces)), "transport": .string(transport.rawValue)]
        if transport == .stdio {
            o["command"] = .string(target.trimmingCharacters(in: .whitespaces))
        } else {
            o["url"] = .string(target.trimmingCharacters(in: .whitespaces))
            if let h = MCPHeader.record(headers).headers { o["headers"] = h }
        }
        return SettingsCall("mcp/add", .object(o))
    }

    static let duplicateNameError = "A server with this name already exists"

    /// `getMcpServerUrlError` (src/common/utils/mcp/serverUrl.ts).
    static func urlError(_ s: String) -> String? {
        guard let u = URL(string: s.trimmingCharacters(in: .whitespaces)), let scheme = u.scheme, u.host() != nil || scheme != "http" && scheme != "https" else {
            return "URL must be an absolute http:// or https:// URL"
        }
        let lower = scheme.lowercased()
        return lower == "http" || lower == "https" ? nil : "URL must use http:// or https://"
    }

    // OAuth (MCPSettingsSection.tsx:674). A phone cannot receive the desktop flow's loopback
    // redirect, so iOS uses the server flow, as the web does in browser mode.
    static func authStatus(url: String, name: String) -> SettingsCall {
        SettingsCall("mcpOauth/getAuthStatus", ["serverUrl": .string(url), "serverName": .string(name)])
    }

    static func logout(url: String) -> SettingsCall {
        SettingsCall("mcpOauth/logout", ["serverUrl": .string(url)])
    }

    static func startServerFlow(name: String, flowId: String, pending: (MCPServer.Transport, String)?) -> SettingsCall {
        var o: [String: JSONValue] = ["serverName": .string(name), "flowId": .string(flowId)]
        if let (t, url) = pending { o["pendingServer"] = ["transport": .string(t.rawValue), "url": .string(url)] }
        return SettingsCall("mcpOauth/startServerFlow", .object(o))
    }

    static func waitForServerFlow(_ flowId: String) -> SettingsCall {
        SettingsCall("mcpOauth/waitForServerFlow", ["flowId": .string(flowId)])
    }

    static func cancelServerFlow(_ flowId: String) -> SettingsCall {
        SettingsCall("mcpOauth/cancelServerFlow", ["flowId": .string(flowId)])
    }

    // Allowed view domains (McpAppViewDomains.tsx:35, :59).
    static let listViewDomains = SettingsCall("mcpApps/listViewDomains")

    static func revokeViewDomains(projectPath: String, serverName: String) -> SettingsCall {
        SettingsCall("mcpApps/revokeViewDomains", ["projectPath": .string(projectPath), "serverName": .string(serverName)])
    }

    // Claude Design (ClaudeDesignCard.tsx:40, :60, :244).
    static let designStatus = SettingsCall("mcp/designStatus")

    static func connectDesign(source: DesignSource) -> SettingsCall {
        SettingsCall("mcp/configureDesign", ["reuseEnabled": true, "source": source.json])
    }

    static let disconnectDesign = SettingsCall("mcp/configureDesign", ["reuseEnabled": false])
}

/// Where the backend reads the Claude Code credentials for Claude Design.
enum DesignSource: Equatable {
    case file(path: String)
    case keychain(service: String, account: String)

    static let defaultKeychainService = "Claude Code-credentials"

    var json: JSONValue {
        switch self {
        case .file(let path): ["type": "file", "path": .string(path)]
        case .keychain(let service, let account): ["type": "keychain", "service": .string(service), "account": .string(account)]
        }
    }

    init?(json: JSONValue?) {
        switch json?["type"]?.string {
        case "file": self = .file(path: json?["path"]?.string ?? "")
        case "keychain": self = .keychain(service: json?["service"]?.string ?? Self.defaultKeychainService, account: json?["account"]?.string ?? "")
        default: return nil
        }
    }
}
