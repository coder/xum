import SwiftUI
import UIKit

/// Connect C: paste or edit a connection link (or a server URL alone), watch it parse and probe,
/// then save. A URL alone that the server answers with 401 is saved and opens sign-in.
struct ConnectLinkSheet: View {
    var prefill: String?

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var name = ""
    @State private var nameEdited = false
    @State private var revealToken = false
    @State private var status: ProbeStatus = .idle
    @State private var version: String?
    @State private var pastedFromMac = false

    enum ProbeStatus: Equatable {
        case idle, checking, reachable(ms: Int), unreachable, rejected, needsSignIn(ms: Int)

        var color: Color? {
            switch self {
            case .reachable: XumColor.success
            case .needsSignIn: XumColor.warning
            case .unreachable, .rejected: XumColor.destructive
            case .checking, .idle: XumColor.contentSecondary
            }
        }

        var label: String {
            switch self {
            case .idle: ""
            case .checking: "Checking…"
            case .reachable(let ms): "Reachable · \(ms) ms"
            case .unreachable: "Unreachable"
            case .rejected: "Token rejected"
            case .needsSignIn(let ms): "Reachable · \(ms) ms · Sign-in required"
            }
        }
    }

    init(prefill: String?) {
        self.prefill = prefill
        _text = State(initialValue: prefill ?? "")
    }

    private var parsed: ConnectionLink? { ConnectionLink.parse(text) }
    /// Text that is not a connection link but names a server: saved without a credential.
    private var address: URL? { parsed == nil ? ServerAddress.parse(text) : nil }
    /// The server the user accepted plain HTTP for: an edit to another address needs its own consent.
    @State private var cleartextAllowedFor: URL?
    /// Sending the token is allowed: the transport protects it, or the user accepted plain HTTP.
    private func mayUseToken(_ link: ConnectionLink) -> Bool { mayUseCredential(link.baseURL) }
    private func mayUseCredential(_ url: URL) -> Bool { ServerAddress.isProtected(url) || cleartextAllowedFor == url }
    private var allowCleartext: Binding<Bool> {
        let target = parsed?.baseURL ?? address
        return Binding(get: { target.map { cleartextAllowedFor == $0 } ?? false },
                       set: { cleartextAllowedFor = $0 ? target : nil })
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    SectionLabel("Link")
                    linkField.padding(.top, 8)
                    if pastedFromMac {
                        pastedRow.padding(.top, 8)
                    }
                    if let link = parsed {
                        SectionLabel("Parsed").padding(.top, 22)
                        parsedGroup(link).padding(.top, 8)
                        if !link.isProtectedTransport { cleartextWarning.padding(.top, 12) }
                        nameGroup(link).padding(.top, 12)
                        Text("The token stays in this iPhone's Keychain. Revoke it any time from Server Access on the computer.")
                            .textStyle(.caption)
                            .foregroundStyle(XumColor.contentSecondary)
                            .padding(.top, 10)
                    } else if let url = address {
                        SectionLabel("Server").padding(.top, 22)
                        addressGroup(url).padding(.top, 8)
                        if !ServerAddress.isProtected(url) { cleartextWarning.padding(.top, 12) }
                        nameField(ServerAddress.suggestedName(for: url)).padding(.top, 12)
                        Text("No token in this URL. If the server asks, sign in with its token or with GitHub after you add it.")
                            .textStyle(.caption)
                            .foregroundStyle(XumColor.contentSecondary)
                            .padding(.top, 10)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 16)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(XumColor.surfacePrimary)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(XumColor.contentPrimary)
                    }
                }
                ToolbarItem(placement: .principal) {
                    Text("Connection Link").textStyle(.rowTitle, size: 17)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(action: confirm) {
                        Image(systemName: "checkmark")
                            .font(.system(size: 15, weight: .semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.circle)
                    .tint(XumColor.surfaceInvertPrimary)
                    .foregroundStyle(XumColor.contentInvert)
                    .disabled(!verified)
                }
            }
            .safeAreaInset(edge: .bottom) {
                Button { model.sheet = .scanner } label: {
                    ActionLabel(title: "Scan a QR code instead", systemImage: "qrcode.viewfinder")
                }
                .secondaryActionStyle(controlSize: .large)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
                .frame(maxWidth: .infinity)
                // Opaque, so the form does not show through when it scrolls under the button.
                .background(XumColor.surfacePrimary)
            }
            .task(id: "\(text)|\(cleartextAllowedFor?.absoluteString ?? "")") { await probe() }
            .task { checkClipboardOrigin() }
            .onChange(of: parsed) { _, link in
                if let link, !nameEdited { name = link.suggestedName }
            }
            .onChange(of: address) { _, url in
                if let url, !nameEdited { name = ServerAddress.suggestedName(for: url) }
            }
        }
    }

    /// Saving waits for the probe's authenticated call: a rejected token or an unreachable
    /// server would leave the app on a server it cannot load.
    private var verified: Bool {
        if let url = address, mayUseCredential(url) {
            switch status {
            case .reachable, .needsSignIn: return true
            default: return false
            }
        }
        guard let link = parsed, mayUseToken(link), case .reachable = status else { return false }
        return true
    }

    private func confirm() {
        guard verified else { return }
        if let url = address {
            let needsSignIn = if case .needsSignIn = status { true } else { false }
            model.addServer(url: url, name: name.isEmpty ? ServerAddress.suggestedName(for: url) : name, version: version, needsSignIn: needsSignIn)
            return
        }
        guard let link = parsed else { return }
        model.addServer(link, name: name.isEmpty ? link.suggestedName : name, version: version)
    }

    /// Debounced live probe of the link: 400 ms after the text settles, check reachability and token.
    private func probe() async {
        guard let link = ConnectionLink.parse(text) else {
            if let url = ServerAddress.parse(text) { await probeAddress(url) } else {
                status = .idle
                version = nil
            }
            return
        }
        status = .checking
        try? await Task.sleep(for: .milliseconds(400))
        if Task.isCancelled { return }
        do {
            let (v, ms) = try await APIClient.probe(link.baseURL)
            if Task.isCancelled { return }
            // Do not send the token over plain HTTP before the user accepts that.
            guard mayUseToken(link) else {
                status = .reachable(ms: ms)
                version = v.short
                return
            }
            do {
                _ = try await APIClient(baseURL: link.baseURL, token: link.token).call("projects/list")
                if Task.isCancelled { return }
                status = .reachable(ms: ms)
                version = v.short
            } catch let error as APIError {
                status = error == .unauthorized ? .rejected : .unreachable
            } catch {
                status = .unreachable
            }
        } catch {
            if Task.isCancelled { return }
            status = .unreachable
        }
    }

    /// A URL alone sends no credential, so its authenticated call is safe over any transport and
    /// tells apart an open server from one that needs sign-in.
    private func probeAddress(_ url: URL) async {
        status = .checking
        try? await Task.sleep(for: .milliseconds(400))
        if Task.isCancelled { return }
        do {
            let (v, ms) = try await APIClient.probe(url)
            if Task.isCancelled { return }
            version = v.short
            do {
                _ = try await APIClient(baseURL: url, credential: nil).call("projects/list")
                if Task.isCancelled { return }
                status = .reachable(ms: ms)
            } catch APIError.unauthorized {
                if Task.isCancelled { return }
                status = .needsSignIn(ms: ms)
            } catch {
                if Task.isCancelled { return }
                status = .unreachable
            }
        } catch {
            if Task.isCancelled { return }
            status = .unreachable
        }
    }

    private func addressGroup(_ url: URL) -> some View {
        VStack(spacing: 0) {
            kvRow("Host") {
                Text(url.host() ?? "")
                    .textStyle(.code, size: 14)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Rectangle().fill(XumColor.border).frame(height: 1)
            kvRow("Port") {
                Text(String(url.port ?? (url.scheme == "https" ? 443 : 80)))
                    .textStyle(.code, size: 14)
            }
            Rectangle().fill(XumColor.border).frame(height: 1)
            kvRow("Status") { statusValue }
        }
        .padding(.horizontal, 16)
        .card()
    }

    private var statusValue: some View {
        HStack(spacing: 7) {
            StatusDot(color: status.color ?? XumColor.contentSecondary)
            Text(status.label).textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentSecondary)
                .lineLimit(2)
                .multilineTextAlignment(.trailing)
        }
    }

    private var cleartextWarning: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("This link is not encrypted", systemImage: "lock.open")
                .textStyle(.rowTitle, size: 15)
                .foregroundStyle(XumColor.warning)
            Text("Anyone on this network can read the token and use it to run commands on the server. Use an HTTPS link if the server has one.")
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Toggle(isOn: allowCleartext) {
                Text("Connect over plain HTTP").textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentPrimary)
            }
            .toggleStyle(.xumSwitch)
        }
        .padding(XumMetrics.space16)
        .card(fill: XumColor.warning.opacity(0.08), stroke: XumColor.warning.opacity(0.4))
    }

    /// The "Pasted from your Mac" row shows only when the prefill still matches the clipboard.
    private func checkClipboardOrigin() {
        guard let prefill else { return }
        pastedFromMac = UIPasteboard.general.string == prefill
            || UIPasteboard.general.url?.absoluteString == prefill
    }

    private var linkField: some View {
        HStack(alignment: .top, spacing: 8) {
            TextField("https://host:3000/?token=…", text: $text, axis: .vertical)
                .textStyle(.code, size: 14)
                .lineLimit(2...5)
            if !text.isEmpty {
                Button { text = "" } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(XumColor.contentSecondary)
                        .frame(width: 24, height: 24)
                        .background(XumColor.surfaceTertiary, in: Circle())
                }
            }
        }
        .padding(EdgeInsets(top: 14, leading: 16, bottom: 14, trailing: 12))
        .card()
    }

    private var pastedRow: some View {
        HStack(spacing: 6) {
            Image(systemName: "doc.on.clipboard")
                .font(.system(size: 13))
                .foregroundStyle(XumColor.contentPrimary)
            Text("Pasted from your Mac")
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary)
        }
        .padding(.leading, 16)
    }

    private func parsedGroup(_ link: ConnectionLink) -> some View {
        VStack(spacing: 0) {
            kvRow("Host") {
                Text(link.host)
                    .textStyle(.code, size: 14)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Rectangle().fill(XumColor.border).frame(height: 1)
            kvRow("Port") {
                Text(link.port.map(String.init) ?? "")
                    .textStyle(.code, size: 14)
            }
            Rectangle().fill(XumColor.border).frame(height: 1)
            kvRow("Token") {
                HStack(spacing: 4) {
                    Text(revealToken ? link.token : "•••••••• \(link.tokenLast4)")
                        .textStyle(.code, size: 14)
                        .lineLimit(1)
                        .truncationMode(.head)
                    Button { revealToken.toggle() } label: {
                        Image(systemName: revealToken ? "eye.slash" : "eye")
                            .font(.system(size: 13))
                            .foregroundStyle(XumColor.contentSecondary)
                            .frame(width: 32, height: 32)
                    }
                }
            }
            Rectangle().fill(XumColor.border).frame(height: 1)
            kvRow("Status") { statusValue }
        }
        .padding(.horizontal, 16)
        .card()
    }

    private func nameGroup(_ link: ConnectionLink) -> some View { nameField(link.suggestedName) }

    private func nameField(_ suggested: String) -> some View {
        HStack {
            Text("Name").textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentSecondary)
            Spacer()
            TextField("Name", text: Binding(
                get: { name.isEmpty ? suggested : name },
                set: { name = $0; nameEdited = true }
            ))
            .textStyle(.rowTitle, size: 15)
            .multilineTextAlignment(.trailing)
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 46)
        .card()
    }

    private func kvRow<Value: View>(_ key: String, @ViewBuilder value: () -> Value) -> some View {
        HStack {
            Text(key)
                .textStyle(.rowTitle, size: 15)
                .foregroundStyle(XumColor.contentSecondary)
                .frame(width: 74, alignment: .leading)
            Spacer(minLength: 12)
            value()
        }
        .frame(minHeight: 46)
    }
}
