import SwiftUI
import UniformTypeIdentifiers

/// The attachment cards under a tool's transcript row (web: AttachFileToolCall's image
/// gallery, MediaAttachmentDownloadCard and DisplayOnlyFile). Only part types the parser
/// recognizes render; everything else stays on the raw result in the step detail.
struct ToolAttachmentCards: View {
    let cards: [ToolAttachmentCard]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if cards.contains(where: \.isImage) {
                ImageThumbnailRow(parts: cards.compactMap(imagePart))
            }
            ForEach(Array(cards.enumerated()), id: \.offset) { _, card in
                switch card {
                case .image: EmptyView()
                case .downloadOnly(let mediaType, let filename, let data):
                    fileCard(filename: filename, mediaType: mediaType, sizeBytes: nil,
                             note: "Attached for the model; inline preview is not available for this file type.",
                             preview: nil, data: data, unavailableNote: "File data is unavailable for download.")
                case .displayFile(let mediaType, let filename, let sizeBytes, let preview, let data):
                    fileCard(filename: filename, mediaType: mediaType, sizeBytes: sizeBytes,
                             note: "Shown to the user only; not sent to the model as a file attachment.",
                             preview: preview, data: data, unavailableNote: "File data is unavailable for preview or download.")
                case .omitted(let count):
                    Text(count == 1 ? "1 more attachment not shown." : "\(count) more attachments not shown.")
                        .textStyle(.meta)
                        .foregroundStyle(XumColor.contentSecondary)
                }
            }
        }
    }

    /// Images render through the thumbnail row and never reach the card loop.
    private func imagePart(_ card: ToolAttachmentCard) -> FilePart? {
        if case .image(let dataUrl, let mediaType, let filename) = card { return FilePart(url: dataUrl, mediaType: mediaType, filename: filename) }
        return nil
    }

    /// The shared file card: name/type/size header, optional markdown preview, footer note
    /// and Share, which writes a real named temp file so the sheet preserves name and type.
    @ViewBuilder private func fileCard(filename: String?, mediaType: String, sizeBytes: Int?, note: String,
                                       preview: ToolAttachmentMarkdownPreview?, data: Data?,
                                       unavailableNote: String) -> some View {
        let label = filename ?? "Attachment (\(mediaType))"
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "doc.text")
                    .font(.system(size: 14))
                    .foregroundStyle(XumColor.contentSecondary)
                Text(label)
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 8)
                Text(mediaType)
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
                    .lineLimit(1)
                if let sizeBytes {
                    Text(StagedAttachmentNotice.formatBytes(sizeBytes))
                        .textStyle(.meta)
                        .monospacedDigit()
                        .foregroundStyle(XumColor.contentSecondary)
                }
            }
            if let preview {
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        // The assistant text's block renderer, not MarkdownProse alone:
                        // fenced code (including pipe tables inside fences) must render
                        // as a code block, the way AssistantTextView shows it.
                        ForEach(MarkdownSplitter.split(preview.content)) { block in
                            MarkdownBlockView(block: block).equatable()
                        }
                        .textStyle(.body)
                        .foregroundStyle(XumColor.contentPrimary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        if preview.truncated {
                            VStack(alignment: .leading, spacing: 6) {
                                Rectangle().fill(XumColor.border).frame(height: 1)
                                Text("Preview truncated. Share the file to view the full markdown.")
                                    .textStyle(.meta)
                                    .foregroundStyle(XumColor.contentSecondary)
                            }
                            .padding(.top, 4)
                        }
                    }
                    .padding(12)
                }
                .frame(maxHeight: 320)
                .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous).strokeBorder(XumColor.border))
                .scrollBounceBehavior(.basedOnSize)
            }
            HStack(spacing: 8) {
                Text(note)
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let data {
                    ShareAttachmentButton(data: data, mediaType: mediaType, filename: filename)
                }
            }
            if data == nil {
                Text(unavailableNote)
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
            }
        }
        .padding(12)
        .background(XumColor.surfacePrimary, in: RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous).strokeBorder(XumColor.border))
    }
}

/// Share writes the attachment bytes to a named temp file first: the sheet then hands other
/// apps a real file with its name and type, not raw bytes (the web's downloadDataUrl routes
/// through the native share sheet on home-screen web apps; iOS shares natively).
struct ShareAttachmentButton: View {
    let data: Data
    let mediaType: String
    let filename: String?

    @State private var file: SharedFile?

    var body: some View {
        Button {
            let type = UTType(mimeType: mediaType) ?? .data
            file = ShareFile.make(data: data, name: filename ?? "attachment", type: type).map(SharedFile.init)
        } label: {
            ActionLabel(title: "Share", systemImage: "square.and.arrow.up")
        }
        .outlineActionStyle(minHeight: 28)
        .sheet(item: $file) { shared in ShareSheet(url: shared.url) }
    }

    private struct SharedFile: Identifiable {
        let url: URL
        var id: String { url.absoluteString }
    }
}
