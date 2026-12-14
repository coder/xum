import SwiftUI

/// The MCP page's server data: the list, test results and the remote servers' OAuth state.
@MainActor
@Observable
final class MCPSettingsModel {
    var servers: [MCPServer] = []
    var listError: String?
    var tests: [String: MCPTestOutcome] = [:]
    var testing: Set<String> = []
    var secretKeys: Set<String> = []
    var viewDomains: [String: [(projectPath: String, origins: [String])]] = [:]
    var oauth: [String: Bool] = [:]
    var actionError: String?

    func reload(_ s: ServerSettingsStore) async {
        do {
            servers = MCPServer.list(try await s.perform(MCPCalls.list))
            listError = nil
        } catch {
            if !APIClient.isCancellation(error) { listError = error.localizedDescription }
        }
        if let secrets = try? await s.perform(SettingsCall("secrets/get", .object([:]))) {
            secretKeys = Set((secrets.array ?? []).compactMap { $0["key"]?.string })
        }
        if let domains = try? await s.perform(MCPCalls.listViewDomains) {
            var byServer: [String: [(String, [String])]] = [:]
            for d in domains.array ?? [] {
                guard let name = d["serverName"]?.string, let path = d["projectPath"]?.string else { continue }
                byServer[name, default: []].append((path, d["origins"]?.array?.compactMap(\.string) ?? []))
            }
            viewDomains = byServer.mapValues { $0.map { (projectPath: $0.0, origins: $0.1) } }
        }
        for server in servers where server.isRemote {
            if let st = try? await s.perform(MCPCalls.authStatus(url: server.target, name: server.name)) {
                oauth[server.name] = st["isLoggedIn"]?.bool == true
            }
        }
    }

    /// MCPSettingsSection.tsx:1111.
    func test(_ name: String, _ s: ServerSettingsStore) async {
        testing.insert(name)
        tests[name] = nil
        defer { testing.remove(name) }
        do {
            tests[name] = MCPTestOutcome(try await s.performResult(MCPCalls.test(name: name)))
        } catch {
            tests[name] = .failed(error.localizedDescription, oauth: false)
        }
    }

    /// Runs a Result write, then re-lists; the web refreshes after each.
    func run(_ call: SettingsCall, _ s: ServerSettingsStore) async -> Bool {
        do {
            _ = try await s.perform(call)
            actionError = nil
            await reload(s)
            return true
        } catch {
            actionError = error.localizedDescription
            return false
        }
    }

    func server(_ name: String) -> MCPServer? { servers.first { $0.name == name } }

    /// ToolAllowlistSection's optimistic allowlist, by server, while its save runs.
    private var pendingAllowlists: [String: [String]] = [:]
    private(set) var savingAllowlist: Set<String> = []

    /// The allowlist to show: the one being saved, else the saved one (none: every tool).
    func allowlist(_ server: MCPServer, tools: [String]) -> [String] {
        pendingAllowlists[server.name] ?? server.toolAllowlist ?? tools
    }

    /// ToolAllowlistSection: shows the write at once and refuses another until it and the reload
    /// end (the web disables the controls); a failure shows the saved list again.
    func setAllowlist(_ name: String, _ tools: [String], _ s: ServerSettingsStore) async {
        guard !savingAllowlist.contains(name) else { return }
        pendingAllowlists[name] = tools
        savingAllowlist.insert(name)
        defer {
            pendingAllowlists[name] = nil
            savingAllowlist.remove(name)
        }
        _ = await run(MCPCalls.setToolAllowlist(name, tools), s)
    }
}

/// Server > MCP (src/browser/features/Settings/Sections/MCPSettingsSection.tsx).
struct MCPSettingsView: View {
    @State private var mcp = MCPSettingsModel()
    @State private var adding = false
    @Environment(AppModel.self) private var model

    var body: some View {
        ServerSettingsPage(title: "MCP", load: { await mcp.reload(model.serverSettings) }) { s in
            Section {
                // MCPSettingsSection.tsx:874
                SettingSwitch(title: "Tool search",
                              detail: "Defer MCP and rarely used built-in tool definitions until the model discovers them.",
                              isOn: s.bool(.toolSearchEnabled)) { await s.setToggle(.toolSearchEnabled, $0) }
                .settingsAnchor(.mcpToolSearch)
            }
            if let error = mcp.actionError ?? mcp.listError {
                Section { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
            }
            Section {
                if mcp.servers.isEmpty {
                    Text("No MCP servers").textStyle(.body).foregroundStyle(XumColor.contentSecondary).surfaceListRow()
                }
                ForEach(mcp.servers) { server in
                    NavigationLink {
                        MCPServerDetailView(mcp: mcp, name: server.name)
                    } label: {
                        MCPServerRow(server: server, outcome: mcp.tests[server.name])
                    }
                    .surfaceListRow(minHeight: 60)
                }
                Button { adding = true } label: { Label("Add server", systemImage: "plus") }
                    .surfaceListRow()
                    .settingsAnchor(.mcpAddServer)
            } header: { SettingsHeader("MCP servers").settingsAnchor(.mcpServers) }
        }
        .sheet(isPresented: $adding) {
            NavigationStack { MCPServerForm(mcp: mcp, editing: nil) }
        }
    }
}

private struct MCPServerRow: View {
    let server: MCPServer
    let outcome: MCPTestOutcome?

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(server.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Text(server.target).textStyle(.code, size: 12).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            if server.disabled {
                Text("Disabled").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            } else if case .ok(let tools, _) = outcome {
                Text("\(tools.count) tools").textStyle(.caption).foregroundStyle(XumColor.success)
            } else if case .failed = outcome {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(XumColor.destructive)
                    .accessibilityLabel("Test failed")
            }
        }
    }
}

/// One server: enable, test, tools, edit, OAuth, allowed view domains and remove.
struct MCPServerDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let mcp: MCPSettingsModel
    let name: String
    @State private var editing = false
    @State private var oauthFlow: String?

    private var s: ServerSettingsStore { model.serverSettings }

    var body: some View {
        List {
            if let server = mcp.server(name) {
                content(server)
            } else {
                ContentUnavailableView("Server removed", systemImage: "powerplug")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $editing) {
            NavigationStack { MCPServerForm(mcp: mcp, editing: mcp.server(name)) }
        }
    }

    @ViewBuilder private func content(_ server: MCPServer) -> some View {
        Section {
            LabeledContent("Transport", value: MCPServer.transportLabel(server.transport)).surfaceListRow()
            LabeledContent(server.isRemote ? "URL" : "Command") {
                Text(server.target).textStyle(.code, size: 13).textSelection(.enabled)
            }
            .surfaceListRow()
            if let plugin = server.pluginName {
                LabeledContent("Plugin", value: plugin).surfaceListRow()
            }
            // MCPSettingsSection.tsx:1076
            SettingSwitch(title: "Enabled", isOn: !server.disabled) { on in
                _ = await mcp.run(MCPCalls.setEnabled(name, on), s)
            }
        } footer: {
            if let error = mcp.actionError { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
        }
        Section {
            Button {
                Task { await mcp.test(name, s) }
            } label: {
                HStack {
                    Label("Test connection", systemImage: "play")
                    Spacer()
                    if mcp.testing.contains(name) { ProgressView() }
                }
            }
            .disabled(mcp.testing.contains(name))
            .surfaceListRow()
            switch mcp.tests[name] {
            case .ok(let tools, let serverName):
                Text(serverName.map { "Connected to \($0). \(tools.count) tools." } ?? "Connected. \(tools.count) tools.")
                    .textStyle(.caption).foregroundStyle(XumColor.success).surfaceListRow()
            case .failed(let error, let oauth):
                Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive).surfaceListRow()
                if oauth, server.isRemote { oauthLoginButton(server) }
            case nil:
                EmptyView()
            }
        }
        if case .ok(let tools, _) = mcp.tests[name], !tools.isEmpty {
            toolsSection(server, tools)
        }
        if server.isRemote, let loggedIn = mcp.oauth[name] {
            Section {
                LabeledContent("OAuth", value: loggedIn ? "Logged in" : "Not logged in").surfaceListRow()
                oauthLoginButton(server, relogin: loggedIn)
                if loggedIn {
                    // MCPSettingsSection.tsx:773
                    Button("Logout", role: .destructive) {
                        Task { _ = await mcp.run(MCPCalls.logout(url: server.target), s) }
                    }
                    .surfaceListRow()
                }
            } header: { SettingsHeader("Sign-in") }
        }
        if let domains = mcp.viewDomains[name], !domains.isEmpty {
            Section {
                ForEach(domains, id: \.projectPath) { d in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(d.projectPath).textStyle(.code, size: 12).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
                            Text(d.origins.joined(separator: ", ")).textStyle(.caption).foregroundStyle(XumColor.contentPrimary)
                        }
                        Spacer()
                        // McpAppViewDomains.tsx:59
                        Button("Revoke") {
                            Task { _ = await mcp.run(MCPCalls.revokeViewDomains(projectPath: d.projectPath, serverName: name), s) }
                        }
                        .buttonStyle(.borderless)
                    }
                    .surfaceListRow(minHeight: 56)
                }
            } header: { SettingsHeader("Allowed view domains") }
        }
        if server.editable {
            Section {
                Button { editing = true } label: { Label("Edit", systemImage: "pencil") }.surfaceListRow()
                // MCPSettingsSection.tsx:1054: no confirmation, as on the web.
                Button(role: .destructive) {
                    Task { if await mcp.run(MCPCalls.remove(name), s) { dismiss() } }
                } label: { Label("Remove", systemImage: "trash") }
                    .surfaceListRow()
            }
        }
    }

    private func toolsSection(_ server: MCPServer, _ tools: [String]) -> some View {
        let allowed = Set(mcp.allowlist(server, tools: tools))
        let saving = mcp.savingAllowlist.contains(name)
        return Section {
            if server.editable {
                // MCPSettingsSection.tsx:128, :154, :177
                HStack {
                    Button("Select all") { Task { await mcp.setAllowlist(name, tools, s) } }
                    Spacer()
                    Button("Select none") { Task { await mcp.setAllowlist(name, [], s) } }
                }
                .buttonStyle(.borderless)
                .disabled(saving)
                .surfaceListRow()
            }
            ForEach(tools, id: \.self) { tool in
                if server.editable {
                    Toggle(isOn: Binding(get: { allowed.contains(tool) }, set: { on in
                        let next = tools.filter { $0 == tool ? on : allowed.contains($0) }
                        Task { await mcp.setAllowlist(name, next, s) }
                    })) {
                        Text(tool).textStyle(.code, size: 13)
                    }
                    .toggleStyle(.xumSwitch)
                    .disabled(saving)
                    .surfaceListRow()
                } else {
                    Text(tool).textStyle(.code, size: 13).surfaceListRow()
                }
            }
        } header: {
            SettingsHeader("Tools: \(allowed.intersection(tools).count)/\(tools.count)")
        }
    }

    /// The server OAuth flow: the provider redirects back to this server's own origin, which the
    /// phone already reaches (mcpOauthService.ts:1293).
    private func oauthLoginButton(_ server: MCPServer, relogin: Bool = false) -> some View {
        Button {
            Task { await login(server) }
        } label: {
            HStack {
                Label(relogin ? "Re-login" : "Login via OAuth", systemImage: "person.badge.key")
                Spacer()
                if oauthFlow != nil { ProgressView() }
            }
        }
        .disabled(oauthFlow != nil)
        .surfaceListRow()
    }

    private func login(_ server: MCPServer) async {
        let flowId = UUID().uuidString
        oauthFlow = flowId
        defer { oauthFlow = nil }
        do {
            let start = try await s.perform(MCPCalls.startServerFlow(name: server.name, flowId: flowId, pending: nil))
            guard let url = start["data"]?["authorizeUrl"]?.string.flatMap(URL.init(string:)) else { return }
            openURL(url)
            _ = try await s.perform(MCPCalls.waitForServerFlow(start["data"]?["flowId"]?.string ?? flowId))
            await mcp.reload(s)
            await mcp.test(server.name, s)
        } catch {
            if !APIClient.isCancellation(error) { mcp.actionError = error.localizedDescription }
            _ = try? await s.perform(MCPCalls.cancelServerFlow(flowId))
        }
    }
}

/// Add or edit a server (MCPSettingsSection.tsx:1150, :1228). Edit keeps the name and transport.
struct MCPServerForm: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let mcp: MCPSettingsModel
    let editing: MCPServer?
    @State private var name = ""
    @State private var transport: MCPServer.Transport = .stdio
    @State private var target = ""
    @State private var headers: [MCPHeader] = []
    @State private var error: String?
    @State private var busy = false
    @State private var draftTest: MCPTestOutcome?

    private var s: ServerSettingsStore { model.serverSettings }
    private var headerCheck: (headers: JSONValue?, errors: [String], warnings: [String]) {
        transport == .stdio ? (nil, [], []) : MCPHeader.record(headers, knownSecretKeys: mcp.secretKeys)
    }
    private var urlError: String? {
        transport == .stdio || target.trimmingCharacters(in: .whitespaces).isEmpty ? nil : MCPCalls.urlError(target)
    }
    private var canSave: Bool {
        !name.trimmingCharacters(in: .whitespaces).isEmpty && !target.trimmingCharacters(in: .whitespaces).isEmpty
            && urlError == nil && headerCheck.errors.isEmpty && !busy
    }

    var body: some View {
        Form {
            Section {
                TextField("Name", text: $name)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .disabled(editing != nil)
                Picker("Transport", selection: $transport) {
                    ForEach(MCPServer.Transport.allCases, id: \.self) { Text(MCPServer.transportLabel($0)).tag($0) }
                }
                .disabled(editing != nil)
                .onChange(of: transport) { if editing == nil { target = ""; headers = []; draftTest = nil } }
                TextField(transport == .stdio ? "Command" : "URL", text: $target, axis: .vertical)
                    .textStyle(.code, size: 14)
                    .keyboardType(transport == .stdio ? .default : .URL)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
            } footer: {
                if let urlError { SettingsFooter(urlError).foregroundStyle(XumColor.destructive) }
            }
            // MCPSettingsSection.tsx: the fields lock while a save or test runs, which reads them.
            .disabled(busy)
            if transport != .stdio {
                Section {
                    ForEach($headers) { $h in
                        VStack(alignment: .leading, spacing: 6) {
                            TextField("Header name", text: $h.name).textInputAutocapitalization(.never).autocorrectionDisabled()
                            HStack {
                                Picker("", selection: $h.isSecret) {
                                    Text("Text").tag(false)
                                    Text("Secret").tag(true)
                                }
                                .pickerStyle(.segmented)
                                .frame(width: 140)
                                if h.isSecret, !mcp.secretKeys.isEmpty {
                                    Picker("Secret", selection: $h.value) {
                                        Text("Choose").tag("")
                                        ForEach(mcp.secretKeys.sorted(), id: \.self) { Text($0).tag($0) }
                                    }
                                } else {
                                    TextField(h.isSecret ? "Secret name" : "Value", text: $h.value)
                                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                                }
                            }
                        }
                    }
                    .onDelete { headers.remove(atOffsets: $0) }
                    Button { headers.append(MCPHeader(name: "", value: "", isSecret: false)) } label: {
                        Label("Add header", systemImage: "plus")
                    }
                } header: {
                    Text("HTTP headers (optional)")
                } footer: {
                    let check = headerCheck
                    if let e = check.errors.first {
                        SettingsFooter(e).foregroundStyle(XumColor.destructive)
                    } else if let w = check.warnings.first {
                        SettingsFooter(w).foregroundStyle(XumColor.warning)
                    }
                }
                .disabled(busy)
            }
            Section {
                Button("Test") { Task { await testDraft() } }
                    .disabled(target.trimmingCharacters(in: .whitespaces).isEmpty || urlError != nil || !headerCheck.errors.isEmpty || busy)
                switch draftTest {
                case .ok(let tools, _): Text("Connected. \(tools.count) tools.").foregroundStyle(XumColor.success)
                case .failed(let e, _): Text(e).foregroundStyle(XumColor.destructive)
                case nil: EmptyView()
                }
            } footer: {
                if let error { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
            }
        }
        .navigationTitle(editing == nil ? "Add server" : "Edit \(editing?.name ?? "")")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button(editing == nil ? "Add" : "Save") { Task { await save() } }.disabled(!canSave)
            }
        }
        .onAppear {
            guard let e = editing else { return }
            name = e.name
            transport = e.transport
            target = e.target
            headers = e.headers
        }
    }

    private func testDraft() async {
        busy = true
        defer { busy = false }
        do {
            draftTest = MCPTestOutcome(try await s.performResult(MCPCalls.testDraft(name: name, transport: transport, target: target, headers: headers)))
        } catch {
            draftTest = .failed(error.localizedDescription, oauth: false)
        }
    }

    private func save() async {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        if editing == nil, mcp.server(trimmed) != nil {
            error = MCPCalls.duplicateNameError
            return
        }
        busy = true
        defer { busy = false }
        do {
            _ = try await s.perform(MCPCalls.add(name: trimmed, transport: transport, target: target, headers: headers))
            mcp.tests[trimmed] = nil
            await mcp.reload(s)
            dismiss()
            // MCPSettingsSection.tsx:1211: remote servers are tested right after Add so an OAuth
            // prompt shows; stdio commands never run on their own.
            if editing == nil, transport != .stdio { await mcp.test(trimmed, s) }
        } catch {
            self.error = error.localizedDescription
        }
    }
}
