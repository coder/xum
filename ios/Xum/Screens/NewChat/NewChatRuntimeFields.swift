import SwiftUI

/// The Coder lists the New Chat form picks from (CoderControls, useCoderWorkspace.ts); nil while
/// a list loads. `presets` belong to the picked template.
struct CoderLists: Equatable {
    var templates: [JSONValue]?
    var workspaces: [JSONValue]?
    var presets: [JSONValue]?
    var error: String?

    /// useCoderWorkspace: a new workspace takes the first template while none listed is picked.
    static func pickTemplate(_ c: RuntimeSettings.CoderConfig, templates: [JSONValue]) -> RuntimeSettings.CoderConfig {
        let listed = templates.contains { $0["name"]?.string == c.template && $0["organizationName"]?.string == c.templateOrg }
        guard !c.existingWorkspace, !listed, let first = templates.first?["name"]?.string else { return c }
        var next = c
        next.template = first
        next.templateOrg = templates.first?["organizationName"]?.string
        next.preset = nil
        return next
    }

    /// useCoderWorkspace: one preset is used as is; of several, a pick not listed becomes the
    /// default or the first; with none there is no preset.
    static func pickPreset(_ c: RuntimeSettings.CoderConfig, presets: [JSONValue]) -> RuntimeSettings.CoderConfig {
        let names = presets.compactMap { $0["name"]?.string }
        var next = c
        switch names.count {
        case 0: next.preset = nil
        case 1: next.preset = names[0]
        default:
            if !names.contains(c.preset ?? "") {
                next.preset = presets.first { $0["isDefault"]?.bool == true }?["name"]?.string ?? names[0]
            }
        }
        return next
    }
}

/// What the picked runtime asks for under Where it runs (CreationControls): the SSH host and
/// directory, the Coder workspace, the Docker image, or the dev container config.
struct NewChatRuntimeFields: View {
    let choice: IsolationChoice
    @Binding var options: RuntimeOptions
    @Binding var coder: CoderLists
    let devcontainer: DevcontainerPick

    @Environment(AppModel.self) private var model
    @State private var sshHosts: [String] = []
    @FocusState private var hostFocused: Bool

    var body: some View {
        switch (choice.runOn, choice.isolation) {
        case (.ssh, _): sshFields
        case (.coder, _): coderFields
        case (.local, .docker):
            field("Image", "node:20", $options.dockerImage)
            shareCredentials($options.dockerShareCredentials)
        case (.local, .devcontainer): devcontainerFields
        default: EmptyView()
        }
    }

    private func field(_ title: String, _ placeholder: String, _ text: Binding<String>) -> some View {
        LabeledContent(title) {
            TextField(title, text: text, prompt: Text(placeholder))
                .multilineTextAlignment(.trailing)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        }
        .surfaceListRow()
    }

    private func shareCredentials(_ isOn: Binding<Bool>) -> some View {
        Toggle("Share credentials (SSH, Git)", isOn: isOn).surfaceListRow()
    }

    // MARK: SSH

    @ViewBuilder private var sshFields: some View {
        field("Host", "user@host", $options.sshHost).focused($hostFocused)
            .task(id: model.servers.currentID) { await loadSshHosts() }
        if hostFocused {
            ForEach(Self.suggestSshHosts(sshHosts, typed: options.sshHost), id: \.self) { host in
                Button { options.sshHost = host } label: {
                    Label(host, systemImage: "server.rack").foregroundStyle(XumColor.contentPrimary)
                }
                .surfaceListRow()
            }
        }
        if choice.isolation == .none { field("Directory", "~/src/project", $options.sshProjectDir) }
    }

    private func loadSshHosts() async {
        let server = model.servers.currentID
        guard let client = model.servers.currentClient,
              let res = try? await client.call("projects/listSshConfigHosts"), model.servers.currentID == server else { return }
        sshHosts = (res["hosts"]?.array ?? []).compactMap(\.string)
    }

    /// sshHostMatches.ts suggestSshHosts: config hosts containing the typed host part, those that
    /// start with it first, without one typed in full; a typed "user@" stays on each.
    static func suggestSshHosts(_ hosts: [String], typed: String) -> [String] {
        let t = typed.trimmed
        let at = t.lastIndex(of: "@")
        let user = at.map { String(t[...$0]) } ?? ""
        let needle = (at.map { String(t[t.index(after: $0)...]) } ?? t).lowercased()
        // Unlike JavaScript's includes, Swift's contains("") is false.
        let matches = hosts.filter { $0.lowercased() != needle && (needle.isEmpty || $0.lowercased().contains(needle)) }
        let first = matches.filter { $0.lowercased().hasPrefix(needle) }
        return (first + matches.filter { !$0.lowercased().hasPrefix(needle) }).prefix(4).map { user + $0 }
    }

    // MARK: Coder

    @ViewBuilder private var coderFields: some View {
        Picker("Coder workspace", selection: $options.coder.existingWorkspace) {
            Text("New").tag(false)
            Text("Existing").tag(true)
        }
        .pickerStyle(.segmented)
        .surfaceListRow()
        .task(id: model.servers.currentID) { await loadCoderLists() }
        .task(id: "\(options.coder.existingWorkspace)|\(options.coder.template ?? "")|\(options.coder.templateOrg ?? "")") { await loadPresets() }
        if options.coder.existingWorkspace {
            menuPicker("Workspace", loading: coder.workspaces == nil, selection: $options.coder.workspaceName,
                       items: (coder.workspaces ?? []).compactMap { w in
                           w["name"]?.string.map { ($0, "\($0) (\(w["templateDisplayName"]?.string ?? w["templateName"]?.string ?? ""))") }
                       })
        } else {
            menuPicker("Template", loading: coder.templates == nil,
                       selection: Binding(get: { options.coder.template.map { CoderDefaultsSection.templateKey($0, options.coder.templateOrg) } },
                                          set: { key in
                                              let t = (coder.templates ?? []).first { CoderDefaultsSection.templateOption($0)?.value == key }
                                              options.coder.template = t?["name"]?.string
                                              options.coder.templateOrg = t?["organizationName"]?.string
                                              options.coder.preset = nil
                                          }),
                       items: (coder.templates ?? []).compactMap(CoderDefaultsSection.templateOption).map { ($0.value, $0.label) })
            if let presets = coder.presets, !presets.isEmpty {
                menuPicker("Preset", loading: false, selection: $options.coder.preset,
                           items: presets.compactMap { p in p["name"]?.string.map { ($0, $0) } })
            }
        }
        if let error = coder.error {
            Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive).surfaceListRow()
        }
    }

    @ViewBuilder private func menuPicker(_ title: String, loading: Bool, selection: Binding<String?>, items: [(value: String, label: String)]) -> some View {
        if loading {
            LabeledContent(title) { ProgressView().controlSize(.small) }.surfaceListRow()
        } else if items.isEmpty {
            LabeledContent(title, value: "None found").surfaceListRow()
        } else {
            Picker(title, selection: selection) {
                if selection.wrappedValue == nil { Text("Select").tag(String?.none) }
                ForEach(items, id: \.value) { Text($0.label).tag(Optional($0.value)) }
            }
            .pickerStyle(.menu)
            .surfaceListRow()
        }
    }

    private func loadCoderLists() async {
        let server = model.servers.currentID
        guard let client = model.servers.currentClient else { return }
        coder = CoderLists()
        async let t = try? client.call(RuntimeCalls.coderTemplates.procedure, RuntimeCalls.coderTemplates.body)
        async let w = try? client.call(RuntimeCalls.coderWorkspaces.procedure, RuntimeCalls.coderWorkspaces.body)
        let (tr, wr) = await (t, w)
        guard model.servers.currentID == server else { return }
        let templates = tr?["templates"]?.array ?? []
        coder.templates = templates
        coder.workspaces = wr?["workspaces"]?.array ?? []
        coder.error = tr?["ok"]?.bool == false ? tr?["error"]?.string : wr?["ok"]?.bool == false ? wr?["error"]?.string : nil
        options.coder = CoderLists.pickTemplate(options.coder, templates: templates)
    }

    private func loadPresets() async {
        coder.presets = nil
        let server = model.servers.currentID
        let c = options.coder
        guard !c.existingWorkspace, let template = c.template, let client = model.servers.currentClient else { return }
        let call = RuntimeCalls.coderPresets(template: template, org: c.templateOrg)
        let r = try? await client.call(call.procedure, call.body)
        guard model.servers.currentID == server, options.coder.template == template, options.coder.templateOrg == c.templateOrg else { return }
        // A failed list is empty, so it cannot hold Send back for good.
        let presets = r?["presets"]?.array ?? []
        coder.presets = presets
        options.coder = CoderLists.pickPreset(options.coder, presets: presets)
    }

    // MARK: Dev container

    @ViewBuilder private var devcontainerFields: some View {
        if !devcontainer.configs.isEmpty {
            Picker("Config", selection: Binding(get: { devcontainer.path ?? "" }, set: { options.devcontainerConfigPath = $0 })) {
                ForEach(devcontainer.configs, id: \.path) { Text($0.label).tag($0.path) }
            }
            .pickerStyle(.menu)
            .surfaceListRow()
        } else if devcontainer.failed {
            field("Config", DevcontainerPick.defaultPath, $options.devcontainerConfigPath)
            Text("Configs couldn't be loaded. Enter a path to continue.").textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary).surfaceListRow()
        } else if devcontainer.loading {
            LabeledContent("Config") { ProgressView().controlSize(.small) }.surfaceListRow()
        } else {
            LabeledContent("Config", value: "None found").surfaceListRow()
        }
        shareCredentials($options.devcontainerShareCredentials)
    }
}
