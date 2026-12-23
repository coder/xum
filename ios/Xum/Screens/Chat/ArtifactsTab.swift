import PDFKit
import SwiftUI
import UIKit
import WebKit

struct ArtifactsTab: View {
    let store: ArtifactStore
    let onOpen: (ArtifactEntry) -> Void

    var body: some View {
        VStack(spacing: 0) {
            // The web picker's groups: pinned checkout files, the artifacts, then the shelf.
            if store.loaded, !store.pinnedFiles.isEmpty {
                InfoSection(title: "Pinned files") { rows(store.pinnedFiles) }
            }
            if !store.loaded {
                ProgressView().frame(maxWidth: .infinity).padding(40)
            } else if let reason = store.unavailable {
                EmptyNote(icon: "doc.richtext", text: reason)
            } else if store.entries.isEmpty {
                EmptyNote(icon: "doc.richtext", text: "No artifacts yet. Files the agent writes to $XUM_SCRATCH_DIR/artifacts show up here.")
            } else {
                InfoSection(title: "\(store.entries.count) \(store.entries.count == 1 ? "file" : "files")") { rows(store.entries) }
            }
            if store.loaded, !store.shelfEntries.isEmpty {
                InfoSection(title: "Shelf") { rows(store.shelfEntries) }
            }
        }
        // The agent may write more while the panel is open (desktop polls every 3 s too).
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                if Task.isCancelled { break }
                await store.load()
            }
        }
    }

    private func rows(_ entries: [ArtifactEntry]) -> some View {
        ForEach(Array(entries.enumerated()), id: \.element.id) { i, entry in
            if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 52) }
            Button { onOpen(entry) } label: { ArtifactRow(entry: entry) }
                .buttonStyle(.plain)
        }
    }
}

private struct ArtifactRow: View {
    let entry: ArtifactEntry

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: ArtifactKind.icon(entry.kind))
                .font(.system(size: 15))
                .foregroundStyle(XumColor.contentPrimary)
                .frame(width: 26)
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.filename).textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                Text(subtitle).textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(XumColor.contentSecondary)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 52)
        .contentShape(Rectangle())
    }

    private var subtitle: String {
        let when = entry.modified?.formatted(.relative(presentation: .named))
        if case .shelf(let scope, _, _, let byAgent) = entry.source {
            return [scope, "pinned by \(byAgent ? "agent" : "you")", when].compactMap { $0 }.joined(separator: " · ")
        }
        let dir = (entry.path as NSString).deletingLastPathComponent
        return [dir.isEmpty ? nil : dir, entry.size.map(InfoFormat.bytes) ?? "missing", when].compactMap { $0 }.joined(separator: " · ")
    }
}

enum ArtifactKind {
    static func icon(_ kind: String) -> String {
        switch kind {
        case "markdown": "doc.text"
        case "json": "curlybraces"
        case "image": "photo"
        case "html": "globe"
        case "svg": "scribble.variable"
        case "csv": "tablecells"
        case "mermaid": "point.3.connected.trianglepath.dotted"
        case "diff": "plusminus"
        case "pdf": "doc.richtext"
        case "canvas": "rectangle.on.rectangle"
        default: "doc.plaintext"
        }
    }
}

struct ArtifactMenu: View {
    let store: ArtifactStore
    let entry: ArtifactEntry
    @Binding var fullScreen: Bool
    let onUnpinned: () -> Void
    @State private var shelfError: String?
    @State private var shareItem: ShareItem?
    @State private var preparingShare = false
    @State private var shareError: String?

    /// Share, and the web toolbar's shelf actions: pin a workspace artifact, unpin a shelf copy.
    /// Share cannot be a ShareLink here: a ShareLink inside a Menu presents nothing (iOS 27.2,
    /// #8555), so the row builds the artifact's file and the sheet below presents it.
    var body: some View {
        Menu {
            if preparingShare {
                Button("Cancel Download", systemImage: "xmark") { preparingShare = false }
            } else if store.canShare(entry) {
                Button("Share", systemImage: "square.and.arrow.up") { preparingShare = true }
            }
            Button { fullScreen = true } label: { Label("Full Screen", systemImage: "arrow.up.left.and.arrow.down.right") }
                .disabled(preparingShare)
            switch entry.source {
            case .workspace:
                if store.projectShelfAvailable {
                    Button { shelfAction { try await store.pinToShelf(entry.path, scope: "project") } } label: { Label("Pin to project shelf", systemImage: "pin") }
                }
                Button { shelfAction { try await store.pinToShelf(entry.path, scope: "global") } } label: { Label("Pin to global shelf", systemImage: "pin") }
            case .shelf:
                Button(role: .destructive) {
                    shelfAction {
                        try await store.unpinShelf(entry)
                        onUnpinned()
                    }
                } label: { Label("Unpin from shelf", systemImage: "pin.slash") }
            case .pinned:
                EmptyView()
            }
        } label: {
            if preparingShare { ProgressView().frame(width: 44, height: 44) }
            else { InfoHeaderIcon(icon: "ellipsis") }
        }
        .accessibilityLabel(preparingShare ? "Downloading artifact" : "Artifact actions")
        .task(id: preparingShare) {
            guard preparingShare else { return }
            do {
                shareItem = ShareItem(url: try await store.shareFile(for: entry))
            } catch {
                if !Task.isCancelled, !APIClient.isCancellation(error) { shareError = error.localizedDescription }
            }
            if !Task.isCancelled { preparingShare = false }
        }
        .sheet(item: $shareItem) { item in ShareSheet(url: item.url) }
        .alert("Could not share file", isPresented: Binding(get: { shareError != nil }, set: { if !$0 { shareError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(shareError ?? "")
        }
        .alert("Could not update the shelf", isPresented: Binding(get: { shelfError != nil }, set: { if !$0 { shelfError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(shelfError ?? "")
        }
    }

    private func shelfAction(_ action: @escaping () async throws -> Void) {
        Task {
            do { try await action() } catch { shelfError = error.localizedDescription }
        }
    }

    /// The artifact file a Share tap presents.
    struct ShareItem: Identifiable {
        let url: URL
        var id: String { url.absoluteString }
    }
}

struct ArtifactPreview: View {
    let store: ArtifactStore
    let entry: ArtifactEntry
    /// The Full Screen cover, presented here where the loaded page and its bridge live.
    @Binding var fullScreen: Bool

    @Environment(\.colorScheme) private var colorScheme
    @State private var content: ArtifactContent?
    @State private var error: String?
    /// `window.xum` for this page: workspace HTML artifacts only, as on the web (pinned files
    /// and shelf copies are read-only).
    @State private var interactions: ArtifactInteractions?
    @State private var initialState: JSONValue?
    @State private var showRawJSON = false
    /// The page's one WKWebView, shared with the full-screen cover.
    @State private var webViewBox = ArtifactWebViewBox()
    /// False while the cover hosts the page's WebView; the inline preview shows a placeholder
    /// until it returns.
    @State private var webVisible = true

    private var interactive: Bool { entry.source == .workspace && entry.kind == "html" }

    var body: some View {
        Group {
            previewBody(hostsWebView: webVisible)
        }
        .background(XumColor.surfacePrimary)
        .task { await load() }
        .fullScreenCover(isPresented: $fullScreen, onDismiss: { webVisible = true }) {
            fullScreenCover
        }
        .onChange(of: fullScreen) { _, presented in
            if presented { webVisible = false }
        }
    }

    /// The inline preview and the cover show the same body in every state: loading, error,
    /// or content (for an HTML page, the page's WebView when this host owns it).
    @ViewBuilder private func previewBody(hostsWebView: Bool) -> some View {
        if let error {
            EmptyNote(icon: "exclamationmark.triangle", text: error)
        } else if let content {
            rendered(content, hostsWebView: hostsWebView)
        } else {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    /// "Show the whole plan" for artifacts: the same preview over the whole screen, with a
    /// Done button; for an HTML page it is the very WebView the inline preview hosted.
    private var fullScreenCover: some View {
        NavigationStack {
            previewBody(hostsWebView: true)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(XumColor.surfacePrimary.ignoresSafeArea())
                .navigationTitle(entry.filename)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { fullScreen = false } }
                }
        }
    }

    private func load() async {
        // Loading runs once: a re-run while the page's WebView is alive would replace the
        // interactions its bridge reads, stranding a pending send. A cancelled read (the
        // cover taking the preview offscreen mid-load) is not an error; reappearing retries.
        guard content == nil, error == nil else { return }
        do {
            // The page gets its persisted state before its first script runs.
            async let state = interactive ? store.artifactState(entry.path) : nil
            let read = try await store.read(entry)
            initialState = await state
            if interactive {
                interactions = ArtifactInteractions { [store, path = entry.path] text, data in
                    try await store.sendInteraction(path, text: text, data: data)
                }
            }
            content = read
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }

    private var bridge: ArtifactBridge.Host? {
        guard let interactions else { return nil }
        return ArtifactBridge.Host(initialState: initialState, theme: colorScheme == .dark ? "dark" : "light") { [store, path = entry.path] message in
            switch message {
            case .send(let text, let data): interactions.request(text: text, data: data)
            case .setState(let state): store.setArtifactState(path, state)
            }
        }
    }

    @ViewBuilder private func rendered(_ c: ArtifactContent, hostsWebView: Bool) -> some View {
        switch c {
        case .tooLarge(let size):
            EmptyNote(icon: "doc", text: "\(entry.path) is \(InfoFormat.bytes(size)), too large to preview here.")
        case .binary:
            EmptyNote(icon: "doc", text: "\(entry.path) is a binary file.")
        case .image(let data):
            if entry.kind == "pdf", let doc = PDFDocument(data: data) {
                PDFKitView(document: doc)
            } else if let image = UIImage(data: data) {
                ScrollView([.horizontal, .vertical]) {
                    Image(uiImage: image).resizable().scaledToFit().containerRelativeFrame(.horizontal)
                }
            } else {
                EmptyNote(icon: "photo", text: "This image could not be decoded.")
            }
        case .text(let text):
            switch entry.kind {
            case "markdown":
                ScrollView { AssistantTextView(text: text).padding(16).frame(maxWidth: .infinity, alignment: .leading) }
            case "html", "svg", "canvas":
                // The cover hosts the page's WebView; the inline preview holds a placeholder
                // until the cover is gone, so the page is never mounted twice.
                if hostsWebView {
                    webViewPage(text)
                } else {
                    Color.clear
                }
            case "csv":
                if let table = ArtifactTable.delimited(text, path: entry.path) { DataTableView(table: table) } else { EmptyNote(icon: "tablecells", text: "This file is empty.") }
            case "json":
                if let table = ArtifactTable.json(text), !showRawJSON {
                    DataTableView(table: table).safeAreaInset(edge: .top, spacing: 0) { jsonModePicker }
                } else {
                    ScrollView { mono(JSONValue.parse(Data(text.utf8))?.prettyString ?? text) }
                        .safeAreaInset(edge: .top, spacing: 0) { if ArtifactTable.json(text) != nil { jsonModePicker } }
                }
            case "mermaid":
                ScrollView { MermaidBlock(source: text).padding(16) }
            default:
                ScrollView { mono(text) }
            }
        }
    }

    /// The page's WebView with its send strip, in the inline preview and in the cover alike.
    private func webViewPage(_ text: String) -> some View {
        SandboxedWebView(html: entry.kind == "svg" ? svgPage(text) : text, bridge: bridge, box: webViewBox)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if let interactions, interactions.pending != nil { ArtifactSendStrip(interactions: interactions) }
            }
    }

    /// The web JSON viewer's Table and Raw modes, for a file with the table hint.
    private var jsonModePicker: some View {
        Picker("View", selection: $showRawJSON) {
            Text("Table").tag(false)
            Text("Raw").tag(true)
        }
        .pickerStyle(.segmented)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(XumColor.surfacePrimary)
    }

    private func mono(_ text: String) -> some View {
        ScrollView(.horizontal) {
            Text(text).font(.geistMono(12.5)).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled).padding(16)
        }
    }

    private func svgPage(_ svg: String) -> String {
        "<!doctype html><meta name=viewport content='width=device-width'><style>body{margin:0;display:flex;justify-content:center}svg{max-width:100%;height:auto}</style>" + svg
    }
}

/// The web's DataTable: plain cells, with a note when rows or columns were cut.
private struct DataTableView: View {
    let table: ArtifactTable

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                if table.totalRows > table.rows.count {
                    note("Showing first \(table.rows.count) of \(table.totalRows) rows")
                }
                if table.totalColumns > ArtifactTable.maxColumns {
                    note("Showing first \(ArtifactTable.maxColumns) of \(table.totalColumns) columns")
                }
                MarkdownTableView(table: table.markdown, plainCells: true).font(.system(size: 13))
            }
            .padding(16)
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary).monospacedDigit()
    }
}

/// The web's ArtifactSendStrip: the message a page asked to send, outside the page so its
/// script cannot tap Send. Send arms after `ArtifactInteractions.armDelay`.
private struct ArtifactSendStrip: View {
    let interactions: ArtifactInteractions

    var body: some View {
        if let pending = interactions.pending {
            VStack(alignment: .leading, spacing: 8) {
                Text("The artifact wants to send this message:").textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary)
                ScrollView {
                    Text(pending.text).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 96)
                .fixedSize(horizontal: false, vertical: true)
                if let data = pending.data {
                    Text(Self.compact(data)).font(.geistMono(11)).foregroundStyle(XumColor.contentSecondary).lineLimit(3)
                }
                if let error = interactions.error {
                    Text(error).textStyle(.caption, size: 12).foregroundStyle(XumColor.destructive)
                }
                HStack(spacing: 8) {
                    Spacer()
                    Button("Dismiss") { interactions.dismiss() }
                        .buttonStyle(OutlineActionButtonStyle(border: XumColor.border, minHeight: 36))
                        .disabled(interactions.sending)
                    Button { Task { await interactions.confirm() } } label: { Label("Send", systemImage: "paperplane") }
                        .buttonStyle(PrimaryActionButtonStyle())
                        .disabled(!interactions.armed || interactions.sending)
                }
            }
            .padding(12)
            .background(XumColor.surfaceSecondary)
            .overlay(alignment: .top) { Divider().overlay(XumColor.border) }
            .task(id: pending.id) {
                try? await Task.sleep(for: ArtifactInteractions.armDelay)
                if !Task.isCancelled { interactions.arm(pending.id) }
            }
        }
    }

    private static func compact(_ value: JSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }
}

private struct PDFKitView: UIViewRepresentable {
    let document: PDFDocument
    func makeUIView(context: Context) -> PDFView {
        let v = PDFView()
        v.autoScales = true
        v.document = document
        return v
    }
    func updateUIView(_ v: PDFView, context: Context) {}
}

/// HTML/SVG artifacts are agent-written, so they render with no network access (every http(s)
/// load is blocked by a content rule, as the desktop's CSP does) and cannot navigate away.
struct SandboxedWebView: UIViewRepresentable {
    let html: String
    /// `window.xum` (ArtifactBridge); nil leaves the page without it.
    var bridge: ArtifactBridge.Host?
    /// The artifact preview's holder: re-adopts the same WKWebView instead of loading a fresh
    /// page, so the inline preview and the full-screen cover keep one page running.
    var box: ArtifactWebViewBox?

    private static let blockNetwork = #"[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}},{"trigger":{"url-filter":"^wss?://"},"action":{"type":"block"}}]"#

    /// SECURITY AUDIT: content rules do not cover WebRTC, whose ICE traffic (STUN/TURN) can reach
    /// any host, so every RTC global is deleted before any artifact script runs, in every frame
    /// (WebKit runs it in a script-made about:blank frame too; ArtifactSandboxTests checks both),
    /// as the desktop artifact bridge does. `frame-src`/`child-src 'none'` matches the desktop's
    /// frame policy as a second layer; CSP policies intersect, so the artifact cannot loosen it.
    static let noWebRTC = """
    (() => { for (const k of Object.getOwnPropertyNames(window)) { if (/^(webkit)?RTC/.test(k)) { try { delete window[k]; } catch (e) {} } } })();
    """
    static let noFramesPolicy = #"<meta http-equiv="Content-Security-Policy" content="frame-src 'none'; child-src 'none'">"#

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let view = box?.acquire { Self.load(html, delegate: context.coordinator, bridge: bridge) }
            ?? Self.load(html, delegate: context.coordinator, bridge: bridge)
        view.navigationDelegate = context.coordinator
        return view
    }

    /// Builds the locked-down view and loads `html` once the network rule is in place.
    static func load(_ html: String, delegate: WKNavigationDelegate, bridge: ArtifactBridge.Host? = nil) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addUserScript(WKUserScript(source: noWebRTC, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        if let bridge {
            config.userContentController.addUserScript(WKUserScript(source: ArtifactBridge.script(state: bridge.initialState, theme: bridge.theme),
                                                                    injectionTime: .atDocumentStart, forMainFrameOnly: true))
            config.userContentController.add(BridgeHandler(bridge), name: ArtifactBridge.handlerName)
        }
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = delegate
        view.isOpaque = false
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "xum-artifact-offline", encodedContentRuleList: blockNetwork) { list, _ in
            // Never load the page without the rule: an error leaves the view empty.
            guard let list else { return }
            config.userContentController.add(list)
            view.loadHTMLString(withPolicy(html), baseURL: nil)
        }
        return view
    }

    /// The policy goes after a doctype, never before it: text ahead of the doctype would put the
    /// page in quirks mode.
    static func withPolicy(_ html: String) -> String {
        let lead = html.prefix(while: \.isWhitespace)
        let rest = html.dropFirst(lead.count)
        guard rest.lowercased().hasPrefix("<!doctype"), let end = rest.firstIndex(of: ">") else { return noFramesPolicy + html }
        return String(rest[...end]) + noFramesPolicy + String(rest[rest.index(after: end)...])
    }

    func updateUIView(_ v: WKWebView, context: Context) {}

    /// SECURITY AUDIT: the handler is reachable from every frame of the page, so only the main
    /// frame's posts count (the desktop accepts only the document it built); every send still
    /// waits for the user's tap (ArtifactInteractions).
    private final class BridgeHandler: NSObject, WKScriptMessageHandler {
        let host: ArtifactBridge.Host
        /// The page can post to the handler directly, past the shim's throttle, so the rate is
        /// enforced here, before any parsing, malformed posts included (the web's frameDocumentChannel).
        private var limiter = ArtifactBridge.RateLimiter()
        init(_ host: ArtifactBridge.Host) { self.host = host }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, limiter.allow(), let parsed = ArtifactBridge.message(message.body) else { return }
            host.onMessage(parsed)
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            action.navigationType == .other ? .allow : .cancel
        }
    }
}

/// One WKWebView per artifact page, held across the inline preview and the full-screen cover:
/// the next host re-adopts the held view, so the page never reloads and keeps its state,
/// scroll, sandbox rules and bridge. Only one host owns it at a time.
@MainActor
final class ArtifactWebViewBox {
    private var view: WKWebView?

    /// The held view, re-adopted for the calling host (or built once, through `build`).
    func acquire(build: () -> WKWebView) -> WKWebView {
        if let view {
            view.removeFromSuperview()
            return view
        }
        let view = build()
        self.view = view
        return view
    }
}
