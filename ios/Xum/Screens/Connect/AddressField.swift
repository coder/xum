import SwiftUI

/// The address field's live check (docs/01 §4): parse as the user types, then probe the
/// candidates once the text settles. Nothing is saved here.
@Observable
final class AddressChecker {
    var text = "" { didSet { if text != oldValue { changed() } } }
    /// The user's consent to send a sign-in over plain HTTP to this address, and only to it.
    var allowPlainHTTP: Bool {
        get { consented != nil && consented == input?.candidates }
        set {
            guard newValue != allowPlainHTTP else { return }
            consented = newValue ? input?.candidates : nil
            if input?.token != nil { changed() }
        }
    }
    /// The endpoints the consent was given for: editing the text to another scheme, host, port
    /// or path drops it, so a second address is never saved as approved.
    private var consented: [URL]?
    private(set) var check: AddressCheck = .idle
    private(set) var input: ServerAddressInput?
    /// What `check` was probed with. A result stays on screen while the next one runs, but only
    /// the current text's result may be continued with.
    private var checked: (input: ServerAddressInput, allowPlainHTTP: Bool)?
    private var task: Task<Void, Never>?
    private let transport: HTTPTransport

    init(text: String = "", transport: HTTPTransport = APIClient.probeTransport) {
        self.transport = transport
        self.text = text
        changed()
    }

    var found: FoundServer? { if case .found(let f) = check { f } else { nil } }

    var needsPlainHTTPConsent: Bool {
        guard let found else { return false }
        return !ServerAddress.isProtected(found.url)
    }

    var canContinue: Bool {
        // The consent changes the check only when a token is sent (see allowPlainHTTP).
        guard found != nil, let checked, checked.input == input,
              input?.token == nil || checked.allowPlainHTTP == allowPlainHTTP else { return false }
        return !needsPlainHTTPConsent || allowPlainHTTP
    }

    func recheck() { changed() }

    private func changed() {
        task?.cancel()
        let raw = text
        input = ServerAddressInput.parse(raw)
        if consented != input?.candidates { consented = nil }
        guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            check = .idle
            return
        }
        let parsed = input
        let allow = allowPlainHTTP
        let transport = transport
        task = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled, let self else { return }
            guard let parsed else {
                check = .notAnAddress
                return
            }
            if !check.isFound { check = .checking }
            let result = await ServerProbe.inspect(parsed, allowPlainHTTP: allow, transport: transport)
            guard !Task.isCancelled else { return }
            check = result
            checked = (parsed, allow)
        }
    }
}

extension AddressCheck {
    var isFound: Bool { if case .found = self { true } else { false } }
}

/// Address text field with Paste and Clear. The clipboard is read only on the Paste tap.
struct AddressField: View {
    @Bindable var checker: AddressChecker
    var placeholder = "devbox.example.net:3000"
    var onSubmit: () -> Void = {}

    var body: some View {
        HStack(spacing: 8) {
            TextField(placeholder, text: $checker.text)
                .font(.geistMono(15))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .textContentType(.URL)
                .submitLabel(.continue)
                .onSubmit(onSubmit)
                .accessibilityLabel("Server address")
            if !checker.text.isEmpty {
                Button { checker.text = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(XumColor.contentSecondary)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Clear address")
            }
            PasteButton(payloadType: String.self) { strings in
                if let s = strings.first { checker.text = s.trimmingCharacters(in: .whitespacesAndNewlines) }
            }
            .labelStyle(.titleOnly)
            .buttonBorderShape(.capsule)
            .controlSize(.small)
        }
    }
}

/// The line under the field: the inference hint, Checking…, or what went wrong.
struct AddressHelp: View {
    let checker: AddressChecker
    var idleText = "Without https:// in front, the app tries HTTPS first, then HTTP."

    var body: some View {
        switch checker.check {
        case .checking:
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("Checking…")
            }
        case .notAnAddress, .noAnswer, .notXum:
            Text(checker.check.message ?? "").foregroundStyle(XumColor.destructive)
        case .idle, .found:
            Text(idleText)
        }
    }
}

/// C2's plain HTTP card and switch (docs/01 §4).
struct PlainHTTPConsent: View {
    @Bindable var checker: AddressChecker

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: 6) {
                Label("This server answers over HTTP only", systemImage: "lock.open")
                    .textStyle(.rowTitle)
                    .foregroundStyle(XumColor.warning)
                Text("Anyone on the network path can read what you send, including your sign-in, and use it to run commands on the server.")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
            }
            .padding(.vertical, 4)
            Toggle("Connect over plain HTTP", isOn: $checker.allowPlainHTTP)
        } footer: {
            Text("Your choice is saved with the server and shown on its page.")
        }
    }
}
