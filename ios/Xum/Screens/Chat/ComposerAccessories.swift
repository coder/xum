import ImageIO
import SwiftUI
import UIKit

// MARK: - Queued message

/// The web's queued card (QueuedMessage.tsx): the queued text and files, then Edit and the
/// status menu (Send after step / Send after turn, Send now).
struct QueuedMessageCard: View {
    let queued: QueuedMessage
    var error: String?
    var sendingNow: Bool
    var canSendNow: Bool
    var onEdit: () -> Void
    var onMode: (QueuedMessage.DispatchMode) -> Void
    var onSendNow: () -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            VStack(alignment: .leading, spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(queued.preview)
                            .textStyle(.body)
                            .foregroundStyle(XumColor.contentPrimary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if !queued.fileParts.isEmpty {
                            ImageThumbnailRow(parts: queued.fileParts, size: 56)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: 160)
                .fixedSize(horizontal: false, vertical: true)
                if let error {
                    Label(error, systemImage: "exclamationmark.circle")
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.destructive)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(XumColor.surfaceDestructive.opacity(0.5))
                }
            }
            .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(XumColor.warning.opacity(0.2)))
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            HStack(spacing: 6) {
                if !queued.isArtifactSend {
                    Button("Edit", action: onEdit)
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentPrimary)
                        .padding(.horizontal, 10)
                        .frame(height: 28)
                        .background(XumColor.surfaceTertiary.opacity(0.6), in: RoundedRectangle(cornerRadius: 7))
                        .buttonStyle(.plain)
                }
                Menu {
                    ForEach(QueuedMessage.DispatchMode.allCases, id: \.self) { mode in
                        Button { onMode(mode) } label: {
                            if mode == queued.dispatchMode {
                                Label(mode.menuLabel, systemImage: "checkmark")
                            } else {
                                Text(mode.menuLabel)
                            }
                        }
                    }
                    Divider()
                    Button(action: onSendNow) { Label("Send now", systemImage: "paperplane") }
                        .disabled(!canSendNow || sendingNow)
                } label: {
                    HStack(spacing: 5) {
                        if sendingNow {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "clock").foregroundStyle(XumColor.warning)
                        }
                        Text("Queued").foregroundStyle(XumColor.contentPrimary)
                        Text(queued.dispatchMode.statusLabel).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
                        Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold))
                    }
                    .textStyle(.caption)
                    .padding(.horizontal, 10)
                    .frame(height: 28)
                    .background(XumColor.surfaceTertiary.opacity(0.6), in: RoundedRectangle(cornerRadius: 7))
                }
                .accessibilityLabel("Queued, \(queued.dispatchMode.statusLabel.lowercased())")
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

// MARK: - Slash menu

/// The web's slash suggestion list above the composer: one flat list, commands first.
struct SlashMenu: View {
    let suggestions: [SlashSuggestion]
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
        .frame(maxHeight: 260)
        .fixedSize(horizontal: false, vertical: true)
        .glassRect(20)
    }
}

// MARK: - Composer attachments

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
                    ZStack(alignment: .topTrailing) {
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
                        Button { onRemove(a.id) } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(XumColor.contentPrimary)
                                .frame(width: 20, height: 20)
                                .background(XumColor.surfaceQuaternary, in: Circle())
                                .padding(2)
                                .contentShape(Rectangle().inset(by: -8))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Remove \(a.filename ?? "attachment")")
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
        let key = "\(part.url.count)|\(part.url.suffix(64))|\(maxPixel)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let url = part.url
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
        .task(id: part.url.count) { image = await DataImageCache.image(part, maxPixel: Int(size * scale * 2)) }
        .accessibilityLabel(part.filename ?? "Image")
    }
}

/// Image file parts in a row; tapping one opens it full screen.
struct ImageThumbnailRow: View {
    let parts: [FilePart]
    var size: CGFloat = 96

    @State private var viewing: FilePart?

    var body: some View {
        // A scroll view takes all the width it is offered, so a row that fits is shown at its
        // own width and the caller can align it (user rows sit on the trailing edge).
        ViewThatFits(in: .horizontal) {
            thumbnails
            ScrollView(.horizontal, showsIndicators: false) { thumbnails }
        }
        .fullScreenCover(item: Binding(get: { viewing.map(IdentifiedPart.init) }, set: { viewing = $0?.part })) { p in
            ImageViewer(part: p.part) { viewing = nil }
        }
    }

    private var thumbnails: some View {
        HStack(spacing: 8) {
            ForEach(Array(parts.enumerated()), id: \.offset) { _, p in
                Button { viewing = p } label: { ImageThumbnail(part: p, size: size) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens the image full screen")
            }
        }
    }

    private struct IdentifiedPart: Identifiable {
        let part: FilePart
        var id: String { "\(part.url.count)|\(part.url.suffix(64))" }
    }
}

/// A full-screen image with pinch to zoom.
struct ImageViewer: View {
    let part: FilePart
    var onClose: () -> Void

    @State private var image: UIImage?
    @State private var zoom: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1

    var body: some View {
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
            } else {
                ProgressView().tint(.white).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 40, height: 40)
                    // Tinted dark so the white mark reads over a light image too.
                    .glassEffect(.regular.tint(.black.opacity(0.55)), in: Circle())
            }
            .padding(16)
            .accessibilityLabel("Close")
        }
        .task { image = await DataImageCache.image(part, maxPixel: 4096) }
    }
}
