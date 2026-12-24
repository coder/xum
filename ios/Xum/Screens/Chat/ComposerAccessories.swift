import CryptoKit
import ImageIO
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Slash menu

/// The web's slash suggestion list above the composer: one flat list, commands first.
struct SlashMenu: View {
    let suggestions: [SlashSuggestion]
    /// The room above the composer: the list scrolls inside it rather than moving the composer.
    var maxHeight: CGFloat
    var onPick: (SlashSuggestion) -> Void

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(suggestions) { s in
                    Button { onPick(s) } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(s.display)
                                .textStyle(.code, size: 14)
                                .foregroundStyle(s.available ? XumColor.contentPrimary : XumColor.contentSecondary)
                            Text(s.description)
                                .textStyle(.caption)
                                .foregroundStyle(XumColor.contentSecondary)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!s.available)
                    .accessibilityLabel(s.display)
                    .accessibilityHint(s.description)
                }
            }
            .padding(.vertical, 6)
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: maxHeight)
        .fixedSize(horizontal: false, vertical: true)
        // Glass does not clip: without this, rows past the card's edge draw over the composer.
        .clipShape(.rect(cornerRadius: 20))
        // Glass on the menu itself took every tap meant for the composer under its overlay (Send,
        // the field, the chips) while the field had focus; as a background it takes none.
        .background { Color.clear.glassRect(20).allowsHitTesting(false) }
    }
}

private struct ComposerSuggestions<MenuContent: View>: ViewModifier {
    let focused: Bool
    let text: String
    @ViewBuilder let menu: () -> MenuContent
    @State private var dismissed = false

    func body(content: Content) -> some View {
        content
            .onChange(of: text) { dismissed = false }
            .onChange(of: focused) { if !focused { dismissed = true } }
            .overlay(alignment: .top) {
                ZStack {
                    if focused && !dismissed { menu() }
                }
                .alignmentGuide(.top) { $0[.bottom] + ComposerBottomPadding.gap }
            }
    }
}

extension View {
    func menuAbove(focused: Bool, text: String, @ViewBuilder _ menu: @escaping () -> some View) -> some View {
        modifier(ComposerSuggestions(focused: focused, text: text, menu: menu))
    }
}

// MARK: - Composer attachments

struct ComposerRemoveButton: View {
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(XumColor.contentPrimary)
                .frame(width: 20, height: 20)
                .background(XumColor.surfaceQuaternary, in: Circle())
                .frame(width: XumMetrics.touchTarget, height: XumMetrics.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// The composer's attachments: thumbnails for images, name chips for the rest, each with a
/// remove button, plus a spinner while files are processed.
struct ComposerAttachmentStrip: View {
    let attachments: [DraftAttachment]
    var processing: Int
    var onRemove: (String) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { a in
                    HStack(spacing: 0) {
                        if let part = a.filePart, a.isImage {
                            ImageThumbnail(part: part, size: 56)
                        } else {
                            HStack(spacing: 6) {
                                Image(systemName: a.mediaType == AttachmentRules.pdfMediaType ? "doc.richtext" : "doc")
                                    .foregroundStyle(XumColor.contentSecondary)
                                Text(a.filename ?? "File")
                                    .textStyle(.caption)
                                    .foregroundStyle(XumColor.contentPrimary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            .padding(.horizontal, 10)
                            .frame(maxWidth: 180, minHeight: 56)
                            .background(XumColor.surfaceTertiary, in: RoundedRectangle(cornerRadius: XumMetrics.tileRadius))
                        }
                        ComposerRemoveButton(label: "Remove \(a.filename ?? "attachment")") { onRemove(a.id) }
                    }
                }
                if processing > 0 {
                    ProgressView()
                        .frame(width: 56, height: 56)
                        .background(XumColor.surfaceTertiary, in: RoundedRectangle(cornerRadius: XumMetrics.tileRadius))
                        .accessibilityLabel("Processing attachment")
                }
            }
            .padding(.top, 2)
        }
    }
}

// MARK: - Images

/// Decodes `data:` image URLs off the main thread, scaled to the size they are shown at.
@MainActor
enum DataImageCache {
    private static let cache = NSCache<NSString, UIImage>()

    static func image(_ part: FilePart, maxPixel: Int) async -> UIImage? {
        await image(part.url, maxPixel: maxPixel)
    }

    static func image(_ url: String, maxPixel: Int) async -> UIImage? {
        // The whole content's digest: a key from the length and the tail let two images share
        // pixels. Hashed off the main thread, once per load (a view's task), not per render.
        let key = "\(await Task.detached(priority: .userInitiated) { digest(url) }.value)|\(maxPixel)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let image = await Task.detached(priority: .userInitiated) { () -> UIImage? in
            guard let data = FilePart(url: url, mediaType: "", filename: nil).data ?? Self.percentDecoded(url),
                  let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
            let opts: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                         kCGImageSourceThumbnailMaxPixelSize: maxPixel]
            if let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary) { return UIImage(cgImage: cg) }
            return UIImage(data: data)
        }.value
        if let image { cache.setObject(image, forKey: key) }
        return image
    }

    /// SHA-256 of a data URL, as hex.
    nonisolated static func digest(_ url: String) -> String {
        SHA256.hash(data: Data(url.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// A non-base64 `data:` URL (the web's SVG attachments).
    nonisolated private static func percentDecoded(_ url: String) -> Data? {
        guard url.hasPrefix("data:"), let comma = url.firstIndex(of: ",") else { return nil }
        return url[url.index(after: comma)...].removingPercentEncoding.map { Data($0.utf8) }
    }
}

struct ImageThumbnail: View {
    let part: FilePart
    var size: CGFloat

    @State private var image: UIImage?
    @Environment(\.displayScale) private var scale

    var body: some View {
        ZStack {
            XumColor.surfaceTertiary
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Image(systemName: "photo").foregroundStyle(XumColor.contentSecondary)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: XumMetrics.tileRadius))
        .task(id: part.url) { image = await DataImageCache.image(part, maxPixel: Int(size * scale * 2)) }
        .accessibilityLabel(part.filename ?? "Image")
    }
}

extension EnvironmentValues {
    /// Loads the attachments of the tool calls whose payloads the transcript came without.
    @Entry var trimmedToolStore: ChatStore?
}

/// Stands where an image goes until its bytes, which the transcript came without, are here. It
/// loads once it is on screen; a tap tries again after a failure.
struct TrimmedPartLoader: View {
    var size: CGFloat
    let load: @MainActor () async -> Bool

    @State private var attempt = 0
    @State private var failed = false

    var body: some View {
        Button { attempt += 1 } label: {
            ZStack {
                XumColor.surfaceTertiary
                if failed { Image(systemName: "arrow.clockwise").foregroundStyle(XumColor.contentSecondary) } else { ProgressView() }
            }
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: XumMetrics.tileRadius))
        }
        .buttonStyle(.plain)
        .disabled(!failed)
        .accessibilityLabel(failed ? "Attachment not loaded. Try again" : "Loading attachment")
        .task(id: attempt) {
            failed = false
            let loaded = await load()
            if !Task.isCancelled { failed = !loaded }
        }
    }
}

/// Image file parts in a row; tapping one opens it full screen.
struct ImageThumbnailRow: View {
    let parts: [FilePart]
    var size: CGFloat = 96

    @State private var viewing: IdentifiedPart?

    var body: some View {
        // A scroll view takes all the width it is offered, so a row that fits is shown at its
        // own width and the caller can align it (user rows sit on the trailing edge).
        ViewThatFits(in: .horizontal) {
            thumbnails
            ScrollView(.horizontal, showsIndicators: false) { thumbnails }
        }
        .fullScreenCover(item: $viewing) { p in
            ImageViewer(part: p.part) { viewing = nil }
        }
    }

    private var thumbnails: some View {
        HStack(spacing: 8) {
            ForEach(Array(parts.enumerated()), id: \.offset) { _, p in
                Button { viewing = IdentifiedPart(part: p) } label: { ImageThumbnail(part: p, size: size) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens the image full screen")
            }
        }
    }

    private struct IdentifiedPart: Identifiable {
        let part: FilePart
        let id: String
        init(part: FilePart) {
            self.part = part
            id = DataImageCache.digest(part.url)
        }
    }
}

/// A full-screen image with pinch to zoom.
struct ImageViewer: View {
    let part: FilePart
    var onClose: () -> Void

    @State private var image: UIImage?
    @State private var zoom: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1
    @State private var sharedFile: SharedImageFile?

    @Environment(\.hasVerticalToolbar) private var hasVerticalToolbar

    var body: some View {
        NavigationStack {
            ZStack(alignment: .topTrailing) {
                Color.black.ignoresSafeArea()
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .scaleEffect(zoom * pinch)
                        .gesture(MagnifyGesture().updating($pinch) { v, s, _ in s = v.magnification }
                            .onEnded { v in zoom = min(6, max(1, zoom * v.magnification)) })
                        .onTapGesture(count: 2) { zoom = zoom > 1 ? 1 : 2.5 }
                        .accessibilityLabel(part.filename ?? "Image")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ProgressView().tint(.white).frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                if !hasVerticalToolbar {
                    VStack(spacing: 12) {
                        closeButton
                        if canShare { shareButton }
                    }
                    .buttonStyle(FloatingButtonStyle())
                    .padding(16)
                }
            }
            // The Duo's vertical bar has room beside the image, so the buttons do not cover it there.
            .toolbar {
                if hasVerticalToolbar {
                    ToolbarItem(placement: .topBarTrailing) { closeButton }
                    if canShare { ToolbarItem(placement: .topBarTrailing) { shareButton } }
                }
            }
            .toolbarVisibility(hasVerticalToolbar ? .automatic : .hidden, for: .navigationBar)
            // The backdrop is black in both themes.
            .toolbarColorScheme(.dark, for: .navigationBar)
        }
        .tint(.white)
        .sheet(item: $sharedFile) { shared in ShareSheet(url: shared.url) }
        .task { image = await DataImageCache.image(part, maxPixel: 4096) }
    }

    private var closeButton: some View {
        Button(action: onClose) { Image(systemName: "xmark") }
            .accessibilityLabel("Close")
    }

    /// Inline base64 parts (attachment previews) share as a real named file, like the
    /// transcript's file cards; a URL part is shared by the system already. This uses the cheap
    /// URL check only: `part.data` decodes the whole payload, which must not rerun per body
    /// evaluation (pinch frames).
    private var canShare: Bool { part.url.hasPrefix("data:") && part.url.contains(";base64,") }

    private var shareButton: some View {
        Button {
            guard let data = part.data else { return }
            let type = UTType(mimeType: part.mediaType) ?? .png
            sharedFile = ShareFile.make(data: data, name: part.filename ?? "image", type: type).map(SharedImageFile.init)
        } label: {
            Image(systemName: "square.and.arrow.up")
        }
        .accessibilityLabel("Share")
    }

    /// A round button over the image, tinted dark so its white mark reads over a light image too.
    private struct FloatingButtonStyle: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View {
            configuration.label
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 40, height: 40)
                .contentShape(Circle())
                .glassEffect(.regular.tint(.black.opacity(0.55)), in: Circle())
                .opacity(configuration.isPressed ? 0.6 : 1)
        }
    }

    private struct SharedImageFile: Identifiable {
        let url: URL
        var id: String { url.absoluteString }
    }
}
