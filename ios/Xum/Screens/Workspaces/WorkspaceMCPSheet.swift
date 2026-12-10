import SwiftUI

/// The workspace's "Configure MCP servers" dialog (WorkspaceMCPModal.tsx): switch servers and
/// their tools for this workspace only, then Save writes every override at once.
struct WorkspaceMCPSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var editor: WorkspaceMCPEditor

    init(workspace: Workspace, client: APIClient) {
        _editor = State(initialValue: WorkspaceMCPEditor(workspaceId: workspace.id, projectPath: workspace.projectPath) {
            try await client.call($0, $1)
        })
    }

    var body: some View {
        NavigationStack {
            Group {
                if editor.loading {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    list
                }
            }
            .background(XumColor.surfacePrimary.ignoresSafeArea())
            .navigationTitle("Workspace MCP")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(editor.saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        Task { if await editor.save() { dismiss() } }
                    }
                    .disabled(!editor.canSave || editor.servers.isEmpty)
                }
            }
        }
        .task { await editor.load() }
    }

    private var list: some View {
        List {
            if let error = editor.error {
                Section { SettingsFooter(error).foregroundStyle(XumColor.destructive) }
            }
            if editor.servers.isEmpty {
                if editor.canSave {
                    Section {
                        Text("No MCP servers configured for this project.").textStyle(.body).surfaceListRow()
                    } footer: {
                        SettingsFooter("Configure servers in Settings > MCP to use them here.")
                    }
                }
            } else {
                ForEach(editor.servers) { server in serverSection(server, first: server.id == editor.servers.first?.id) }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .disabled(editor.saving)
    }

    @ViewBuilder private func serverSection(_ server: MCPServer, first: Bool) -> some View {
        let enabled = editor.isEnabled(server)
        let tools = editor.tools[server.name]
        Section {
            Toggle(isOn: Binding(get: { enabled }, set: { editor.setEnabled(server, $0) })) {
                SettingTitle(title: server.displayName, detail: detail(server))
                    .opacity(enabled ? 1 : 0.5)
            }
            .toggleStyle(.xumSwitch)
            .accessibilityLabel("Toggle \(server.displayName) MCP server")
            .surfaceListRow(minHeight: 60)
            if enabled {
                Button {
                    Task { await editor.fetchTools(server.name) }
                } label: {
                    HStack {
                        Label(tools == nil ? "Fetch Tools" : "Refresh Tools", systemImage: "arrow.clockwise")
                        Spacer()
                        if editor.fetching.contains(server.name) { ProgressView() }
                    }
                }
                .disabled(editor.fetching.contains(server.name))
                .surfaceListRow()
                if let tools { toolRows(server.name, tools) }
            }
        } header: {
            if first {
                SettingsFooter("Customize which MCP servers and tools are available in this workspace. Changes only affect this workspace.")
                    .textCase(nil).padding(.horizontal, -16).padding(.bottom, 6)
            }
        } footer: {
            if enabled, let tools, !tools.isEmpty, editor.overrides.toolAllowlist[server.name] != nil {
                SettingsFooter("\(editor.overrides.allowedTools(server.name, tools: tools).count) of \(tools.count) tools enabled")
            }
        }
    }

    @ViewBuilder private func toolRows(_ server: String, _ tools: [String]) -> some View {
        if tools.isEmpty {
            Text("No tools available").textStyle(.caption).foregroundStyle(XumColor.contentSecondary).surfaceListRow()
        } else {
            let allowed = Set(editor.overrides.allowedTools(server, tools: tools))
            HStack {
                Button("Select all") { editor.overrides.allowAllTools(server) }
                Spacer()
                Button("Select none") { editor.overrides.allowNoTools(server) }
            }
            .buttonStyle(.borderless)
            .surfaceListRow()
            ForEach(tools, id: \.self) { tool in
                Toggle(isOn: Binding(get: { allowed.contains(tool) }, set: {
                    editor.overrides.setTool(tool, allowed: $0, server: server, tools: tools)
                })) {
                    Text(tool).textStyle(.code, size: 13)
                }
                .toggleStyle(.xumSwitch)
                .surfaceListRow()
            }
        }
    }

    /// Where the inherited state comes from, and whether this workspace overrides it. The web
    /// names a layer only when the server reported one.
    private func detail(_ server: MCPServer) -> String? {
        var parts: [String] = []
        if let source = server.pluginSource {
            parts.append("Agent Plugin (\(source))")
        } else if server.disabled, let layer = server.configLayer {
            parts.append(layer == "project" ? "Disabled at project level" : "Disabled globally")
        }
        if editor.overrides.overrides(server.name) {
            parts.append(server.disabled ? "Enabled for this workspace" : "Disabled for this workspace")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}
