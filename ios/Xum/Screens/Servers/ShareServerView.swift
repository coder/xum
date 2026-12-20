import CoreImage.CIFilterBuiltins
import LocalAuthentication
import SwiftUI

/// S6: a QR code of a server's address for another device. By default it holds no secret; the
/// token goes in only after the device owner confirms (Face ID, Touch ID or the passcode) and is
/// off again whenever the page closes (docs/01 §7.8, decision #6).
struct ShareServerView: View {
    @Environment(AppModel.self) private var model
    let serverID: String
    @State private var addressURL: URL?
    @State private var token: String?
    @State private var serverToken: String?
    @State private var authError: String?
    @State private var auth = DeviceAuth.current()

    var body: some View {
        if let server = model.servers.server(serverID) {
            let shared = sharedText(server)
            List {
                Section {
                    VStack(spacing: 16) {
                        Text("Scan with Xum on the other device. It gets the address of \(server.name) and signs in there itself.")
                            .textStyle(.callout)
                            .foregroundStyle(XumColor.contentSecondary)
                            .multilineTextAlignment(.center)
                        QRCodeImage(text: shared).equatable()
                            .frame(width: 220, height: 220)
                            .accessibilityLabel("QR code for the address of \(server.name)")
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                }
                Section {
                    Picker("Address to share", selection: addressBinding(server)) {
                        ForEach(server.addresses, id: \.url) { a in
                            Text(a.label).tag(a.url)
                        }
                    }
                    .pickerStyle(.menu)
                }
                if availableToken != nil {
                    Section {
                        Toggle(isOn: tokenBinding) {
                            Label {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Include the access token")
                                    Text("The other device connects without signing in. Asks for \(auth.name).")
                                        .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                                }
                            } icon: {
                                Image(systemName: auth.systemImage)
                            }
                        }
                    } footer: {
                        if let authError {
                            Text(authError).foregroundStyle(XumColor.destructive)
                        } else {
                            Text(token != nil
                                 ? "On, anyone who sees it can run commands on \(server.name) until the server's token changes."
                                 : "Off, this code holds no secret.")
                        }
                    }
                }
                Section {
                    HStack(spacing: 12) {
                        Button { UIPasteboard.general.string = shared } label: {
                            Label("Copy", systemImage: "doc.on.doc").frame(maxWidth: .infinity)
                        }
                        .secondaryActionStyle(controlSize: .large)
                        ShareLink(item: shared) {
                            Label("Share", systemImage: "square.and.arrow.up").frame(maxWidth: .infinity)
                        }
                        .primaryActionStyle(controlSize: .large)
                    }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Add on Another Device")
            .navigationBarTitleDisplayMode(.inline)
            .task { await loadServerToken(server) }
            .onDisappear { token = nil }
        }
    }

    private func addressBinding(_ server: ServerRecord) -> Binding<URL> {
        Binding(get: { addressURL ?? model.servers.url(for: server) }, set: { addressURL = $0 })
    }

    private var tokenBinding: Binding<Bool> {
        Binding(get: { token != nil }, set: { on in
            if on { authorize() } else { token = nil }
        })
    }

    /// The token this phone signed in with, else the one the server reports.
    private var availableToken: String? {
        if case .token(let t)? = model.servers.credential(for: serverID) { return t }
        return serverToken
    }

    private func sharedText(_ server: ServerRecord) -> String {
        let url = addressURL ?? model.servers.url(for: server)
        guard let token, var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return url.absoluteString
        }
        comps.queryItems = [URLQueryItem(name: "token", value: token)]
        return comps.url?.absoluteString ?? url.absoluteString
    }

    private func authorize() {
        guard let server = model.servers.server(serverID) else { return }
        authError = nil
        // Settings may have changed the enrolled biometry since the page opened.
        auth = DeviceAuth.current()
        let context = LAContext()
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Include the access token for \(server.name)") { ok, _ in
            Task { @MainActor in
                if ok {
                    token = availableToken
                } else {
                    authError = "\(auth.notConfirmed) The code holds no secret."
                }
            }
        }
    }

    private func loadServerToken(_ server: ServerRecord) async {
        guard server.credentialKind != .token, server.credentialKind == .none || model.servers.credential(for: serverID) != nil else { return }
        serverToken = try? await model.servers.client(for: server).apiServerStatus().token
    }
}

/// A crisp QR code: the CoreImage output is scaled without smoothing.
private struct QRCodeImage: View, Equatable {
    private static let context = CIContext()
    let text: String

    var body: some View {
        if let image = Self.make(text) {
            Image(uiImage: image)
                .interpolation(.none)
                .resizable()
                .scaledToFit()
                .padding(12)
                .background(Color.white, in: RoundedRectangle(cornerRadius: 16))
        }
    }

    static func make(_ text: String) -> UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage,
              let cg = context.createCGImage(output, from: output.extent) else { return nil }
        return UIImage(cgImage: cg)
    }
}
