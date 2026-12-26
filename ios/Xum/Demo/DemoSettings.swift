import CryptoKit
import Foundation

/// One global memory file of the session.
nonisolated struct DemoMemoryFile: Sendable {
    var content: String
    var pinned = false
    var lastAccessedAt: Double

    var sha256: String { SHA256.hash(data: Data(content.utf8)).map { String(format: "%02x", $0) }.joined() }
}

/// Settings: every page reads the session's state, and a write changes it the way the server's
/// handler does, then announces `config.onConfigChanged` where the server would.
extension DemoServer {
    nonisolated private static let void = Reply.ok(.null)
    nonisolated private static func now() -> Double { (Date().timeIntervalSince1970 * 1000).rounded() }

    /// Provider fields a write stores as given. A secret (an API key, a cloud credential) is never
    /// kept: only that one is set.
    nonisolated private static let providerFields: Set<String> = [
        "displayName", "apiKeyFile", "sessionHeader", "deploymentUrl", "providerType", "codexOauthDefaultAuth", "serviceTier", "wireFormat",
        "webSocketTransportEnabled", "cyberModelEnabled", "store", "cacheTtl", "cacheKeepWarm", "disableBetaFeatures",
    ]

    func settingsReply(_ procedure: String, _ body: JSONValue?) -> Reply? {
        switch procedure {
        case "providers/setProviderConfig": return setProviderConfig(body)
        case "providers/setModels":
            guard let provider = body?["provider"]?.string, let models = body?["models"], models.array != nil else { return .badRequest }
            return editProvider(provider) { $0.setting("models", models) }
        case "providers/addCustomProvider": return addCustomProvider(body)
        case "providers/removeCustomProvider":
            guard let provider = body?["provider"]?.string else { return .badRequest }
            state.providers = state.providers.setting(provider, orRemoving: nil)
            return .success()
        case "providers/searchModelCatalog": return searchModelCatalog(body)
        case "config/getAutoModelRoutingEvaluationStatus": return evaluationStatus(body)

        case "mcp/list": return .ok(.object(state.mcp))
        case "mcp/add": return addMCPServer(body)
        case "mcp/setEnabled":
            guard let enabled = body?["enabled"]?.bool else { return .badRequest }
            return editMCPServer(body) { $0.setting("disabled", .bool(!enabled)) }
        case "mcp/setToolAllowlist":
            guard let tools = body?["toolAllowlist"], tools.array != nil else { return .badRequest }
            return editMCPServer(body) { $0.setting("toolAllowlist", tools) }
        case "mcp/remove":
            guard let name = body?["name"]?.string else { return .badRequest }
            state.mcp[name] = nil
            return .success()
        // A test would connect to the server it names.
        case "mcp/test": return .failure(.string(Self.unavailableMessage))
        case "mcpOauth/getAuthStatus":
            guard let url = body?["serverUrl"] else { return .badRequest }
            return .ok(["serverUrl": url, "isLoggedIn": false, "hasRefreshToken": false])

        case "secrets/get":
            // The server never returns a stored value (withoutSecretValues in secrets.ts).
            return .ok(.array((state.secrets[body?["projectPath"]?.string ?? ""] ?? []).map { row in
                guard case var .object(secret) = row, let key = secret["key"]?.string, secret["value"]?.string != nil else { return row }
                secret["value"] = .string("xum-saved-secret:" + key)
                return .object(secret)
            }))
        case "secrets/update":
            guard let secrets = body?["secrets"]?.array else { return .badRequest }
            state.secrets[body?["projectPath"]?.string ?? ""] = secrets
            return .success()

        case "projects/setTrust":
            guard let trusted = body?["trusted"]?.bool else { return .badRequest }
            return editProject(body) { $0.setting("trusted", .bool(trusted)) }
        case "projects/setCustomInstructions": return editProject(body) { $0.setting("customInstructions", orRemoving: body?["customInstructions"]) }
        case "projects/setCodeWorkspaceSyncPath": return editProject(body) { $0.setting("codeWorkspaceSyncPath", orRemoving: body?["codeWorkspaceSyncPath"]) }
        case "projects/idleCompaction/get":
            guard let path = body?["projectPath"]?.string else { return .badRequest }
            return .ok(["hours": state.projects.first { $0.path == path }?.config["idleCompactionHours"] ?? .null])
        case "projects/idleCompaction/set":
            guard let path = body?["projectPath"]?.string, let hours = body?["hours"], hours.isNull || (hours.double ?? 0) >= 1 else { return .badRequest }
            guard let i = state.projects.firstIndex(where: { $0.path == path }) else { return .failure(.string("Project not found: \(path)")) }
            state.projects[i].config = state.projects[i].config.setting("idleCompactionHours", orRemoving: hours)
            return .success()
        case "projects/idleCleanup/get":
            guard let path = body?["projectPath"]?.string else { return .badRequest }
            guard let project = state.projects.first(where: { $0.path == path }) else { return .failure(.string("Project not found: \(path)")) }
            let mode = project.config["worktreeCleanupMode"]?.string.flatMap(WorktreeCleanupMode.init(rawValue:)) ?? .manual
            return .ok(["hours": project.config["idleCleanupHours"] ?? .null, "mode": .string(mode.rawValue)])
        case "projects/idleCleanup/set":
            guard let path = body?["projectPath"]?.string, let hours = body?["hours"],
                  hours.isNull || WorktreeCleanupMode.hours(hours) != nil,
                  let mode = body?["mode"]?.string, WorktreeCleanupMode(rawValue: mode) != nil else { return .badRequest }
            guard let i = state.projects.firstIndex(where: { $0.path == path }) else { return .failure(.string("Project not found: \(path)")) }
            state.projects[i].config = state.projects[i].config.setting("idleCleanupHours", orRemoving: hours)
                .setting("worktreeCleanupMode", .string(mode))
            return .success()
        case "projects/setDefaultProjectDir":
            guard let path = body?["path"] else { return .badRequest }
            state.reads["projects/getDefaultProjectDir"] = path
            return Self.void
        case "server/setSshHost":
            state.reads["server/getSshHost"] = body?["sshHost"] ?? .null
            return Self.void

        case "agentSandbox/get": return .ok(state.sandbox)
        case "agentSandbox/set":
            guard let body, body.object != nil else { return .badRequest }
            state.sandbox = state.sandbox.setting("global", (state.sandbox["global"] ?? [:]).mergePatched(with: body))
            return .ok(state.sandbox)
        case "agentSandbox/setProject":
            guard let path = body?["projectPath"]?.string, let patch = body?["sandbox"] else { return .badRequest }
            state.sandbox = state.sandbox.setting("projects", perProject(state.sandbox["projects"], path) { $0.mergePatched(with: patch) })
            return .ok(state.sandbox)
        case "agentResourceLimits/get": return .ok(state.limits)
        case "agentResourceLimits/setEnabled":
            guard let enabled = body?["enabled"]?.bool else { return .badRequest }
            state.limits = state.limits.setting("enabled", .bool(enabled))
            return .ok(state.limits)
        case "agentResourceLimits/set":
            guard let body, body.object != nil else { return .badRequest }
            state.limits = state.limits.setting("limits", body)
            return .ok(state.limits)
        case "agentResourceLimits/setProject":
            guard let path = body?["projectPath"]?.string, let limits = body?["limits"], limits.object != nil else { return .badRequest }
            state.limits = state.limits.setting("projects", perProject(state.limits["projects"], path) { _ in
                // AgentResourceLimitsStateSchema: each entry wraps its limits; empty limits remove it.
                limits.object?.isEmpty == false ? ["limits": limits] : [:]
            })
            return .ok(state.limits)

        default:
            if procedure.hasPrefix("artifacts/") { return artifacts(procedure, body) }
            if procedure.hasPrefix("memory/") { return memory(procedure, body) }
            if procedure.hasPrefix("config/") || procedure == "experiments/set" { return configWrite(procedure, body) }
            return nil
        }
    }

    // MARK: - Config

    private func configWrite(_ procedure: String, _ body: JSONValue?) -> Reply? {
        guard var config = state.config.object, let body else { return nil }
        /// Copies a field of the request; null removes it.
        func take(_ key: String, as stored: String? = nil) {
            if let value = body[key] { config[stored ?? key] = value.isNull ? nil : value }
        }
        switch procedure {
        case "config/updateUserPreferences":
            guard let patches = body["patches"]?.array else { return .badRequest }
            config["userPreferences"] = patches.reduce(config["userPreferences"] ?? [:]) { $0.mergePatched(with: $1) }
        case "config/saveConfig":
            take("taskSettings")
            take("agentAiDefaults")
        case "config/updateAgentAiDefaults": take("agentAiDefaults")
        case "config/updateRoutePreferences":
            take("routePriority")
            take("routeOverrides")
        case "config/updateMinThinkingLevels": take("minThinkingLevelByModel")
        case "config/updateModelPreferences":
            take("defaultModel")
            take("hiddenModels")
            if body["hiddenModels"] != nil { config["hiddenModelsInitialized"] = true }
        case "config/updateModelFallbacks": take("modelFallbacks")
        case "config/updateAutoModelRouting": take("autoModelRouting")
        case "config/updateGoalDefaults": take("goalDefaults")
        case "config/updateCoderPrefs":
            take("coderWorkspaceArchiveBehavior")
            take("worktreeArchiveBehavior")
        case "config/updateHeartbeatDefaultPrompt": take("defaultPrompt", as: "heartbeatDefaultPrompt")
        case "config/updateHeartbeatDefaultIntervalMs": take("intervalMs", as: "heartbeatDefaultIntervalMs")
        case "config/updateRuntimeEnablement":
            if let path = body["projectPath"]?.string {
                return editProject(body) { project in
                    ["runtimeEnablement", "defaultIsolation", "runtimeOverridesEnabled"].reduce(project) { project, key in
                        body[key].map { project.setting(key, orRemoving: $0) } ?? project
                    }
                } ?? .failure(.string("Project not found: \(path)"))
            }
            // Missing runtimes are on; `defaultIsolation` stays in the config as null.
            if let enablement = body["runtimeEnablement"] {
                let all = (config["runtimeEnablement"]?.object ?? [:]).mapValues { _ in JSONValue.bool(true) }
                config["runtimeEnablement"] = enablement.isNull ? .object(all) : (config["runtimeEnablement"] ?? [:]).mergePatched(with: enablement)
            }
            if let isolation = body["defaultIsolation"] { config["defaultIsolation"] = isolation }
        case "experiments/set":
            guard let id = body["experimentId"]?.string, let enabled = body["enabled"]?.bool else { return .badRequest }
            config["experiments"] = (config["experiments"] ?? [:]).setting(id, .bool(enabled))
        default:
            // The boolean switches: `config.update<Name>({enabled})` writes `<name>`.
            let name = procedure.dropFirst("config/update".count)
            let key = name.prefix(1).lowercased() + name.dropFirst()
            guard procedure.hasPrefix("config/update"), config[key]?.bool != nil, let enabled = body["enabled"]?.bool else { return nil }
            config[key] = .bool(enabled)
        }
        state.config = .object(config)
        publish(.config, nil)
        return Self.void
    }

    private func editProject(_ body: JSONValue?, _ change: (JSONValue) -> JSONValue) -> Reply? {
        guard let path = body?["projectPath"]?.string else { return .badRequest }
        guard let i = state.projects.firstIndex(where: { $0.path == path }) else { return .failure(.string("Project not found: \(path)")) }
        state.projects[i].config = change(state.projects[i].config)
        publish(.config, nil)
        return Self.void
    }

    /// A per-project record with `path`'s entry changed; an entry left empty is dropped.
    nonisolated private func perProject(_ projects: JSONValue?, _ path: String, _ change: (JSONValue) -> JSONValue) -> JSONValue {
        let entry = change(projects?[path] ?? [:])
        return (projects ?? [:]).setting(path, orRemoving: entry.object?.isEmpty == false ? entry : nil)
    }

    // MARK: - Providers and models

    private func editProvider(_ provider: String, _ change: (JSONValue) -> JSONValue) -> Reply {
        guard let info = state.providers[provider] else { return .failure(.string("Unknown provider: \(provider)")) }
        state.providers = state.providers.setting(provider, change(info))
        return .success()
    }

    private func setProviderConfig(_ body: JSONValue?) -> Reply {
        guard let provider = body?["provider"]?.string, let keyPath = body?["keyPath"]?.array?.compactMap(\.string), let key = keyPath.first,
              let value = body?["value"] else { return .badRequest }
        // The provider behind auto model routing has no entry until it gets a key.
        if state.providers[provider] == nil {
            state.providers = state.providers.setting(provider, ["apiKeySet": false, "isEnabled": true, "isConfigured": false])
        }
        let cleared = value.string?.isEmpty == true
        return editProvider(provider) { info in
            var info = info
            switch key {
            case "apiKey":
                info = info.setting("apiKeySet", .bool(!cleared)).setting("apiKeySource", orRemoving: cleared ? nil : "config")
            case "enabled":
                info = info.setting("isEnabled", .bool(value.string != "false"))
            case "baseUrl":
                for field in ["baseUrl", "baseUrlResolved"] { info = info.setting(field, orRemoving: cleared ? nil : value) }
                info = info.setting("baseUrlSource", orRemoving: cleared ? nil : "config")
            default:
                guard keyPath.count == 1, Self.providerFields.contains(key) else { return info }
                return info.setting(key, orRemoving: cleared ? nil : value)
            }
            return info.setting("isConfigured", .bool(info["apiKeySet"]?.bool == true && info["isEnabled"]?.bool == true))
        }
    }

    private func addCustomProvider(_ body: JSONValue?) -> Reply {
        guard let provider = body?["provider"]?.string, !provider.isEmpty, let type = body?["providerType"] else { return .badRequest }
        guard state.providers[provider] == nil else { return .failure(.string("Provider \(provider) already exists")) }
        let hasKey = body?["apiKey"]?.string?.isEmpty == false || body?["apiKeyFile"]?.string?.isEmpty == false
        var info: JSONValue = ["apiKeySet": .bool(hasKey), "isEnabled": true, "isConfigured": true, "providerType": type, "isCustom": true]
        info = info.setting("apiKeySource", orRemoving: hasKey ? "config" : nil)
        for field in ["baseUrl", "displayName", "apiKeyFile", "models"] { info = info.setting(field, orRemoving: body?[field]) }
        state.providers = state.providers.setting(provider, info)
        return .success(info)
    }

    private func searchModelCatalog(_ body: JSONValue?) -> Reply {
        let query = (body?["query"]?.string ?? "").lowercased()
        let offset = max(body?["offset"]?.int ?? 0, 0)
        let limit = max(body?["limit"]?.int ?? 50, 1)
        let found = state.fixtures.catalog.filter { query.isEmpty || $0["id"]?.string?.lowercased().contains(query) == true }
        let page = Array(found.dropFirst(offset).prefix(limit))
        let next = offset + page.count
        return .ok(["models": .array(page), "total": .number(Double(found.count)), "nextOffset": next < found.count ? .number(Double(next)) : .null])
    }

    private func evaluationStatus(_ body: JSONValue?) -> Reply {
        let model = body?["evaluationModel"]?.string ?? state.config["autoModelRouting"]?["evaluationModel"]?.string ?? ""
        let provider = model.split(separator: ":").first.map(String.init) ?? ""
        if state.providers[provider]?["isConfigured"]?.bool == true { return .ok(["evaluationModel": .string(model), "available": true]) }
        return .ok(["evaluationModel": .string(model), "available": false, "reason": .string("No API key configured for \(provider) in providers.jsonc")])
    }

    // MARK: - MCP

    /// `mcp.add` is add or replace; a replaced server keeps its switch and its tool list.
    private func addMCPServer(_ body: JSONValue?) -> Reply {
        guard let name = body?["name"]?.string, !name.isEmpty, let transport = body?["transport"] else { return .badRequest }
        var server: JSONValue = ["transport": transport, "disabled": state.mcp[name]?["disabled"] ?? false, "configLayer": "global"]
        for field in ["url", "command", "headers"] { server = server.setting(field, orRemoving: body?[field]) }
        server = server.setting("toolAllowlist", orRemoving: state.mcp[name]?["toolAllowlist"])
        state.mcp[name] = server
        return .success()
    }

    private func editMCPServer(_ body: JSONValue?, _ change: (JSONValue) -> JSONValue) -> Reply {
        guard let name = body?["name"]?.string else { return .badRequest }
        guard let server = state.mcp[name] else { return .failure(.string("Server \(name) not found")) }
        state.mcp[name] = change(server)
        return .success()
    }

    // MARK: - Memory

    /// Memory files, served once the Memory experiment is on (as on the server). A workspace id
    /// resolves the chat's global, project, workspace and session scopes; without one (the
    /// Settings surface) only global memory is reachable, and scoped paths are refused.
    private func memory(_ procedure: String, _ body: JSONValue?) -> Reply? {
        guard state.config["experiments"]?["memory"]?.bool == true else {
            return .error(status: 400, code: "BAD_REQUEST", message: "Agent memory is disabled")
        }
        let workspaceId = body?["workspaceId"]?.string
        let path = body?["path"]?.string
        let scope = path.map(Self.memoryScope) ?? "global"
        // The router's refusal for a scoped path with no workspace (memoryOperations.ts:214).
        func unavailable() -> Reply {
            .failure(.string((scope == "project" ? "Project" : "Workspace") + " memory is unavailable: no workspace is associated with this request"))
        }
        switch procedure {
        case "memory/list":
            let files = state.memory.sorted { $0.key < $1.key }.compactMap { path, file -> JSONValue? in
                guard workspaceId != nil || Self.memoryScope(path) == "global" else { return nil }
                return ["path": .string(path), "scope": .string(Self.memoryScope(path)), "description": "", "pinned": .bool(file.pinned),
                        "accessCount": 1, "lastAccessedAt": .number(file.lastAccessedAt)]
            }
            return .success(["files": .array(files)])
        case "memory/read":
            guard let path, let file = state.memory[path] else { return .failure("Memory file not found") }
            if workspaceId == nil && scope != "global" { return unavailable() }
            return .success(["content": .string(file.content), "sha256": .string(file.sha256)])
        case "memory/save":
            guard let path, let content = body?["content"]?.string else { return .badRequest }
            if workspaceId == nil && scope != "global" { return unavailable() }
            let expected = body?["expectedSha256"]?.string
            guard state.memory[path]?.sha256 == expected else { return .failure("The memory file changed since it was read") }
            let file = DemoMemoryFile(content: content, pinned: state.memory[path]?.pinned ?? false, lastAccessedAt: Self.now())
            state.memory[path] = file
            return .success(["sha256": .string(file.sha256)])
        case "memory/setPinned":
            guard let path, let pinned = body?["pinned"]?.bool, state.memory[path] != nil else { return .failure("Memory file not found") }
            if workspaceId == nil && scope != "global" { return unavailable() }
            state.memory[path]?.pinned = pinned
            return .success()
        case "memory/delete":
            guard let path else { return .badRequest }
            if workspaceId == nil && scope != "global" { return unavailable() }
            state.memory[path] = nil
            return .success()
        case "memory/consolidationStatus":
            guard workspaceId != nil else { return .badRequest }
            let record = state.consolidationRecord ?? .null
            return .success(["workspaceRecord": record, "projectRecord": .null, "globalRecord": record,
                             "latestHarvestRecord": .null, "projectAvailable": true])
        case "memory/consolidate":
            guard workspaceId != nil else { return .badRequest }
            let record: JSONValue = ["lastRunAt": .number(Self.now()), "trigger": "manual",
                                     "summary": "Consolidated this workspace's memory files.", "ops": [],
                                     "usage": ["inputTokens": 1180, "outputTokens": 320], "spentUsd": .number(0.02)]
            state.consolidationRecord = record
            return .success(record)
        default:
            return nil
        }
    }

    /// The scope a virtual memory path sits in (`/memories/<scope>/...`).
    nonisolated private static func memoryScope(_ path: String) -> String {
        guard path.hasPrefix("/memories/") else { return "global" }
        let rest = path.dropFirst("/memories/".count)
        guard let slash = rest.firstIndex(of: "/") else { return "global" }
        return String(rest[..<slash])
    }
}
