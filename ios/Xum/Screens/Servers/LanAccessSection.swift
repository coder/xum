import SwiftUI

/// Server access > LAN / VPN access (LanAccessGroup + ConfigurableBindUrlControls): bind host,
/// port and web UI of the server's API, shown while "Expose API server on LAN/VPN" is on.
struct LanAccessSection: View {
    @Environment(AppModel.self) private var model
    @State private var status: ServerBindSettings.Status?
    @State private var form = ServerBindSettings.Form()
    @State private var loading = false
    @State private var saving = false
    @State private var error: String?
    @State private var requestID = 0

    var body: some View {
        Section {
            Text("Exposes xum\u{2019}s API server to your LAN/VPN. Devices on your local network can connect if they have the auth token. Traffic is unencrypted HTTP; enable only on trusted networks (Tailscale recommended).")
                .textStyle(.caption).foregroundStyle(XumColor.warning)
            Picker(selection: $form.hostMode) {
                Text("Localhost only (127.0.0.1)").tag("localhost")
                Text("All interfaces (0.0.0.0)").tag("all")
                ForEach(status?.tailscaleHosts ?? [], id: \.address) { Text($0.label).tag("tailscale:" + $0.address) }
                Text("Custom...").tag("custom")
            } label: {
                SettingTitle(title: "Bind host", detail: (status?.tailscaleHosts.isEmpty ?? true)
                    ? "Where xum listens for HTTP + WS connections. " + (loading ? "Loading Tailscale devices..." : "Tailscale device not detected")
                    : "Where xum listens for HTTP + WS connections")
            }
            .pickerStyle(.menu).tint(XumColor.contentSecondary).surfaceListRow(minHeight: 64)
            .settingsAnchor(.lanBind)
            if form.hostMode == "custom" {
                field("Custom host", "Example: 192.168.1.10 or 100.x.y.z", "e.g. 192.168.1.10", $form.customHost, .URL)
            }
            Picker(selection: $form.portFixed) {
                Text("Random (changes on restart)").tag(false)
                Text("Fixed...").tag(true)
            } label: { SettingTitle(title: "Port", detail: "Use a fixed port to avoid changing URLs each time xum restarts") }
                .pickerStyle(.menu).tint(XumColor.contentSecondary).surfaceListRow(minHeight: 64)
            if form.portFixed {
                field("Fixed port", "1 to 65535", "e.g. 9999", $form.fixedPort, .numberPad)
            }
            Toggle(isOn: $form.serveWebUi) {
                SettingTitle(title: "Serve xum web UI", detail: "Serve the xum web interface at / (browser mode)")
            }
            .toggleStyle(.xumSwitch).surfaceListRow(minHeight: 64)
            HStack {
                Text(loading ? "Loading server status..." : status?.running == true ? "Server is running" : "Server is not running")
                    .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                Spacer()
                Button("Refresh") { Task { await load() } }.buttonStyle(.bordered).disabled(loading || saving)
                Button(saving ? "Applying..." : "Apply") { Task { await apply() } }.primaryActionStyle(controlSize: .regular).disabled(loading || saving)
            }
            if let error { Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive) }
        } header: { SettingsHeader("LAN / VPN access") } footer: {
            SettingsFooter("Bind host, port and web UI for the API server (experimental).")
        }
        .task { await load() }
        if let status {
            let info = ServerBindSettings.connectionInfo(status)
            Section {
                ForEach(info.rows, id: \.value) { row in
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(row.label).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                            Text(row.value).textStyle(.code, size: 12).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled)
                        }
                        Spacer()
                        Button { UIPasteboard.general.string = row.value } label: { Image(systemName: "doc.on.doc") }
                            .buttonStyle(.borderless).accessibilityLabel("Copy \(row.label)")
                    }
                }
                ForEach(info.notes, id: \.self) { Text($0).textStyle(.caption).foregroundStyle(XumColor.contentSecondary) }
            } header: { SettingsHeader("Connection info") }
        }
    }

    private func field(_ title: String, _ detail: String, _ placeholder: String, _ text: Binding<String>, _ keyboard: UIKeyboardType) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            SettingTitle(title: title, detail: detail)
            TextField(placeholder, text: text)
                .textStyle(.code, size: 14).keyboardType(keyboard)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
        }
        .padding(.vertical, 6)
        .surfaceListRow(minHeight: 64)
    }

    private func load() async {
        requestID += 1
        let id = requestID
        loading = true
        error = nil
        defer { if id == requestID { loading = false } }
        do {
            let next = ServerBindSettings.Status(try await model.serverSettings.perform(SettingsCall("server/getApiServerStatus")))
            guard id == requestID else { return }
            status = next
            form = ServerBindSettings.Form(next)
        } catch {
            if id == requestID { self.error = error.localizedDescription }
        }
    }

    private func apply() async {
        error = nil
        switch ServerBindSettings.apply(form) {
        case let .failure(e): error = e.message
        case let .success(call):
            saving = true
            defer { saving = false }
            do {
                let next = ServerBindSettings.Status(try await model.serverSettings.perform(call))
                status = next
                form = ServerBindSettings.Form(next)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
