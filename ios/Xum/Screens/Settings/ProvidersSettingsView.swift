import SwiftUI

/// `providers.getConfig` for the Providers page and its writes. Each write patches the snapshot
/// first, then re-reads it, as the web's store does through `onConfigChanged`.
@MainActor
@Observable
final class ProvidersModel {
    private(set) var providers: JSONValue?
    var actionError: String?

    func load(_ s: ServerSettingsStore) async {
        do {
            let p = try await s.perform(ProviderCalls.getConfig)
            providers = p
            s.onProvidersLoaded(p)
        } catch {
            if !APIClient.isCancellation(error) { actionError = error.localizedDescription }
        }
    }

    /// Runs `call` after merging `patch` into `provider`'s entry; true when it succeeded.
    @discardableResult
    func write(_ call: SettingsCall, provider: String? = nil, patch: JSONValue? = nil, _ s: ServerSettingsStore) async -> Bool {
        if let provider, let patch, let p = providers { providers = p.mergePatched(with: [provider: patch]) }
        defer { Task { await load(s) } }
        do {
            _ = try await s.perform(call)
            actionError = nil
            return true
        } catch {
            if !APIClient.isCancellation(error) { actionError = error.localizedDescription }
            return false
        }
    }

    func set(_ provider: String, _ keyPath: [String], _ value: JSONValue, patch: JSONValue? = nil, _ s: ServerSettingsStore) async {
        await write(ProviderCalls.set(provider, keyPath, value), provider: provider, patch: patch, s)
    }

    /// Built-ins by kind, then the custom providers (ProvidersSection.tsx providerGroups).
    func groups() -> [(title: String, kind: String, ids: [String])] {
        let all = providers?.object ?? [:]
        func builtIn(_ kind: ProviderKind) -> [String] {
            ProviderDefinitions.order.filter { ProviderDefinitions.all[$0]?.kind == kind && !ProviderSettings.isCustom(all[$0]) }
        }
        let custom = all.keys.filter { ProviderSettings.isCustom(all[$0]) }.sorted()
        return [("Direct Providers", "direct", builtIn(.direct)), ("Gateways", "gateway", builtIn(.gateway)),
                ("Local", "local", builtIn(.local)), ("Custom providers", "custom", custom)]
    }

    func displayName(_ provider: String) -> String {
        if ProviderSettings.isCustom(providers?[provider]) { return providers?[provider]?["displayName"]?.string ?? provider }
        return ProviderDefinitions.all[provider]?.displayName ?? provider
    }

    func status(_ provider: String) -> String {
        let info = providers?[provider]
        if info?["isEnabled"]?.bool == false { return "Disabled" }
        return info?["isConfigured"]?.bool == true ? "Configured" : "Not configured"
    }
}

/// Server > Providers (ProvidersSection.tsx).
struct ProvidersSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var providers = ProvidersModel()

    var body: some View {
        ServerSettingsPage(title: "Providers", load: { await providers.load(model.serverSettings) }) { s in
            Section {
                SettingsFooter("Configure API keys and endpoints for AI providers. Keys are stored in ~/.xum/providers.jsonc on the server.")
            }
            if let error = providers.actionError {
                Section { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
            }
            ForEach(providers.groups(), id: \.kind) { group in
                if !group.ids.isEmpty || group.kind == "custom" {
                    Section {
                        if group.kind == "gateway" {
                            NavigationLink {
                                RoutePriorityView(providers: providers)
                            } label: {
                                SettingTitle(title: "Route priority", detail: ProviderSettings.displayedRoutePriority(routePriority(s))
                                    .map(ProviderSettings.routeDisplayName).joined(separator: ", "))
                            }
                            .surfaceListRow(minHeight: 60)
                            .settingsAnchor(.routePriority)
                        }
                        ForEach(group.ids, id: \.self) { id in
                            NavigationLink {
                                ProviderDetailView(provider: id, providers: providers)
                            } label: {
                                SettingTitle(title: providers.displayName(id), detail: providers.status(id))
                            }
                            .surfaceListRow(minHeight: 60)
                            .settingsAnchor(.providerCard(id))
                        }
                        if group.kind == "custom" {
                            NavigationLink {
                                CustomProviderForm(providers: providers)
                            } label: { Label("Add a custom provider", systemImage: "plus") }
                                .surfaceListRow()
                                .settingsAnchor(.addCustomProvider)
                        }
                    } header: { SettingsHeader(group.title) }
                }
            }
            // ProvidersSection.tsx:644: the evaluation key only matters to Auto routing.
            if s.experiment(Experiment.autoModelRouting), !ProviderSettings.isCustom(providers.providers?["typesafe"]) {
                Section {
                    NavigationLink { TypeSafeKeyView(providers: providers) } label: { SettingTitle(title: "TypeSafe") }
                        .surfaceListRow()
                        .settingsAnchor(.evaluationCredential)
                } header: { SettingsHeader("Evaluation") }
            }
            Section {
                SettingSwitch(title: "Count AI calls from bash commands", isOn: s.config?["bashAiProxyEnabled"]?.bool == true) { on in
                    await s.send(ProviderCalls.bashAiProxy(on)) { c in c = c.mergePatched(with: ["bashAiProxyEnabled": .bool(on)]) }
                }
                .settingsAnchor(.bashAiCalls)
            } header: { SettingsHeader("Bash commands") } footer: {
                SettingsFooter("Bash commands get ANTHROPIC_BASE_URL, OPENAI_BASE_URL and a workspace key that point at Xum (on SSH and Coder hosts through a reverse SSH forward). Xum forwards their calls with the API keys above and adds the tokens and cost to the workspace's Cost tab and to Analytics. Agent CLIs that you start in bash, such as Claude Code, then bill these API keys instead of your subscription. When off, new commands get no proxy variables, and Xum refuses calls from commands that still hold a workspace key. Xum skips a provider when secrets set its variables or Xum has no key for it, and skips all providers in untrusted projects, with XUM_DISABLE_PROJECT_AUTOMATION=1, and in Docker and devcontainer workspaces. Xum logs each skip.")
            }
            if let all = providers.providers?.object, !all.values.contains(where: { $0["isConfigured"]?.bool == true }) {
                Section {
                    SettingsFooter("No providers are currently enabled. You won't be able to send messages until you enable a provider.")
                        .foregroundStyle(XumColor.warning)
                }
            }
        }
    }

    private func routePriority(_ s: ServerSettingsStore) -> [String] {
        s.config?["routePriority"]?.array?.compactMap(\.string) ?? ["direct"]
    }
}

/// The gateway order Auto routing walks (ProvidersSection.tsx GatewayRoutePriorityList).
struct RoutePriorityView: View {
    @Environment(AppModel.self) private var model
    let providers: ProvidersModel

    var body: some View {
        let s = model.serverSettings
        let all = s.config?["routePriority"]?.array?.compactMap(\.string) ?? ["direct"]
        let shown = ProviderSettings.displayedRoutePriority(all)
        List {
            Section {
                ForEach(shown, id: \.self) { route in
                    Text(ProviderSettings.routeDisplayName(route)).textStyle(.rowTitle).surfaceListRow()
                }
                .onMove { from, to in
                    var next = shown
                    next.move(fromOffsets: from, toOffset: to)
                    let priority = ProviderSettings.reorderedRoutePriority(next, all: all)
                    let overrides = s.config?["routeOverrides"]?.object?.compactMapValues(\.string) ?? [:]
                    Task {
                        await s.send(ProviderCalls.routePreferences(priority: priority, overrides: overrides)) { c in
                            c = c.mergePatched(with: ["routePriority": .array(priority.map { .string($0) })])
                        }
                    }
                }
            } footer: { SettingsFooter("Drag to choose gateway order for auto routing.") }
        }
        .environment(\.editMode, .constant(.active))
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Route priority")
        .navigationBarTitleDisplayMode(.inline)
        .saveErrorAlert(s)
    }
}

/// A device-code or browser OAuth attempt as the web shows it.
enum OAuthAttempt: Equatable {
    case idle, starting
    case waiting(code: String?, url: String?)
    case failed(String)
    case success

    var inProgress: Bool {
        switch self { case .starting, .waiting: true; default: false }
    }
}

/// One provider's card (ProvidersSection.tsx:1866-3050).
struct ProviderDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss
    let provider: String
    let providers: ProvidersModel
    @State private var codex = OAuthAttempt.idle
    @State private var copilot = OAuthAttempt.idle
    @State private var coder = OAuthAttempt.idle
    @State private var flowIds: [String: String] = [:]
    @State private var coderCatalog: String?
    @State private var coderCatalogBusy = false
    @State private var coderProvidersBusy = false
    @State private var coderRoutesError: String?
    @State private var confirmRemove = false
    @State private var removeError: String?

    private var s: ServerSettingsStore { model.serverSettings }
    private var info: JSONValue? { providers.providers?[provider] }

    var body: some View {
        let isCustom = ProviderSettings.isCustom(info)
        List {
            if let error = providers.actionError {
                Section { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
            }
            if ProviderDefinitions.all[provider] != nil, isCustom {
                Section { SettingsFooter("This custom provider id now matches a built-in provider. Xum will keep using your custom configuration.") }
            }
            Section {
                SettingSwitch(title: "Enabled", detail: "Disable this provider without deleting saved credentials.",
                              isOn: info?["isEnabled"]?.bool != false) { on in
                    await providers.write(ProviderCalls.setEnabled(provider, on), provider: provider,
                                          patch: on ? ["isEnabled": true] : ["isEnabled": false, "isConfigured": false], s)
                }
                if let url = ProviderSettings.keyURLs[provider].flatMap(URL.init(string:)) {
                    Link(destination: url) { Label("Get API Key", systemImage: "arrow.up.right.square") }.surfaceListRow()
                    if let note = ProviderSettings.keyLinkNote(provider, info) { SettingsFooter(note) }
                }
                let targets = ProviderSettings.routesTo(provider, providers.providers)
                if !targets.isEmpty { LabeledContent("Routes to", value: targets.joined(separator: ", ")).surfaceListRow() }
            }
            let fields = ProviderSettings.fields(provider, info)
            if !fields.isEmpty {
                Section {
                    ForEach(fields, id: \.key) { field in
                        ProviderFieldRow(provider: provider, field: field, info: info) { value in
                            await providers.set(provider, [field.key], .string(value),
                                                patch: ProviderSettings.patch(field: field.key, value: value), s)
                        }
                    }
                } header: { SettingsHeader("Credentials") }
            }
            if isCustom { customSection }
            if provider == "github-copilot" { copilotSection }
            if provider == "coder", !isCustom { coderSection }
            if provider == "anthropic" { anthropicSection }
            if provider == "openai" { openAISections }
            if provider == "xai" { xaiSection }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle(providers.displayName(provider))
        .navigationBarTitleDisplayMode(.inline)
        .onDisappear {
            // Like the web's unmount cleanup, a pending device login stops with the page.
            if let id = flowIds["copilotOauth"], copilot.inProgress { Task { _ = try? await s.perform(ProviderCalls.flow("copilotOauth", "cancelDeviceFlow", flowId: id)) } }
        }
    }

    // MARK: Custom providers

    @ViewBuilder private var customSection: some View {
        Section {
            SettingPicker(title: "API format", options: ProviderSettings.customProviderTypes(),
                          selection: info?["providerType"]?.string ?? "openai-compatible") { v in
                let previous = info?["providerType"]?.string
                let ok = await providers.write(ProviderCalls.set(provider, ["providerType"], .string(v)), provider: provider,
                                               patch: ["providerType": .string(v)], s)
                if !ok, let previous { await providers.load(s); _ = previous }
            }
            Button(role: .destructive) { confirmRemove = true } label: { Label("Remove provider", systemImage: "trash") }
                .surfaceListRow()
                .confirmationDialog("Remove custom provider \"\(provider)\"? This deletes its saved settings.", isPresented: $confirmRemove,
                                    titleVisibility: .visible) {
                    Button("Remove", role: .destructive) { Task { await remove() } }
                }
            if let removeError { SettingsFooter(removeError).foregroundStyle(XumColor.destructive) }
        }
    }

    private func remove() async {
        do {
            let r = try await s.performResult(ProviderCalls.removeCustom(provider))
            // config_repair_failed: removed anyway (ProvidersSection.tsx:1732).
            if r["success"]?.bool == false, r["error"]?["code"]?.string != "config_repair_failed" {
                removeError = r["error"]?["message"]?.string ?? "Failed to remove the provider."
                await providers.load(s)
                return
            }
            await providers.load(s)
            dismiss()
        } catch {
            removeError = error.localizedDescription
        }
    }

    // MARK: GitHub Copilot

    @ViewBuilder private var copilotSection: some View {
        let loggedIn = info?["apiKeySet"]?.bool == true || copilot == .success
        Section {
            LabeledContent("Authentication", value: loggedIn ? "Logged in" : "Not logged in").surfaceListRow()
            Button(copilotLabel(loggedIn)) { Task { await startDeviceFlow("copilotOauth", \.copilot, codeKey: "userCode", urlKey: "verificationUri") } }
                .disabled(copilot.inProgress)
                .surfaceListRow()
            flowRows(copilot, opener: "Copy & Open GitHub", ns: "copilotOauth", state: \.copilot)
            if loggedIn {
                Button("Log out", role: .destructive) {
                    Task {
                        await cancelDeviceFlow("copilotOauth", \.copilot)
                        await providers.set("github-copilot", ["apiKey"], "", patch: ["apiKeySet": false], s)
                    }
                }
                .surfaceListRow()
            }
            if case .failed(let e) = copilot { SettingsFooter("Login failed: \(e)").foregroundStyle(XumColor.destructive) }
        } header: { SettingsHeader("GitHub") }
    }

    private func copilotLabel(_ loggedIn: Bool) -> String {
        if case .failed = copilot { return "Try again" }
        if copilot.inProgress { return "Waiting for authorization..." }
        return loggedIn ? "Re-login with GitHub" : "Login with GitHub"
    }

    // MARK: Device flows (Copilot and Codex)

    private func startDeviceFlow(_ ns: String, _ state: ReferenceWritableKeyPath<Self, OAuthAttempt>, codeKey: String, urlKey: String) async {
        if let old = flowIds[ns] { _ = try? await s.perform(ProviderCalls.flow(ns, "cancelDeviceFlow", flowId: old)) }
        self[keyPath: state] = .starting
        do {
            let start = try await s.perform(ProviderCalls.flow(ns, "startDeviceFlow"))["data"]
            guard let id = start?["flowId"]?.string else { throw APIError.decoding }
            flowIds[ns] = id
            self[keyPath: state] = .waiting(code: start?[codeKey]?.string, url: start?[urlKey]?.string)
            _ = try await s.perform(ProviderCalls.flow(ns, "waitForDeviceFlow", flowId: id))
            guard flowIds[ns] == id else { return }
            flowIds[ns] = nil
            self[keyPath: state] = ns == "copilotOauth" ? .success : .idle
            await providers.load(s)
        } catch {
            guard self[keyPath: state].inProgress else { return }
            self[keyPath: state] = APIClient.isCancellation(error) ? .idle : .failed(error.localizedDescription)
        }
    }

    private func cancelDeviceFlow(_ ns: String, _ state: ReferenceWritableKeyPath<Self, OAuthAttempt>) async {
        if let id = flowIds.removeValue(forKey: ns) { _ = try? await s.perform(ProviderCalls.flow(ns, "cancelDeviceFlow", flowId: id)) }
        self[keyPath: state] = .idle
    }

    @ViewBuilder
    private func flowRows(_ attempt: OAuthAttempt, opener: String, ns: String, state: ReferenceWritableKeyPath<Self, OAuthAttempt>) -> some View {
        if case .waiting(let code, let url) = attempt {
            if let code {
                VStack(alignment: .leading, spacing: 6) {
                    if ns == "codexOauth" { SettingsFooter("Enter this code on the OpenAI verification page:") }
                    Text(code).textStyle(.code, size: 20).textSelection(.enabled)
                }
                .surfaceListRow(minHeight: 64)
            }
            Button(opener) {
                if let code { UIPasteboard.general.string = code } else if let url { UIPasteboard.general.string = url }
                if let u = url.flatMap(URL.init(string:)) { openURL(u) }
            }
            .disabled(url == nil)
            .surfaceListRow()
            SettingsFooter("Waiting for authorization...")
        }
        if attempt.inProgress {
            Button("Cancel") { Task { await cancelDeviceFlow(ns, state) } }.surfaceListRow()
        }
    }

    // MARK: OpenAI

    @ViewBuilder private var openAISections: some View {
        let connected = info?["codexOauthSet"]?.bool == true
        let keySet = info?["apiKeySet"]?.bool == true || info?["apiKeySource"]?.string != nil
        Section {
            LabeledContent("Status", value: {
                switch codex {
                case .starting: "Starting..."
                case .waiting: "Waiting for login..."
                default: connected ? "Connected" : "Not connected"
                }
            }()).surfaceListRow()
            // Connect (Browser) needs a loopback redirect on the server machine; the web hides it
            // on remote servers, and a phone is always remote.
            Button("Connect (Device)") { Task { await startDeviceFlow("codexOauth", \.codex, codeKey: "userCode", urlKey: "verifyUrl") } }
                .disabled(codex.inProgress)
                .surfaceListRow()
            flowRows(codex, opener: "Copy & Open OpenAI", ns: "codexOauth", state: \.codex)
            if connected {
                Button("Disconnect", role: .destructive) { Task { await disconnectCodex() } }.surfaceListRow()
            }
            if case .failed(let e) = codex { SettingsFooter(e).foregroundStyle(XumColor.destructive) }
        } header: { SettingsHeader("ChatGPT (Codex) OAuth") }
        Section {
            SettingPicker(title: "Default auth (when both are set)",
                          detail: "Applies to models that support both ChatGPT OAuth and API keys (e.g. gpt-6.2-sol).",
                          options: [SettingOption(value: "oauth", label: "Use ChatGPT OAuth by default"),
                                    SettingOption(value: "apiKey", label: "Use OpenAI API key by default")],
                          selection: info?["codexOauthDefaultAuth"]?.string == "apiKey" ? "apiKey" : "oauth") { v in
                await providers.set("openai", ["codexOauthDefaultAuth"], .string(v), patch: ["codexOauthDefaultAuth": .string(v)], s)
            }
            .disabled(!(connected && keySet))
        } footer: {
            SettingsFooter("ChatGPT OAuth costs use API-equivalent estimates. Your plan may include usage or charge credits. API keys use OpenAI platform billing."
                + (connected && keySet ? "" : " Connect ChatGPT OAuth and set an OpenAI API key to change this setting."))
        }
        Section {
            SettingPicker(title: "Service tier", options: [
                SettingOption(value: "__unset__", label: "Not configured (omit service_tier)"),
            ] + ["auto", "default", "flex", "priority", "ultrafast"].map { SettingOption(value: $0, label: $0) },
                          selection: info?["serviceTier"]?.string ?? "__unset__") { v in
                if v == "__unset__" {
                    await providers.set("openai", ["serviceTier"], "", s)
                } else {
                    await providers.set("openai", ["serviceTier"], .string(v), patch: ["serviceTier": .string(v)], s)
                }
            }
            SettingPicker(title: "Wire format", options: [SettingOption(value: "responses", label: "responses"),
                                                          SettingOption(value: "chatCompletions", label: "chat completions")],
                          selection: info?["wireFormat"]?.string ?? "responses") { v in
                await providers.set("openai", ["wireFormat"], .string(v), patch: ["wireFormat": .string(v)], s)
            }
            if (info?["wireFormat"]?.string ?? "responses") == "responses" {
                SettingSwitch(title: "WebSocket transport",
                              detail: "Experimental: uses OpenAI's Responses WebSocket transport for streaming Responses API requests. Unsupported endpoints may fail.",
                              isOn: info?["webSocketTransportEnabled"]?.bool == true) { on in
                    await providers.set("openai", ["webSocketTransportEnabled"], on ? true : "",
                                        patch: ["webSocketTransportEnabled": on ? true : .null], s)
                }
            }
            // Persist before publish (ProvidersSection.tsx:2803): no optimistic patch.
            SettingSwitch(title: "Enable cyber model",
                          detail: "Shows a Cyber option in the thinking menu for supported models. Requires OpenAI Daybreak approval for this API key's project.",
                          isOn: info?["cyberModelEnabled"]?.bool == true) { on in
                await providers.set("openai", ["cyberModelEnabled"], on ? true : "", s)
            }
            SettingPicker(title: "Response storage", options: [SettingOption(value: "enabled", label: "enabled"),
                                                               SettingOption(value: "disabled", label: "disabled")],
                          selection: info?["store"]?.bool == false ? "disabled" : "enabled") { v in
                await providers.set("openai", ["store"], v == "disabled" ? false : "", s)
            }
        } header: { SettingsHeader("Requests") }
    }

    private func disconnectCodex() async {
        await cancelDeviceFlow("codexOauth", \.codex)
        codex = .starting
        if await providers.write(ProviderCalls.flow("codexOauth", "disconnect"), provider: "openai", patch: nil, s) {
            providers.actionError = nil
            codex = .idle
        } else {
            codex = .failed(providers.actionError ?? "Disconnect failed")
        }
    }

    // MARK: Anthropic and xAI

    @ViewBuilder private var anthropicSection: some View {
        Section {
            SettingPicker(title: "Prompt cache TTL", detail: "Default is 5m. Use 1h for longer workflows at a higher cache-write cost.",
                          options: [SettingOption(value: "default", label: "Default (5m)"), SettingOption(value: "1h", label: "1 hour")],
                          selection: info?["cacheTtl"]?.string == "1h" ? "1h" : "default") { v in
                await providers.set("anthropic", ["cacheTtl"], v == "1h" ? "1h" : "", patch: ["cacheTtl": v == "1h" ? "1h" : .null], s)
            }
            // On unless cacheKeepWarm is false; persist before publish (ProvidersSection.tsx
            // persistPromptCacheKeepWarm): no optimistic patch.
            SettingSwitch(title: "Keep prompt cache warm",
                          detail: "While a chat waits for a running tool, a sub-agent, a monitor or a heartbeat, Xum refreshes its prompt cache shortly before it expires, and each refresh bills a cache read.",
                          isOn: info?["cacheKeepWarm"]?.bool != false) { on in
                await providers.set("anthropic", ["cacheKeepWarm"], on ? "" : false, s)
            }
            SettingPicker(title: "Beta features",
                          detail: "Controls Anthropic beta features such as the older Sonnet 1M context beta and prompt caching. Disable for zero data retention (ZDR) environments where beta features are not eligible.",
                          options: [SettingOption(value: "enabled", label: "enabled"), SettingOption(value: "disabled", label: "disabled")],
                          selection: info?["disableBetaFeatures"]?.bool == true ? "disabled" : "enabled") { v in
                await providers.set("anthropic", ["disableBetaFeatures"], v == "disabled" ? true : "",
                                    patch: ["disableBetaFeatures": v == "disabled" ? true : .null], s)
            }
        }
    }

    @ViewBuilder private var xaiSection: some View {
        Section {
            SettingPicker(title: "Processing mode", options: [SettingOption(value: "default", label: "standard"),
                                                              SettingOption(value: "priority", label: "fast (priority)")],
                          selection: info?["serviceTier"]?.string ?? "default") { v in
                await providers.set("xai", ["serviceTier"], .string(v), patch: ["serviceTier": .string(v)], s)
            }
        }
    }

    // MARK: Coder

    @ViewBuilder private var coderSection: some View {
        let connected = info?["coderOauthSet"]?.bool == true
        Section {
            LabeledContent("Authentication", value: {
                switch coder {
                case .starting: "Starting..."
                case .waiting: "Waiting for login..."
                default: connected ? "Connected" : "Not connected"
                }
            }()).surfaceListRow()
            Button({ if case .failed = coder { return "Try again" }; return connected ? "Re-login with Coder" : "Login with Coder" }()) {
                Task { await startCoderLogin() }
            }
            .disabled(coder.inProgress)
            .surfaceListRow()
            if case .waiting(_, let url?) = coder, let u = URL(string: url) {
                Button("Copy & Open Coder") { openURL(u); UIPasteboard.general.string = url }.surfaceListRow()
            }
            if coder.inProgress { Button("Cancel") { Task { await cancelCoderLogin() } }.surfaceListRow() }
            if connected {
                Button(coderCatalogBusy ? "Loading..." : info?["discoveredModels"]?.array.map { "Refresh model catalog (\($0.count))" } ?? "Load model catalog") {
                    Task { await refreshCoder("refreshModels", busy: \.coderCatalogBusy) }
                }
                .disabled(coder.inProgress || coderCatalogBusy)
                .surfaceListRow()
            }
            if info?["coderOauthCredentialStored"]?.bool == true {
                Button("Disconnect", role: .destructive) { Task { await disconnectCoder() } }
                    .disabled(coder.inProgress)
                    .surfaceListRow()
            }
            if case .failed(let e) = coder { SettingsFooter(e).foregroundStyle(XumColor.destructive) }
            if let coderCatalog { SettingsFooter(coderCatalog).foregroundStyle(XumColor.destructive) }
        } header: { SettingsHeader("Login with Coder") }
        if connected { coderRoutes }
    }

    /// CoderCanonicalRoutes.tsx.
    @ViewBuilder private var coderRoutes: some View {
        let routes = info?["canonicalRoutes"]?.object?.compactMapValues(\.string) ?? [:]
        let instances = ProviderSettings.coderInstances(info)
        Section {
            ForEach(["anthropic", "openai", "google"], id: \.self) { origin in
                let mapped = routes[origin]
                let options = instances.filter { $0.canRoute(origin) }
                let stale = mapped != nil && !options.contains { $0.name == mapped }
                SettingPicker(title: ProviderDefinitions.all[origin]?.displayName ?? origin,
                              detail: stale ? "The selected provider was not found on the deployment." : nil,
                              options: [SettingOption(value: "__default__", label: ProviderSettings.coderDefaultLabels[origin] ?? "Default")]
                                  + options.map { SettingOption(value: $0.name, label: $0.name) }
                                  + (stale ? [SettingOption(value: mapped!, label: "\(mapped!) (not found)")] : []),
                              selection: mapped ?? "__default__") { v in
                    var next = info?["canonicalRoutes"]?.object ?? [:]
                    if v == "__default__" { next.removeValue(forKey: origin) } else { next[origin] = .string(v) }
                    coderRoutesError = nil
                    let ok = await providers.write(ProviderCalls.set("coder", ["canonicalRoutes", origin], v == "__default__" ? "" : .string(v)),
                                                   provider: "coder", patch: ["canonicalRoutes": .null], s)
                    if !ok { coderRoutesError = providers.actionError }
                    _ = next
                }
            }
            Button(coderProvidersBusy ? "Refreshing..." : "Refresh providers") { Task { await refreshCoder("refreshProviders", busy: \.coderProvidersBusy) } }
                .disabled(coderProvidersBusy)
                .surfaceListRow()
        } header: { SettingsHeader("Model routing") } footer: {
            SettingsFooter(coderRoutesError ?? "Native models use the selected Coder provider when route priority picks Coder.")
        }
    }

    private func refreshCoder(_ proc: String, busy: ReferenceWritableKeyPath<Self, Bool>) async {
        guard !self[keyPath: busy] else { return }
        self[keyPath: busy] = true
        defer { self[keyPath: busy] = false }
        do {
            _ = try await s.perform(ProviderCalls.flow("coderOauth", proc))
            coderCatalog = nil
            await providers.load(s)
        } catch {
            if !APIClient.isCancellation(error) { coderCatalog = error.localizedDescription }
        }
    }

    /// The server flow: the redirect lands on this server's own /auth/coder/callback.
    private func startCoderLogin() async {
        if let old = flowIds["coderOauth"] { _ = try? await s.perform(ProviderCalls.flow("coderOauth", "cancelDesktopFlow", flowId: old)) }
        let deploymentUrl = (info?["deploymentUrl"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !deploymentUrl.isEmpty else { coder = .failed("Set the deployment URL first."); return }
        guard let client = model.servers.currentClient else { return }
        let flowId = UUID().uuidString
        flowIds["coderOauth"] = flowId
        coder = .starting
        do {
            let start = try await client.startCoderServerFlow(deploymentUrl: deploymentUrl, flowId: flowId)
            guard flowIds["coderOauth"] == flowId else { return }
            coder = .waiting(code: nil, url: start.authorizeUrl)
            if let u = URL(string: start.authorizeUrl) { openURL(u) }
            _ = try await s.perform(ProviderCalls.flow("coderOauth", "waitForDesktopFlow", flowId: flowId))
            guard flowIds["coderOauth"] == flowId else { return }
            flowIds["coderOauth"] = nil
            coder = .idle
            await providers.load(s)
        } catch {
            guard flowIds["coderOauth"] == flowId else { return }
            coder = APIClient.isCancellation(error) ? .idle : .failed(error.localizedDescription)
        }
    }

    /// Cancel is awaited before the attempt clears: it can race the token exchange.
    private func cancelCoderLogin() async {
        if let id = flowIds.removeValue(forKey: "coderOauth") {
            _ = try? await s.perform(ProviderCalls.flow("coderOauth", "cancelDesktopFlow", flowId: id))
        }
        coder = .idle
        await providers.load(s)
    }

    private func disconnectCoder() async {
        if let id = flowIds.removeValue(forKey: "coderOauth") {
            _ = try? await s.perform(ProviderCalls.flow("coderOauth", "cancelDesktopFlow", flowId: id))
        }
        coder = .idle
        if !(await providers.write(ProviderCalls.flow("coderOauth", "disconnect"), s)) {
            coder = .failed(providers.actionError ?? "Disconnect failed")
        }
    }
}

/// One credential field: its value line, Edit and Clear (ProvidersSection.tsx:2080-2190).
struct ProviderFieldRow: View {
    let provider: String
    let field: ProviderSettings.Field
    let info: JSONValue?
    let save: (String) async -> Void
    @State private var draft: String?
    @State private var reveal = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(field.label + (field.optional ? " (optional)" : "")).textStyle(.rowTitle)
            if let d = draft {
                Group {
                    if field.secret && !reveal {
                        SecureField(field.placeholder, text: Binding(get: { d }, set: { draft = $0 }))
                    } else {
                        TextField(field.placeholder, text: Binding(get: { d }, set: { draft = $0 }))
                    }
                }
                .textStyle(.code, size: 14)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .onSubmit(commit)
                .inputFieldChrome()
                if let error = ProviderSettings.fieldError(field.key, d) {
                    SettingsFooter(error).foregroundStyle(XumColor.destructive)
                }
                HStack {
                    if field.secret { Button(reveal ? "Hide" : "Show") { reveal.toggle() } }
                    Spacer()
                    Button("Cancel") { draft = nil; reveal = false }
                    Button("Save", action: commit).disabled(ProviderSettings.fieldError(field.key, d) != nil)
                }
                .buttonStyle(.borderless)
            } else {
                HStack {
                    Text(ProviderSettings.displayLine(provider, field, info)).textStyle(.code, size: 13)
                        .foregroundStyle(XumColor.contentSecondary).lineLimit(3)
                    Spacer()
                    if ProviderSettings.canClear(provider, field, info) {
                        Button("Clear") { Task { await save("") } }
                    }
                    Button(ProviderSettings.isSet(provider, field, info) ? "Edit" : "Set") {
                        draft = field.secret ? "" : ProviderSettings.value(provider, field.key, info) ?? ""
                    }
                }
                .buttonStyle(.borderless)
                if let note = ProviderSettings.sourceNote(provider, field, info) { SettingsFooter(note) }
            }
        }
        .padding(.vertical, 6)
        .surfaceListRow(minHeight: 64)
    }

    private func commit() {
        guard let d = draft, ProviderSettings.fieldError(field.key, d) == nil else { return }
        draft = nil
        reveal = false
        Task { await save(d) }
    }
}

/// Add a custom provider (ProvidersSection.tsx:3058).
struct CustomProviderForm: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let providers: ProvidersModel
    @State private var id = ""
    @State private var type = "openai-compatible"
    @State private var displayName = ""
    @State private var baseUrl = ""
    @State private var apiKey = ""
    @State private var apiKeyFile = ""
    @State private var initialModel = ""
    @State private var attempted = false
    @State private var submitting = false
    @State private var submitError: String?

    var body: some View {
        let t = { (s: String) in s.trimmingCharacters(in: .whitespacesAndNewlines) }
        let idError = ProviderSettings.customProviderIdError(t(id))
        let nameError = t(displayName).isEmpty ? "Display name is required." : nil
        let urlError = ProviderSettings.customProviderBaseURLError(baseUrl)
        Form {
            Section {
                field("Provider ID", $id, "my-provider", error: attempted || !id.isEmpty ? idError : nil)
                field("Display name", $displayName, "My custom provider", error: attempted || !displayName.isEmpty ? nameError : nil)
                Picker("API format", selection: $type) {
                    ForEach(ProviderSettings.customProviderTypes(), id: \.value) { Text($0.label).tag($0.value) }
                }
                field("Base URL", $baseUrl, "https://api.example.com/v1", error: attempted || !baseUrl.isEmpty ? urlError : nil)
                SecureField("API key (optional)", text: $apiKey).textInputAutocapitalization(.never)
                field("API key file (optional)", $apiKeyFile, "~/.config/coder/session_token", error: nil)
                field("Initial model ID (optional)", $initialModel, "model-id", error: nil)
            } footer: {
                if let submitError { SettingsFooter(submitError).foregroundStyle(XumColor.destructive) }
            }
            Section {
                Button(submitting ? "Adding..." : "Add provider") {
                    attempted = true
                    guard idError == nil, nameError == nil, urlError == nil else { return }
                    Task { await add() }
                }
                .disabled(submitting)
            }
        }
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Add a custom provider")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func field(_ title: String, _ text: Binding<String>, _ placeholder: String, error: String?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            TextField(placeholder, text: text).textInputAutocapitalization(.never).autocorrectionDisabled()
                .inputFieldChrome()
            if let error { Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive) }
        }
    }

    private func add() async {
        let t = { (s: String) in s.trimmingCharacters(in: .whitespacesAndNewlines) }
        submitting = true
        defer { submitting = false }
        let s = model.serverSettings
        do {
            let r = try await s.performResult(ProviderCalls.addCustom(
                provider: t(id), type: type, displayName: t(displayName), baseUrl: t(baseUrl),
                apiKey: t(apiKey), apiKeyFile: t(apiKeyFile), initialModel: t(initialModel)))
            if r["success"]?.bool == false {
                submitError = r["error"]?["message"]?.string ?? "Failed to add custom provider."
                return
            }
        } catch {
            submitError = "Failed to add custom provider."
            return
        }
        await providers.load(s)
        dismiss()
    }
}

/// The TypeSafe evaluation credential (TypeSafeProviderCard.tsx).
struct TypeSafeKeyView: View {
    @Environment(AppModel.self) private var model
    let providers: ProvidersModel
    @State private var status: JSONValue?
    @State private var draft = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        let configured = status?["available"]?.bool == true
        List {
            Section {
                LabeledContent("Status", value: status == nil ? "Checking" : configured ? "Configured" : "Not configured").surfaceListRow()
                SecureField("Enter API key", text: $draft).textInputAutocapitalization(.never).onSubmit {
                    if !busy, !draft.trimmed.isEmpty { Task { await write(draft.trimmed) } }
                }
                // The write clears the field when it lands: a key typed meanwhile would be lost.
                .disabled(busy)
                .surfaceListRow()
                HStack {
                    Button("Save") { Task { await write(draft.trimmed) } }.disabled(busy || draft.trimmed.isEmpty)
                    Spacer()
                    Button("Clear", role: .destructive) { Task { await write("") } }.disabled(busy)
                }
                .buttonStyle(.borderless)
                .surfaceListRow()
                if let reason = status?["reason"]?.string, !configured { SettingsFooter(reason) }
                if let error { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
            } header: { SettingsHeader("API Key") } footer: {
                SettingsFooter("Evaluation-only credential for Auto model and thinking routing. Also read from TYPESAFE_API_KEY, TYPESAFE_AI_API_KEY, JEV_API_KEY.")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("TypeSafe")
        .navigationBarTitleDisplayMode(.inline)
        .task { await check() }
    }

    private func check() async {
        status = try? await model.serverSettings.perform(ProviderCalls.evaluationStatus("typesafe:jev-latest"))
    }

    private func write(_ value: String) async {
        busy = true
        defer { busy = false }
        error = nil
        do {
            _ = try await model.serverSettings.perform(ProviderCalls.set("typesafe", ["apiKey"], .string(value)))
            draft = ""
            await check()
            await providers.load(model.serverSettings)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

extension String {
    /// The string without surrounding whitespace and newlines.
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
