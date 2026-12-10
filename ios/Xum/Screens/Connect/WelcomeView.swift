import SwiftUI

/// C1: first run, shown with no saved server. At regular width (Duo inner) the live scanner sits
/// beside the column (docs/01 §7.1).
struct WelcomeView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.welcomePath) {
            WelcomeContent()
                .toolbar(.hidden, for: .navigationBar)
                .serversDestinations(.welcome)
        }
    }
}

private struct WelcomeContent: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var flow = ConnectScanModel()
    @State private var address = ""
    @State private var scanning = false

    var body: some View {
        Group {
            if sizeClass == .regular {
                HStack(spacing: 16) {
                    ScrollView { welcomeColumn.padding(.vertical, 24) }
                        .frame(maxWidth: 420)
                    ScannerCore(chrome: .embedded, flow: flow, onAddress: add)
                }
                .padding(16)
            } else {
                // The Duo outer screen is short; scroll rather than truncate when the column won't fit.
                ViewThatFits(in: .vertical) {
                    compactColumn
                    ScrollView { compactColumn }.scrollDismissesKeyboard(.interactively)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(XumColor.surfacePrimary)
        .fullScreenCover(isPresented: $scanning) { ScannerView(onAddress: add) }
        .onAppear { model.nearby.start() }
        .onDisappear { model.nearby.stop() }
    }

    private var compactColumn: some View {
        welcomeColumn
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 24)
            .padding(.top, 24)
            .padding(.bottom, 16)
    }

    private var valid: Bool { ServerAddressInput.parse(address) != nil }

    private var welcomeColumn: some View {
        VStack(alignment: .leading, spacing: 0) {
            Wordmark(size: 44)
            Text("Connect to your Xum server")
                .textStyle(.title)
                .foregroundStyle(XumColor.contentPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 36)
            Text("Agents run on your computer or dev box. This app steers them over your network. Nothing runs on the phone.")
                .textStyle(.body)
                .foregroundStyle(XumColor.contentSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 10)
            Text("Server address")
                .textStyle(.label)
                .foregroundStyle(XumColor.contentSecondary)
                .padding(.top, 28)
            WelcomeAddressField(text: $address, onSubmit: { if valid { add(address) } })
                .padding(.top, 8)
            Group {
                if !address.isEmpty, !valid {
                    Text(AddressCheck.notAnAddress.message ?? "").foregroundStyle(XumColor.destructive)
                } else {
                    Text("`xum server` prints it when it starts. You sign in on the next screen.")
                        .foregroundStyle(XumColor.contentSecondary)
                }
            }
            .textStyle(.caption)
            .padding(.top, 8)
            nearby.padding(.top, 20)
            Spacer(minLength: 24)
            VStack(spacing: 12) {
                Button { add(address) } label: {
                    Text("Continue").frame(maxWidth: .infinity)
                }
                .primaryActionStyle()
                .disabled(!valid)
                // Regular width shows the live scanner beside this column instead.
                if sizeClass != .regular {
                    Button { scanning = true } label: {
                        ActionLabel(title: "Scan QR Code", systemImage: "qrcode.viewfinder")
                    }
                    .secondaryActionStyle()
                }
                Button { model.push(.coder(.new), in: .welcome) } label: {
                    ActionLabel(title: "Connect with Coder", systemImage: "cloud")
                }
                .secondaryActionStyle()
                Button { model.enterDemo() } label: {
                    Text("Try the demo").frame(maxWidth: .infinity)
                }
                .secondaryActionStyle()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private var nearby: some View {
        let shown = model.nearby.services.filter { $0.url != nil }
        if !model.nearby.denied {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Text("Found nearby").textStyle(.label).foregroundStyle(XumColor.contentSecondary)
                    if shown.isEmpty { ProgressView().controlSize(.mini).accessibilityLabel("Looking for servers") }
                }
                ForEach(shown) { service in
                    Button {
                        if let url = service.url {
                            address = ServerAddress.label(url)
                            model.push(.add(prefill: address, bonjourName: service.name), in: .welcome)
                        }
                    } label: {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(service.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                                Text(service.url.map(ServerAddress.label) ?? "")
                                    .font(.geistMono(12)).foregroundStyle(XumColor.contentSecondary)
                            }
                            Spacer()
                            Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(XumColor.contentSecondary)
                        }
                        .padding(.horizontal, 14)
                        .frame(minHeight: 52)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .card()
                }
            }
        }
    }

    private func add(_ raw: String) {
        model.push(.add(prefill: raw, bonjourName: nil), in: .welcome)
    }
}

/// Welcome's field: the same Paste button as Add Server, without the live check (that runs on
/// the next screen).
private struct WelcomeAddressField: View {
    @Binding var text: String
    var onSubmit: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            TextField("devbox.example.net:3000", text: $text)
                .font(.geistMono(15))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .textContentType(.URL)
                .submitLabel(.continue)
                .onSubmit(onSubmit)
                .accessibilityLabel("Server address")
            PasteButton(payloadType: String.self) { strings in
                if let s = strings.first { text = s.trimmingCharacters(in: .whitespacesAndNewlines) }
            }
            .labelStyle(.titleOnly)
            .buttonBorderShape(.capsule)
            .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 50)
        .card()
    }
}
