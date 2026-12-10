import SwiftUI
import AVFoundation
import PhotosUI
import CoreImage

/// Shared scan state for the full-screen scanner and the regular-width welcome panel (C6).
@Observable
final class ConnectScanModel {
    struct Scanned: Equatable {
        var raw: String
        var input: ServerAddressInput
        var check: AddressCheck = .checking
    }

    private(set) var scanned: Scanned?
    var name = ""
    var toast: String?
    var connecting = false
    var error: String?
    /// Payloads already found not to be Xum, so the camera does not probe them again each frame.
    private var rejected: Set<String> = []
    private var toastTask: Task<Void, Never>?

    /// The first payload that is an http(s) address wins; later codes are ignored until Scan Again.
    func handleCode(_ raw: String) {
        guard scanned == nil, !rejected.contains(raw) else { return }
        let lower = raw.lowercased()
        guard lower.hasPrefix("http://") || lower.hasPrefix("https://"), let input = ServerAddressInput.parse(raw) else {
            reject(raw, "Not a Xum code")
            return
        }
        scanned = Scanned(raw: raw, input: input)
        name = input.suggestedName
        error = nil
        Task {
            let check = await ServerProbe.inspect(input, allowPlainHTTP: false, transport: APIClient.probeTransport)
            guard scanned?.raw == raw else { return }
            switch check {
            case .found: scanned?.check = check
            default:
                scanned = nil
                reject(raw, "Not a Xum code")
            }
        }
    }

    func showToast(_ text: String) {
        toast = text
        toastTask?.cancel()
        toastTask = Task {
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { toast = nil }
        }
    }

    private func reject(_ raw: String, _ text: String) {
        rejected.insert(raw)
        showToast(text)
    }

    func scanAgain() {
        scanned = nil
        error = nil
        rejected = []
    }

    /// A link whose token the server accepted over a protected transport is saved at once;
    /// anything else continues on Add Server with the address filled (docs/01 §7.3).
    func connect(model: AppModel, onAddress: (String) -> Void) -> Bool {
        guard let scanned, case .found(let found) = scanned.check else { return false }
        guard let token = scanned.input.token, found.tokenAccepted == true else {
            onAddress(scanned.raw)
            return true
        }
        let address = ServerAddress(url: found.url, source: .user)
        if let e = model.finishAdd(address: address, name: name, version: found.version, credential: .token(token)) {
            error = e.localizedDescription
            return false
        }
        return true
    }
}

/// AVCaptureSession wrapper. `nonisolated`: the session is configured and run on its own queue;
/// findings are forwarded to the given MainActor callbacks.
nonisolated final class QRCamera: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
    let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "xum.qr-camera")
    private let output = AVCaptureMetadataOutput()
    private var started = false
    /// Inputs and outputs stay in the session across stop and start: adding them again fails.
    private var configured = false
    var onCode: (@MainActor (String) -> Void)?
    var onUnavailable: (@MainActor () -> Void)?

    func start() {
        sessionQueue.async {
            guard !self.started else { return }
            self.started = true
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized:
                self.configure()
            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .video) { granted in
                    if granted {
                        // The scanner may have left while the prompt was up.
                        self.sessionQueue.async { if self.started { self.configure() } }
                    } else {
                        Task { @MainActor in self.onUnavailable?() }
                    }
                }
            default:
                Task { @MainActor in self.onUnavailable?() }
            }
        }
    }

    func stop() {
        sessionQueue.async {
            if self.session.isRunning { self.session.stopRunning() }
            self.started = false
        }
    }

    func setTorch(_ on: Bool) {
        sessionQueue.async {
            guard let device = AVCaptureDevice.default(for: .video), device.hasTorch else { return }
            try? device.lockForConfiguration()
            device.torchMode = on ? .on : .off
            device.unlockForConfiguration()
        }
    }

    private func configure() {
        guard !configured else {
            session.startRunning()
            return
        }
        session.beginConfiguration()
        session.sessionPreset = .hd1920x1080
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input), session.canAddOutput(output) else {
            session.commitConfiguration()
            Task { @MainActor in self.onUnavailable?() }
            return
        }
        session.addInput(input)
        session.addOutput(output)
        output.metadataObjectTypes = [.qr]
        output.setMetadataObjectsDelegate(self, queue: sessionQueue)
        session.commitConfiguration()
        configured = true
        session.startRunning()
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard let code = metadataObjects.compactMap({ $0 as? AVMetadataMachineReadableCodeObject })
            .first(where: { $0.type == .qr })?.stringValue else { return }
        Task { @MainActor in self.onCode?(code) }
    }
}

/// Aspect-fill camera preview layer.
final class PreviewUIView: UIView {
    private let videoLayer = AVCaptureVideoPreviewLayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        videoLayer.videoGravity = .resizeAspectFill
        layer.addSublayer(videoLayer)
    }

    required init?(coder: NSCoder) { nil }

    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        videoLayer.frame = bounds
        CATransaction.commit()
    }
}

struct CameraPreviewView: UIViewRepresentable {
    let session: AVCaptureSession

    func makeUIView(context: Context) -> PreviewUIView {
        let v = PreviewUIView()
        if let l = v.layer.sublayers?.first as? AVCaptureVideoPreviewLayer { l.session = session }
        return v
    }

    func updateUIView(_ uiView: PreviewUIView, context: Context) {}
}

/// Four L-shaped corner strokes around the scan target.
private struct ScanBrackets: View {
    var size: CGFloat = 240
    var body: some View {
        ScanBracketShape()
            .stroke(Color.white, style: StrokeStyle(lineWidth: 5, lineCap: .round))
            .frame(width: size, height: size)
    }
}

nonisolated struct ScanBracketShape: Shape {
    func path(in rect: CGRect) -> Path {
        let r = rect.width * 0.115
        let arm = rect.width * 0.24
        var p = Path()
        // Drawn per corner: arm in, quarter arc, arm out.
        // Top left
        p.move(to: CGPoint(x: rect.minX, y: rect.minY + arm))
        p.addLine(to: CGPoint(x: rect.minX, y: rect.minY + r))
        p.addArc(center: CGPoint(x: rect.minX + r, y: rect.minY + r), radius: r, startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
        p.addLine(to: CGPoint(x: rect.minX + arm, y: rect.minY))
        // Top right
        p.move(to: CGPoint(x: rect.maxX - arm, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX - r, y: rect.minY))
        p.addArc(center: CGPoint(x: rect.maxX - r, y: rect.minY + r), radius: r, startAngle: .degrees(270), endAngle: .degrees(0), clockwise: false)
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.minY + arm))
        // Bottom right
        p.move(to: CGPoint(x: rect.maxX, y: rect.maxY - arm))
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - r))
        p.addArc(center: CGPoint(x: rect.maxX - r, y: rect.maxY - r), radius: r, startAngle: .degrees(0), endAngle: .degrees(90), clockwise: false)
        p.addLine(to: CGPoint(x: rect.maxX - arm, y: rect.maxY))
        // Bottom left
        p.move(to: CGPoint(x: rect.minX + arm, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.minX + r, y: rect.maxY))
        p.addArc(center: CGPoint(x: rect.minX + r, y: rect.maxY - r), radius: r, startAngle: .degrees(90), endAngle: .degrees(180), clockwise: false)
        p.addLine(to: CGPoint(x: rect.minX, y: rect.maxY - arm))
        return p
    }
}

/// Glass card shown over the viewfinder once a code parses: address, transport, the token
/// check, an editable Name, Scan Again and Connect.
struct ScanResultCard: View {
    @Environment(AppModel.self) private var model
    @Bindable var flow: ConnectScanModel
    let scanned: ConnectScanModel.Scanned
    let onAddress: (String) -> Void
    let onSaved: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                IconTile(systemImage: "server.rack", size: 44)
                VStack(alignment: .leading, spacing: 2) {
                    Text(ServerAddress.label(scanned.input.candidates[0]))
                        .textStyle(.code, size: 14)
                        .foregroundStyle(XumColor.contentPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text(detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                Spacer(minLength: 0)
            }
            HStack {
                Text("Name").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                TextField("Name", text: $flow.name).multilineTextAlignment(.trailing)
            }
            if let error = flow.error {
                Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
            }
            HStack(spacing: 10) {
                Button("Scan Again") { flow.scanAgain() }
                    .secondaryActionStyle(controlSize: .large)
                Button {
                    if flow.connect(model: model, onAddress: onAddress) { onSaved() }
                } label: {
                    Text("Connect").frame(maxWidth: .infinity)
                }
                .primaryActionStyle(controlSize: .large)
                .disabled(!scanned.check.isFound || flow.name.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(16)
        .glassRect(32)
    }

    /// "HTTPS · token accepted · 61 ms".
    private var detail: String {
        guard case .found(let found) = scanned.check else { return "Checking…" }
        var parts = [found.url.scheme == "https" ? "HTTPS" : (ServerAddress.isProtected(found.url) ? "HTTP · this device" : "HTTP, not encrypted")]
        switch (scanned.input.token, found.tokenAccepted, found.offer) {
        case (_, _, .notRequired): parts.append("no sign-in required")
        case (.some, true?, _): parts.append("token accepted")
        case (.some, false?, _): parts.append("token rejected")
        default: parts.append("sign in next")
        }
        parts.append("\(found.latencyMs) ms")
        return parts.joined(separator: " · ")
    }
}

enum ScannerChrome { case fullscreen, embedded }

/// Camera viewfinder with brackets, torch and the scanned-link card. `fullscreen` adds the
/// wordmark capsule, close button and bottom explainer panel; `embedded` is the regular-width
/// welcome screen's right-hand live camera panel.
struct ScannerCore: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var chrome: ScannerChrome
    var flow: ConnectScanModel
    /// An address to continue with on Add Server.
    var onAddress: (String) -> Void
    /// The server was saved from the scan.
    var onSaved: () -> Void = {}

    @State private var camera = QRCamera()
    @State private var torchOn = false
    @State private var unavailable = false
    @State private var photoItem: PhotosPickerItem?

    var body: some View {
        ZStack {
            Color.black
            if !unavailable {
                CameraPreviewView(session: camera.session).accessibilityLabel("Live camera preview")
            }
            if unavailable {
                VStack(spacing: 10) {
                    Image(systemName: "camera.badge.ellipsis").font(.system(size: 30, weight: .light))
                    Text("Camera unavailable").textStyle(.rowTitle, size: 15)
                    Button("Open Settings") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                    }
                    .secondaryActionStyle()
                }
                .foregroundStyle(Color.white.opacity(0.7))
            }
            ScanBrackets().allowsHitTesting(false)
            if let toast = flow.toast {
                Text(toast)
                    .textStyle(.callout)
                    .foregroundStyle(Color.white)
                    .padding(.horizontal, 16)
                    .frame(height: 40)
                    .background(Color.black.opacity(0.6), in: Capsule())
                    .frame(maxHeight: .infinity, alignment: .top)
                    .padding(.top, chrome == .fullscreen ? 120 : 64)
                    .transition(.opacity)
                    .accessibilityAddTraits(.updatesFrequently)
            }
            if let scanned = flow.scanned {
                ScanResultCard(flow: flow, scanned: scanned, onAddress: onAddress, onSaved: onSaved)
                    .padding(.horizontal, chrome == .fullscreen ? 16 : 14)
                    .frame(maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, chrome == .fullscreen ? 264 : 96)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            chromeOverlay
        }
        .clipShape(RoundedRectangle(cornerRadius: chrome == .embedded ? 28 : 0))
        .animation(.spring(duration: 0.35), value: flow.scanned)
        .animation(.easeOut(duration: 0.2), value: flow.toast)
        .onAppear(perform: startCamera)
        .onDisappear {
            camera.setTorch(false)
            camera.stop()
        }
        .onChange(of: torchOn) { _, on in camera.setTorch(on) }
        .onChange(of: photoItem) { _, item in
            Task { await detectPhoto(item) }
        }
    }

    private func startCamera() {
        unavailable = AVCaptureDevice.default(for: .video) == nil
        camera.onCode = { flow.handleCode($0) }
        camera.onUnavailable = { unavailable = true }
        camera.start()
    }

    /// Detects a QR code in the picked screenshot with CoreImage.
    private func detectPhoto(_ item: PhotosPickerItem?) async {
        guard let item else { return }
        guard let data = try? await item.loadTransferable(type: Data.self),
              let image = UIImage(data: data), let ci = CIImage(image: image),
              let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: nil,
                                       options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]) else { return }
        let codes = detector.features(in: ci).compactMap { ($0 as? CIQRCodeFeature)?.messageString }
        guard let code = codes.first else {
            flow.showToast("No code found in that photo")
            return
        }
        flow.handleCode(code)
    }

    @ViewBuilder
    private var chromeOverlay: some View {
        switch chrome {
        case .fullscreen:
            VStack(spacing: 0) {
                HStack(spacing: 12) {
                    HStack(spacing: 8) {
                        Wordmark(size: 19)
                        Spacer(minLength: 8)
                        Button { dismiss() } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 14, weight: .semibold))
                                .frame(width: 32, height: 32)
                                .background(XumColor.surfaceSecondary, in: Circle())
                        }
                        .accessibilityLabel("Close scanner")
                    }
                    .padding(.leading, 16)
                    .padding(.trailing, 6)
                    .frame(height: 44)
                    .glassCapsule()
                    Spacer()
                    torchButton
                }
                .padding(.horizontal, 20)
                .padding(.top, 8)
                Spacer()
                bottomPanel
                    .padding(.horizontal, 14)
                    .padding(.bottom, 14)
            }
        case .embedded:
            VStack {
                HStack {
                    Text("Scan a server's QR code")
                        .textStyle(.label)
                        .foregroundStyle(Color.white.opacity(0.8))
                    Spacer()
                    torchButton
                }
                Spacer()
            }
            .padding(20)
        }
    }

    private var torchButton: some View {
        Button { torchOn.toggle() } label: {
            Image(systemName: torchOn ? "flashlight.on.fill" : "flashlight.off.fill")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(Color.white)
                .frame(width: 44, height: 44)
        }
        .glassCircle()
        .accessibilityLabel(torchOn ? "Turn torch off" : "Turn torch on")
        .opacity(unavailable ? 0 : 1)
        .disabled(unavailable)
    }

    private var bottomPanel: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text("Scan a server's QR code")
                    .textStyle(.heading)
                    .foregroundStyle(XumColor.contentPrimary)
                Text("Xum shows one under Add on Another Device. A link from `xum server` also works as a QR code.")
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentSecondary)
            }
            Spacer(minLength: 0)
            PhotosPicker(selection: $photoItem, matching: .images) {
                Image(systemName: "photo")
                    .font(.system(size: 18))
            }
            .secondaryActionStyle(controlSize: .large)
            .buttonBorderShape(.circle)
            .accessibilityLabel("Scan a code from a photo")
        }
        .padding(EdgeInsets(top: 24, leading: 22, bottom: 24, trailing: 22))
        .glassRect(42)
    }
}

/// C6: full-screen camera for a server's QR code.
struct ScannerView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var flow = ConnectScanModel()
    var onAddress: (String) -> Void

    var body: some View {
        ScannerCore(chrome: .fullscreen, flow: flow, onAddress: { raw in
            dismiss()
            onAddress(raw)
        }, onSaved: { dismiss() })
        .ignoresSafeArea()
    }
}
