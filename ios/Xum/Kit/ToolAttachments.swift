import Foundation

/// One attachment part of a tool result (web: `ToolAttachmentPart`): a model
/// attachment (`media`) or a user-preview-only file (`display_file`).
nonisolated struct ToolAttachmentPart: Equatable, Sendable {
    enum Kind: Equatable, Sendable { case media, displayFile }
    var kind: Kind
    var data: String
    var mediaType: String
    var filename: String?
    var sizeBytes: Int?
}

/// A markdown file preview: the decoded text capped like the web, plus whether it was cut.
nonisolated struct ToolAttachmentMarkdownPreview: Equatable, Hashable, Sendable {
    var content: String
    var truncated: Bool
}

/// What the transcript renders for one attachment part (web: ToolResultImages,
/// MediaAttachmentDownloadCard, DisplayOnlyFile). Hashable: cards live on a ToolCall
/// (Hashable), computed once per result.
nonisolated enum ToolAttachmentCard: Equatable, Hashable, Sendable {
    /// Inline image; the thumbnail opens it full screen.
    case image(dataUrl: String, mediaType: String, filename: String?)
    /// Model attachment without an inline preview (PDF, SVG, invalid bytes).
    case downloadOnly(mediaType: String, filename: String?, data: Data?)
    /// User-preview-only file: name/type/size row, optional markdown preview, share.
    case displayFile(mediaType: String, filename: String?, sizeBytes: Int?, preview: ToolAttachmentMarkdownPreview?, data: Data?)
    /// Parts past the per-result budget (count or total base64) as one note; their
    /// bytes are never scanned, decoded or copied (web renders its full list instead).
    case omitted(count: Int)

    var isImage: Bool { if case .image = self { return true }; return false }
}

nonisolated enum ToolAttachments {
    /// Placeholder markers the PTC bridge leaves on nested-in-carrier results
    /// (web: toolAttachmentParts.ts). A stub card would duplicate the parent
    /// code_execution card's real attachment as a broken preview; budget-
    /// exceeded stubs are not carried and must stay visible as evidence.
    static let mediaDataStub = "[base64 omitted: media is delivered to the model as an attachment on this code_execution result]"
    static let displayDataStub = "[base64 omitted: file is shown to the user on this code_execution result; its bytes are never sent to the model]"

    /// Image types the inline gallery renders (web: ALLOWED_IMAGE_TYPES). SVG is
    /// excluded on purpose: it can carry scripts.
    static let imageMediaTypes: Set<String> = ["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/avif", "image/bmp"]
    static let markdownPreviewMediaTypes: Set<String> = ["text/markdown", "text/x-markdown"]
    static let markdownPreviewCharLimit = 50_000

    private static let maxBase64Chars = 15_000_000
    /// Per-result card budget: an MCP result can carry any number of images and the
    /// backend caps each at 8 MiB but not their total, so the cached cards cap both
    /// the card count and the combined base64 they hold.
    static let maxAttachmentCards = 20
    static let maxTotalBase64Chars = 32 * 1024 * 1024
    /// Metadata bounds (RFC 6838 caps type and subtype at 127 each, so 255 is
    /// generous): a multi-megabyte mediaType or filename would otherwise ride
    /// the cached cards past the byte budget.
    static let maxMediaTypeChars = 255
    static let maxFilenameChars = 255

    /// The attachment parts of a tool result: a content result's value array
    /// (attach_file and friends) or a code_execution carrier's `attachments`.
    /// Malformed members are dropped, never thrown on: history replays hand
    /// this unvalidated persisted JSON (self-healing, AGENTS.md).
    static func parts(_ output: JSONValue?) -> [ToolAttachmentPart] {
        guard let output, case .object(let o) = output else { return [] }
        var raw: [JSONValue] = []
        if o["type"]?.string == "content", case .array(let value) = o["value"] {
            raw = value
        } else if case .array(let attachments) = o["attachments"] {
            raw = attachments
        }
        return raw.compactMap(part(from:))
    }

    private static func part(from value: JSONValue) -> ToolAttachmentPart? {
        guard let data = value["data"]?.string, let mediaType = value["mediaType"]?.string else { return nil }
        guard data != mediaDataStub, data != displayDataStub else { return nil }
        // Length checks on the raw strings, before any lowercasing or trimming.
        guard mediaType.utf8.count <= maxMediaTypeChars else { return nil }
        let filename = value["filename"].flatMap { $0.string }
            .flatMap { !$0.isEmpty && $0.utf8.count <= maxFilenameChars ? $0 : nil }
        switch value["type"]?.string {
        case "media":
            return ToolAttachmentPart(kind: .media, data: data, mediaType: mediaType, filename: filename, sizeBytes: nil)
        case "display_file":
            return ToolAttachmentPart(kind: .displayFile, data: data, mediaType: mediaType, filename: filename, sizeBytes: displayFileSize(value))
        default:
            return nil
        }
    }

    private static func displayFileSize(_ value: JSONValue) -> Int? {
        guard value["providerOptions"]?["mux"]?["displayOnly"]?.bool == true else { return nil }
        return value["providerOptions"]?["mux"]?["size"]?.int
    }

    /// How each parsed part renders (web: AttachFileToolCall's split, ToolResultImages'
    /// sanitizeImageData, AttachmentCards' DisplayOnlyFile). The shown label is the
    /// filename or "Attachment (<mediaType>)"; the real filename rides along for Share.
    /// Parts past the per-result budget collapse into one `.omitted` note and never
    /// reach the byte scan or decoder.
    static func cards(from parts: [ToolAttachmentPart]) -> [ToolAttachmentCard] {
        var cards: [ToolAttachmentCard] = []
        var chargedChars = 0
        var omitted = 0
        for part in parts {
            // The payload and its kept metadata both ride the card cache; charge both.
            let charge = part.data.count + part.mediaType.utf8.count + (part.filename?.utf8.count ?? 0)
            if cards.count >= maxAttachmentCards || chargedChars + charge > maxTotalBase64Chars {
                omitted += 1
                continue
            }
            chargedChars += charge
            let normalized = normalizeMediaType(part.mediaType)
            switch part.kind {
            case .media:
                if let dataUrl = imageDataUrl(mediaType: part.mediaType, data: part.data) {
                    cards.append(.image(dataUrl: dataUrl, mediaType: normalized, filename: part.filename))
                    continue
                }
                cards.append(.downloadOnly(mediaType: normalized, filename: part.filename, data: base64Data(part.data)))
            case .displayFile:
                cards.append(.displayFile(mediaType: normalized, filename: part.filename,
                                          sizeBytes: part.sizeBytes, preview: markdownPreview(mediaType: part.mediaType, data: part.data),
                                          data: base64Data(part.data)))
            }
        }
        if omitted > 0 { cards.append(.omitted(count: omitted)) }
        return cards
    }

    static func cards(_ output: JSONValue?) -> [ToolAttachmentCard] {
        guard let output, case .object(let o) = output else { return [] }
        var raw: [JSONValue] = []
        if o["type"]?.string == "content", case .array(let value) = o["value"] {
            raw = value
        } else if case .array(let attachments) = o["attachments"] {
            raw = attachments
        }
        // Walk capped: an MCP result can carry hundreds of thousands of parts, so only
        // the budget's worth become ToolAttachmentParts and the rest are counted without
        // being built (cards(from:) keeps the byte budget for the kept ones).
        var parts: [ToolAttachmentPart] = []
        var overflow = 0
        for value in raw {
            if parts.count >= maxAttachmentCards {
                if countsAsAttachment(value) { overflow += 1 }
                continue
            }
            if let part = part(from: value) { parts.append(part) }
        }
        var cards = cards(from: parts)
        if overflow > 0 {
            if case .omitted(let n) = cards.last {
                cards[cards.count - 1] = .omitted(count: n + overflow)
            } else {
                cards.append(.omitted(count: overflow))
            }
        }
        return cards
    }

    /// part(from:)'s guards without building the struct, for counting capped-out parts.
    private static func countsAsAttachment(_ value: JSONValue) -> Bool {
        guard let data = value["data"]?.string, let mediaType = value["mediaType"]?.string else { return false }
        guard data != mediaDataStub, data != displayDataStub else { return false }
        guard mediaType.utf8.count <= maxMediaTypeChars else { return false }
        switch value["type"]?.string {
        case "media", "display_file": return true
        default: return false
        }
    }

    /// Web sanitizeImageData: an allowed type and valid base64 make a data URL. Media
    /// type parameters are not stripped here (parity: `image/png;charset=x` never goes
    /// inline); only exact allowlist entries render.
    static func imageDataUrl(mediaType: String, data: String) -> String? {
        let normalized = mediaType.lowercased().trimmingCharacters(in: .whitespaces)
        guard imageMediaTypes.contains(normalized), isValidBase64(data) else { return nil }
        return "data:\(normalized);base64,\(paddedBase64(data))"
    }

    /// Web normalizeAttachmentMediaType: lowercase, trim, drop `;parameters`.
    static func normalizeMediaType(_ mediaType: String) -> String {
        mediaType.lowercased().trimmingCharacters(in: .whitespaces).split(separator: ";").first.map(String.init) ?? ""
    }

    /// Web isValidBase64AttachmentData: strict base64 alphabet, optional padding, size bound.
    /// A byte scan, not a regex: result payloads reach millions of characters and this runs
    /// once per attachment while the transcript renders.
    static func isValidBase64(_ data: String) -> Bool {
        guard data.count <= maxBase64Chars else { return false }
        var padding = 0
        for byte in data.utf8 {
            switch byte {
            case UInt8(ascii: "A")...UInt8(ascii: "Z"), UInt8(ascii: "a")...UInt8(ascii: "z"),
                 UInt8(ascii: "0")...UInt8(ascii: "9"), UInt8(ascii: "+"), UInt8(ascii: "/"):
                if padding > 0 { return false }
            case UInt8(ascii: "="):
                padding += 1
                if padding > 2 { return false }
            default:
                return false
            }
        }
        return true
    }

    /// The backend can carry unpadded base64 (MCP results keep it unchanged, `mcpResultTransform.ts`),
    /// which Foundation's decoder rejects; restore the padding before decoding or building data URLs.
    private static func paddedBase64(_ data: String) -> String {
        data + String(repeating: "=", count: (4 - data.count % 4) % 4)
    }

    private static func base64Data(_ data: String) -> Data? {
        guard isValidBase64(data) else { return nil }
        return Data(base64Encoded: paddedBase64(data))
    }

    /// Web AttachmentCards' markdown preview: a markdown-typed display file whose bytes
    /// decode as UTF-8 shows the text, capped at the preview limit.
    static func markdownPreview(mediaType: String, data: String) -> ToolAttachmentMarkdownPreview? {
        guard markdownPreviewMediaTypes.contains(normalizeMediaType(mediaType)), let raw = base64Data(data) else { return nil }
        guard let text = String(data: raw, encoding: .utf8) else { return nil }
        guard text.count > markdownPreviewCharLimit else { return ToolAttachmentMarkdownPreview(content: text, truncated: false) }
        return ToolAttachmentMarkdownPreview(content: String(text.prefix(markdownPreviewCharLimit)), truncated: true)
    }
}
