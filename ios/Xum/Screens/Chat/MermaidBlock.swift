import SwiftUI
import WebKit

/// A closed ```` ```mermaid ```` fence as the web draws it (Mermaid.tsx), with the same renderer.
/// The source shows until the diagram is drawn, and stays when it cannot be.
struct MermaidBlock: View {
    let source: String

    /// The size Pele measured; nil until the first drawing.
    @State private var size: CGSize?
    @State private var failed = false
    @State private var width: CGFloat = 0
    @State private var expanded = false
    @Environment(\.self) private var environment

    /// The last size of each diagram, so a transcript row that scrolls back keeps its height.
    private static var sizes: [String: CGSize] = [:]

    init(source: String) {
        self.source = source
        _size = State(initialValue: Self.sizes[source])
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            if size == nil || failed { CodeBlock(code: source) }
            if !failed { diagram }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width - 2 * XumMetrics.space12 } action: { width = $0 }
        .fullScreenCover(isPresented: $expanded) { cover.xumPresentationTheme() }
    }

    /// Stays in place while the source shows: the web view must live to draw the first time.
    private var diagram: some View {
        let shown = size.map { MermaidLayout.displaySize($0, width: width) }
        return VStack(alignment: .trailing, spacing: 0) {
            if shown != nil {
                HStack(spacing: 0) {
                    Button { expanded = true } label: { CodeBlockButtonLabel(icon: "arrow.up.left.and.arrow.down.right") }
                        .buttonStyle(.plain)
                        .padding(5)
                        .accessibilityLabel("Expand diagram")
                    CopyCodeButton(code: source)
                }
            }
            ScrollView(.horizontal, showsIndicators: false) {
                Group {
                    if width > 0 {
                        MermaidWebView(input: input(width: width, zoomable: false), onDraw: drawn)
                    }
                }
                .frame(width: shown?.width ?? 1, height: shown?.height ?? 1)
                .frame(minWidth: max(width, 0))
                .padding(.horizontal, XumMetrics.space12)
            }
            .padding(.bottom, shown == nil ? 0 : XumMetrics.space12)
        }
        .background(RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous).fill(XumColor.surfacePrimary))
        .overlay(RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous).strokeBorder(XumColor.border))
        .opacity(shown == nil ? 0 : 1)
        .allowsHitTesting(shown != nil)
    }

    private var cover: some View {
        NavigationStack {
            GeometryReader { geometry in
                MermaidWebView(input: input(width: geometry.size.width, zoomable: true)) { if $0 == nil { expanded = false } }
            }
            .background(XumColor.surfacePrimary.ignoresSafeArea())
            .navigationTitle("Diagram")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { expanded = false } }
            }
        }
    }

    private func input(width: CGFloat, zoomable: Bool) -> MermaidRenderer.Input {
        .init(source: source, maxWidth: width, style: MermaidLayout.style(environment), zoomable: zoomable)
    }

    private func drawn(_ measured: CGSize?) {
        guard let measured else { return failed = true }
        if Self.sizes.count > 200 { Self.sizes.removeAll() }
        Self.sizes[source] = measured
        size = measured
    }
}

enum MermaidLayout {
    /// Mermaid.tsx NARROW_DIAGRAM_WIDTH: below it Pele may turn a wide layout vertical.
    static let narrowWidth: CGFloat = 640
    private static let maxHeight: CGFloat = 300
    /// A web view's backing store grows with its size, and the text sets the size.
    private static let maxSide: CGFloat = 4000

    /// mermaidDiagramBox.ts diagramPixelSize: full size in a narrow column, where a wide diagram
    /// scrolls sideways, else scaled down to the column and a maximum height.
    static func displaySize(_ measured: CGSize, width: CGFloat) -> CGSize {
        let fit = width < narrowWidth ? 1 : min(1, maxHeight / measured.height, width / measured.width)
        let scale = min(fit, maxSide / max(measured.width, measured.height))
        return CGSize(width: max(1, (measured.width * scale).rounded()), height: max(1, (measured.height * scale).rounded()))
    }

    /// The `--pele-*` variables of `.mermaid-container` (transcript-content.css) in this theme.
    static func style(_ environment: EnvironmentValues) -> String {
        let colors: [(String, Color)] = [
            ("bg", XumColor.surfacePrimary), ("fg", XumColor.contentPrimary), ("muted", XumColor.contentSecondary),
            ("line", XumColor.contentSecondary), ("surface", XumColor.surfaceSecondary), ("surface-alt", XumColor.surfaceTertiary),
            ("border", XumColor.borderSecondary), ("accent", XumColor.contentLink), ("critical", XumColor.destructive),
            ("error", XumColor.destructive), ("series-1", XumColor.gitMergedBright), ("series-2", XumColor.highlightSky),
            ("series-3", XumColor.warning), ("series-4", XumColor.agentExec), ("series-5", XumColor.gitAdded),
            ("series-6", XumColor.destructive), ("series-7", XumColor.contentLink), ("series-8", XumColor.contentSecondary),
        ]
        return colors.map { name, color in
            let c = color.resolve(in: environment)
            let rgb = [c.red, c.green, c.blue].map { String(Int((min(max($0, 0), 1) * 255).rounded())) }
            return "--pele-\(name):rgb(\(rgb.joined(separator: ",")));"
        }.joined() + "--pele-font:\(MermaidRenderer.font);--pele-font-mono:\(MermaidRenderer.monoFont);--pele-radius:6px;"
    }
}

private struct MermaidWebView: UIViewRepresentable {
    let input: MermaidRenderer.Input
    let onDraw: (CGSize?) -> Void

    func makeCoordinator() -> MermaidRenderer { MermaidRenderer(zoomable: input.zoomable) }
    func makeUIView(context: Context) -> WKWebView { context.coordinator.view }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.onDraw = onDraw
        context.coordinator.draw(input)
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: MermaidRenderer) { coordinator.stop() }
}

/// Draws one diagram in a web view.
///
/// SECURITY AUDIT: the diagram is model text. The page runs no JavaScript of its own, so nothing in
/// the drawing can: Pele runs in the app's content world, which the page cannot reach. The policy
/// loads nothing, and only the empty first page may navigate. A diagram that hangs or crashes takes
/// down its own web process, and the block falls back to the source.
@MainActor
final class MermaidRenderer: NSObject, WKNavigationDelegate {
    struct Input: Equatable {
        var source: String
        var maxWidth: CGFloat
        var style: String
        var zoomable: Bool
    }

    static let font = "-apple-system"
    static let monoFont = "ui-monospace"

    let view: WKWebView
    /// The measured size, or nil when the diagram cannot be drawn.
    var onDraw: (CGSize?) -> Void = { _ in }

    private let timeout: Duration
    private let page: String
    private var input: Input?
    private var loaded = false
    private var crashes = 0
    private var deadline: Task<Void, Never>?

    /// node_modules/pele/dist/pele.global.js (iosPele.test.ts keeps the copy in step).
    private static let pele = Bundle.main.url(forResource: "pele.global", withExtension: "js")
        .flatMap { try? String(contentsOf: $0, encoding: .utf8) } ?? ""

    /// Mermaid.tsx peleRenderOptions, without math labels: those need KaTeX.
    private static let script = """
    const { svg, width, height } = pele.render(source, {
      maxWidth, fontFamily, fontFamilyMono, fontSize: 14, directionBreakpoint, responsive: false, links: false, images: false,
    });
    document.documentElement.style.cssText = style;
    document.body.innerHTML = svg;
    return [width, height];
    """

    init(zoomable: Bool, timeout: Duration = .seconds(10)) {
        self.timeout = timeout
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        config.userContentController.addUserScript(
            WKUserScript(source: Self.pele, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient))
        view = WKWebView(frame: .zero, configuration: config)
        let layout = zoomable
            ? "body{display:flex;height:100vh}svg{margin:auto;max-width:100%;max-height:100%}"
            : "svg{display:block;width:100%;height:100%}"
        page = """
        <!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">\
        <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=8">\
        <style>html,body{margin:0;height:100%}\(layout)</style><body></body>
        """
        super.init()
        view.navigationDelegate = self
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        // Inline, the transcript and the block around the view own every touch.
        view.isUserInteractionEnabled = zoomable
        view.loadHTMLString(page, baseURL: nil)
    }

    func draw(_ next: Input) {
        guard next != input else { return }
        input = next
        deadline?.cancel()
        deadline = Task { [weak self, timeout] in
            try? await Task.sleep(for: timeout)
            if !Task.isCancelled { self?.finish(nil) }
        }
        if loaded { run(next) }
    }

    func stop() {
        deadline?.cancel()
        onDraw = { _ in }
    }

    private func run(_ input: Input) {
        let arguments: [String: Any] = [
            "source": input.source, "maxWidth": Double(input.maxWidth), "style": input.style, "fontFamily": Self.font,
            "fontFamilyMono": Self.monoFont, "directionBreakpoint": Double(MermaidLayout.narrowWidth),
        ]
        view.callAsyncJavaScript(Self.script, arguments: arguments, in: nil, in: .defaultClient) { [weak self] result in
            // A newer width or theme is being drawn.
            guard let self, self.input == input, self.loaded else { return }
            let side = (try? result.get()) as? [Double] ?? []
            finish(side.count == 2 && side.allSatisfy { $0.isFinite && $0 > 0 } ? CGSize(width: side[0], height: side[1]) : nil)
        }
    }

    private func finish(_ size: CGSize?) {
        deadline?.cancel()
        onDraw(size)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        if let input { run(input) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        action.navigationType == .other && action.request.url?.absoluteString == "about:blank" ? .allow : .cancel
    }

    /// The system also ends web processes to free memory, so the page is drawn again, but not for
    /// a diagram that keeps crashing it.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loaded = false
        crashes += 1
        if crashes > 2 { finish(nil) } else { view.loadHTMLString(page, baseURL: nil) }
    }
}
