import Foundation

/// The Providers page's pure parts (ProvidersSection.tsx): which fields a provider card edits,
/// how their values and sources read from `providers.getConfig`, the client validators the web
/// runs before a write, and the request shapes.
enum ProviderSettings {
    struct Field: Equatable, Sendable {
        let key: String
        let label: String
        let placeholder: String
        let secret: Bool
        var optional = false
    }

    /// getProviderFields.
    static func fields(_ provider: String, _ info: JSONValue?) -> [Field] {
        if isCustom(info) {
            return [
                Field(key: "displayName", label: "Display name", placeholder: "My custom provider", secret: false),
                Field(key: "apiKey", label: "API key", placeholder: "Enter API key", secret: true, optional: true),
                Field(key: "apiKeyFile", label: "API key file", placeholder: "~/.config/coder/session_token", secret: false, optional: true),
                Field(key: "baseUrl", label: "Base URL", placeholder: "https://api.example.com/v1", secret: false),
                Field(key: "sessionHeader", label: "Session header", placeholder: "x-session-id", secret: false, optional: true),
            ]
        }
        guard ProviderDefinitions.all[provider] != nil else { return [] }
        switch provider {
        case "bedrock":
            return [
                Field(key: "region", label: "Region", placeholder: "us-east-1", secret: false),
                Field(key: "profile", label: "AWS Profile", placeholder: "my-sso-profile", secret: false, optional: true),
                Field(key: "bearerToken", label: "Bearer Token", placeholder: "AWS_BEARER_TOKEN_BEDROCK", secret: true, optional: true),
                Field(key: "accessKeyId", label: "Access Key ID", placeholder: "AWS Access Key ID", secret: true, optional: true),
                Field(key: "secretAccessKey", label: "Secret Access Key", placeholder: "AWS Secret Access Key", secret: true, optional: true),
            ]
        case "google-vertex":
            return [
                Field(key: "project", label: "Project", placeholder: "my-gcp-project", secret: false),
                Field(key: "location", label: "Location", placeholder: "global", secret: false, optional: true),
                Field(key: "keyFilename", label: "Service account key file", placeholder: "~/.config/gcloud/service-account.json", secret: true, optional: true),
                Field(key: "apiKey", label: "Express mode API key", placeholder: "GOOGLE_VERTEX_API_KEY", secret: true, optional: true),
                Field(key: "baseUrl", label: "Base URL", placeholder: "https://aiplatform.googleapis.com/v1/publishers/google", secret: false, optional: true),
            ]
        case "github-copilot":
            return []
        case "coder":
            return [Field(key: "deploymentUrl", label: "Deployment URL", placeholder: "https://coder.example.com", secret: false)]
        default:
            return [
                Field(key: "apiKey", label: "API Key", placeholder: "Enter API key", secret: true),
                Field(key: "apiKeyFile", label: "API Key File", placeholder: "~/.config/coder/session_token", secret: false, optional: true),
                Field(key: "baseUrl", label: "Base URL", placeholder: "https://api.example.com", secret: false, optional: true),
            ]
        }
    }

    /// ProvidersSection.tsx isCustomProviderInfo.
    static func isCustom(_ info: JSONValue?) -> Bool {
        info?["isCustom"]?.bool == true && ModelIdentity.isCustomProvider(info)
    }

    private static let nestedValues: [String: [String]] = [
        "bedrock.region": ["aws", "region"], "bedrock.profile": ["aws", "profile"],
        "google-vertex.project": ["googleVertex", "project"], "google-vertex.location": ["googleVertex", "location"],
    ]
    private static let nestedEnvValues: [String: [String]] = [
        "google-vertex.project": ["googleVertex", "envProject"], "google-vertex.location": ["googleVertex", "envLocation"],
    ]
    private static let nestedSecretFlags: [String: [String]] = [
        "bedrock.bearerToken": ["aws", "bearerTokenSet"], "bedrock.accessKeyId": ["aws", "accessKeyIdSet"],
        "bedrock.secretAccessKey": ["aws", "secretAccessKeySet"], "google-vertex.keyFilename": ["googleVertex", "keyFilenameSet"],
    ]

    /// getProviderFieldValue: the saved value (nested status objects for Bedrock and Vertex).
    static func value(_ provider: String, _ field: String, _ info: JSONValue?) -> String? {
        if let path = nestedValues["\(provider).\(field)"] { return info?.at(path)?.string }
        return info?[field]?.string
    }

    /// getFieldDisplayValue: env values show when nothing is saved; a base URL shows its resolved value.
    static func displayValue(_ provider: String, _ field: String, _ info: JSONValue?) -> String? {
        let saved = value(provider, field, info)
        if field != "baseUrl" { return saved ?? nestedEnvValues["\(provider).\(field)"].flatMap { info?.at($0)?.string } }
        if info?["baseUrlSource"]?.string != nil, let resolved = info?["baseUrlResolved"]?.string { return resolved }
        return saved
    }

    /// isFieldSet: secrets report only whether they are set.
    static func isSet(_ provider: String, _ field: Field, _ info: JSONValue?) -> Bool {
        guard let info else { return false }
        guard field.secret else { return !(value(provider, field.key, info) ?? "").isEmpty }
        if field.key == "apiKey" { return info["apiKeySet"]?.bool == true }
        return nestedSecretFlags["\(provider).\(field.key)"].flatMap { info.at($0)?.bool } ?? false
    }

    /// getFieldSourceNote.
    static func sourceNote(_ provider: String, _ field: Field, _ info: JSONValue?) -> String? {
        switch field.key {
        case "apiKey":
            if keyURLs[provider] != nil || isSet(provider, field, info) { return nil }
            if info?["apiKeySource"]?.string == "file" { return "Set by API key file." }
            return info?["apiKeySource"]?.string == "env" ? "Set by env vars." : nil
        case "baseUrl":
            return info?["baseUrlSource"]?.string == "env" && !(info?["baseUrlResolved"]?.string ?? "").isEmpty ? "Set by env vars." : nil
        case "keyFilename":
            return info?["googleVertex"]?["envKeyFilenameSet"]?.bool == true ? "Set by env vars." : nil
        default:
            return (value(provider, field.key, info) ?? "").isEmpty && !(displayValue(provider, field.key, info) ?? "").isEmpty
                ? "Set by env vars." : nil
        }
    }

    /// The note under "Get API Key" for a key that only the server environment sets.
    static func keyLinkNote(_ provider: String, _ info: JSONValue?) -> String? {
        guard info?["isConfigured"]?.bool == true, info?["apiKeySet"]?.bool == false,
              !(provider == "openai" && info?["codexOauthSet"]?.bool == true) else { return nil }
        switch info?["apiKeySource"]?.string {
        case "file": return "Set by API key file."
        case "env": return "Set by env vars."
        default: return nil
        }
    }

    /// The value line of a field row.
    static func displayLine(_ provider: String, _ field: Field, _ info: JSONValue?) -> String {
        if field.secret {
            if isSet(provider, field, info) { return "••••••••" }
            return info?["apiKeySource"]?.string == "keyless" ? "No API key required" : "Not set"
        }
        return displayValue(provider, field.key, info) ?? "Default"
    }

    /// Clear shows for a saved text value or a set secret.
    static func canClear(_ provider: String, _ field: Field, _ info: JSONValue?) -> Bool {
        field.secret ? isSet(provider, field, info) : !(value(provider, field.key, info) ?? "").isEmpty
    }

    /// PROVIDER_KEY_URLS.
    static let keyURLs: [String: String] = [
        "anthropic": "https://console.anthropic.com/settings/keys",
        "openai": "https://platform.openai.com/api-keys",
        "google": "https://aistudio.google.com/app/apikey",
        "xai": "https://console.x.ai/team/default/api-keys",
        "meta": "https://dev.meta.ai/docs",
        "deepseek": "https://platform.deepseek.com/api_keys",
        "moonshotai": "https://platform.moonshot.ai/console/api-keys",
        "zai": "https://z.ai/manage-apikey/apikey-list",
        "openrouter": "https://openrouter.ai/settings/keys",
        "trustedrouter": "https://trustedrouter.com/console/api-keys?utm_source=xum",
    ]

    /// The optimistic patch a field write makes (handleSaveEdit / handleClearField).
    static func patch(field: String, value: String) -> JSONValue? {
        let next: JSONValue = value.isEmpty ? .null : .string(value)
        switch field {
        case "apiKey": return ["apiKeySet": .bool(!value.isEmpty), "apiKeySource": value.isEmpty ? .null : "config"]
        case "displayName", "apiKeyFile", "sessionHeader", "deploymentUrl": return .object([field: next])
        case "baseUrl": return ["baseUrl": next, "baseUrlSource": value.isEmpty ? .null : "config", "baseUrlResolved": next]
        default: return nil
        }
    }

    // MARK: Validators

    private static let httpToken = /[!#$%&'*+\-.^_`|~0-9A-Za-z]+/
    /// sessionHeader.ts RESERVED_SESSION_HEADER_NAMES.
    private static let reservedSessionHeaders: Set<String> = [
        "authorization", "proxy-authorization", "x-api-key", "api-key", "x-goog-api-key", "content-type", "user-agent",
        "anthropic-beta", "anthropic-version", "x-mux-workspace-id", "accept-charset", "accept-encoding",
        "access-control-request-headers", "access-control-request-method", "connection", "content-length", "cookie",
        "cookie2", "date", "dnt", "expect", "host", "keep-alive", "origin", "referer", "set-cookie", "te", "trailer",
        "transfer-encoding", "upgrade", "via", "content-encoding", "__proto__",
    ]

    /// sessionHeaderNameError; empty clears and passes.
    static func fieldError(_ field: String, _ value: String) -> String? {
        guard field == "sessionHeader", !value.isEmpty else { return nil }
        if value.wholeMatch(of: httpToken) == nil {
            return "Session header must be a valid HTTP header name (letters, digits and !#$%&'*+-.^_`|~, no spaces)."
        }
        let lower = value.lowercased()
        if reservedSessionHeaders.contains(lower) || lower.hasPrefix("proxy-") || lower.hasPrefix("sec-") {
            return "Session header cannot be \"\(value)\": it is reserved for credentials or HTTP transport."
        }
        return nil
    }

    /// customProviders.ts validateCustomProviderId.
    static func customProviderIdError(_ id: String) -> String? {
        if id.isEmpty { return "Custom provider id is required." }
        if ["__proto__", "prototype", "constructor", "hasOwnProperty", "typesafe"].contains(id) { return "Custom provider id \"\(id)\" is reserved." }
        if ProviderDefinitions.all[id] != nil { return "Custom provider id \"\(id)\" conflicts with a built-in provider." }
        if id.contains(where: { $0 == "." || $0 == ":" || $0 == "/" || $0.isWhitespace }) {
            return "Custom provider id must not contain \".\", \":\", \"/\", or whitespace."
        }
        if id.wholeMatch(of: /[a-z0-9][a-z0-9_-]*/) == nil {
            return "Custom provider id must start with a lowercase letter or digit and contain only lowercase letters, digits, underscores, and hyphens."
        }
        return nil
    }

    /// customProviders.ts validateCustomProviderBaseUrl (with baseUrlQueryFragmentError).
    static func customProviderBaseURLError(_ raw: String) -> String? {
        let t = raw.trimmed
        if t.isEmpty { return "Base URL is required." }
        guard let c = URLComponents(string: t), let scheme = c.scheme?.lowercased(), ["http", "https"].contains(scheme), c.host?.isEmpty == false else {
            return "Custom providers require an HTTP or HTTPS base URL."
        }
        return baseURLQueryFragmentError(t)
    }

    static func customProviderTypes() -> [SettingOption] {
        [SettingOption(value: "openai-compatible", label: "OpenAI Chat Completions"),
         SettingOption(value: "openai-responses", label: "OpenAI Responses"),
         SettingOption(value: "anthropic-messages", label: "Anthropic Messages")]
    }

    // MARK: Route priority (ProvidersSection.tsx:674)

    /// The list the page reorders: `direct` plus configured-group gateways, `direct` re-added.
    static func displayedRoutePriority(_ priority: [String]) -> [String] {
        var shown = priority.filter { $0 == "direct" || ProviderDefinitions.all[$0]?.kind == .gateway }
        if !shown.contains("direct") { shown.append("direct") }
        return shown
    }

    /// A reorder keeps the routes the page does not show after the shown ones.
    static func reorderedRoutePriority(_ shown: [String], all: [String]) -> [String] {
        shown + all.filter { !displayedRoutePriority(all).contains($0) }
    }

    static func routeDisplayName(_ route: String) -> String {
        route == "direct" ? "Direct" : ProviderDefinitions.all[route]?.displayName ?? route
    }

    /// The gateways' "Routes to" line; Coder lists the origins it can route.
    static func routesTo(_ provider: String, _ providers: JSONValue?) -> [String] {
        guard let def = ProviderDefinitions.all[provider], def.kind == .gateway else { return [] }
        let origins = provider == "coder"
            ? ["anthropic", "openai", "google"].filter { ModelIdentity.coderCanonicalRouteInstance($0, coder: providers?["coder"]) != nil }
            : def.routes
        return origins.map { ProviderDefinitions.all[$0]?.displayName ?? $0 }
    }

    /// CoderCanonicalRoutes: instances by name, user-declared winning, then the per-origin options.
    static func coderInstances(_ coder: JSONValue?) -> [ModelIdentity.CoderProvider] {
        var byName: [String: ModelIdentity.CoderProvider] = [:]
        var order: [String] = []
        for p in ModelIdentity.coderProviders(coder?["discoveredProviders"]) + ModelIdentity.coderProviders(coder?["additionalProviders"]) {
            if byName[p.name] == nil { order.append(p.name) }
            byName[p.name] = p
        }
        return order.compactMap { byName[$0] }
    }

    static let coderDefaultLabels = [
        "anthropic": "Default (anthropic instance)", "openai": "Default (openai instance)", "google": "Default (not routed through Coder)",
    ]
}

/// baseUrl.ts baseUrlQueryFragmentError.
nonisolated func baseURLQueryFragmentError(_ url: String) -> String? {
    url.contains("?") || url.contains("#")
        ? "Base URL must not contain a query string (\"?\") or fragment (\"#\"); endpoint paths are appended to it directly. Pass authentication via the API key field instead."
        : nil
}

enum ProviderCalls {
    static let getConfig = SettingsCall("providers/getConfig")

    /// `""` clears a key; booleans persist as booleans.
    static func set(_ provider: String, _ keyPath: [String], _ value: JSONValue) -> SettingsCall {
        SettingsCall("providers/setProviderConfig", ["provider": .string(provider), "keyPath": .array(keyPath.map { .string($0) }), "value": value])
    }

    /// Only `enabled: false` persists; re-enabling deletes the key.
    static func setEnabled(_ provider: String, _ enabled: Bool) -> SettingsCall {
        set(provider, ["enabled"], enabled ? "" : "false")
    }

    static func addCustom(provider: String, type: String, displayName: String, baseUrl: String,
                          apiKey: String, apiKeyFile: String, initialModel: String) -> SettingsCall {
        var o: [String: JSONValue] = ["provider": .string(provider), "providerType": .string(type),
                                      "displayName": .string(displayName), "baseUrl": .string(baseUrl)]
        if !apiKey.isEmpty { o["apiKey"] = .string(apiKey) }
        if !apiKeyFile.isEmpty { o["apiKeyFile"] = .string(apiKeyFile) }
        if !initialModel.isEmpty { o["models"] = [.string(initialModel)] }
        return SettingsCall("providers/addCustomProvider", .object(o))
    }

    static func removeCustom(_ provider: String) -> SettingsCall {
        SettingsCall("providers/removeCustomProvider", ["provider": .string(provider)])
    }

    static func routePreferences(priority: [String], overrides: [String: String]) -> SettingsCall {
        SettingsCall("config/updateRoutePreferences", ["routePriority": .array(priority.map { .string($0) }),
                                                        "routeOverrides": .object(overrides.mapValues { .string($0) })])
    }

    static func bashAiProxy(_ enabled: Bool) -> SettingsCall {
        SettingsCall("config/updateBashAiProxyEnabled", ["enabled": .bool(enabled)])
    }

    static func evaluationStatus(_ model: String) -> SettingsCall {
        SettingsCall("config/getAutoModelRoutingEvaluationStatus", ["evaluationModel": .string(model)])
    }

    /// Device and OAuth flows: `<ns>/startDeviceFlow` (void), `waitFor…`/`cancel…` by flow id.
    static func flow(_ ns: String, _ proc: String, flowId: String? = nil) -> SettingsCall {
        SettingsCall("\(ns)/\(proc)", flowId.map { ["flowId": .string($0)] })
    }
}
