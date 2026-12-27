import CoreTransferable
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A file the user picked, pasted or took, before it becomes an attachment.
nonisolated struct PickedFile: Sendable {
    var data: Data
    var filename: String
    /// Nil when the source does not say (the file's extension decides then).
    var mediaType: String?
}

/// An image pasted into the composer's field. Text-only items carry none: the field pastes
/// those itself.
nonisolated struct PastedImage: Transferable, Equatable {
    var data: Data
    var type: UTType

    /// The first representation the item has wins: PNG keeps a screenshot lossless, so it goes
    /// before the JPEG copy some apps put beside it.
    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(importedContentType: .png) { PastedImage(data: $0, type: .png) }
        DataRepresentation(importedContentType: .jpeg) { PastedImage(data: $0, type: .jpeg) }
        DataRepresentation(importedContentType: .image) { PastedImage(data: $0, type: sniffedType($0)) }
    }

    /// An item that only says "image" (HEIC from Photos, for one) is named by its bytes.
    static func sniffedType(_ data: Data) -> UTType {
        CGImageSourceCreateWithData(data as CFData, nil).flatMap(CGImageSourceGetType).flatMap { UTType($0 as String) } ?? .png
    }

    static func files(_ images: [PastedImage]) -> [PickedFile] {
        images.enumerated().map { i, image in
            let name = images.count == 1 ? "image" : "image-\(i + 1)"
            return PickedFile(data: image.data, filename: "\(name).\(image.type.preferredFilenameExtension ?? "png")",
                              mediaType: image.type.preferredMIMEType)
        }
    }
}

/// A provider file part (`FilePartSchema`): a `data:` URL sent inline with the message.
nonisolated struct FilePart: Hashable, Sendable {
    var url: String
    var mediaType: String
    var filename: String?

    init(url: String, mediaType: String, filename: String?) {
        self.url = url
        self.mediaType = mediaType
        self.filename = filename
    }

    init?(json: JSONValue) {
        guard let url = json["url"]?.string, let mediaType = json["mediaType"]?.string else { return nil }
        self.init(url: url, mediaType: mediaType, filename: json["filename"]?.string)
    }

    var json: JSONValue {
        var o: [String: JSONValue] = ["url": .string(url), "mediaType": .string(mediaType)]
        if let filename { o["filename"] = .string(filename) }
        return .object(o)
    }

    /// The decoded bytes of a base64 `data:` URL.
    var data: Data? {
        guard url.hasPrefix("data:"), let comma = url.firstIndex(of: ","), url[..<comma].hasSuffix(";base64") else { return nil }
        return Data(base64Encoded: String(url[url.index(after: comma)...]))
    }
}

/// A composer attachment as the draft stores it (`DraftAttachmentSchema`): an image or PDF sent
/// inline (`provider`), or a file the workspace saved (`staged`, from `workspace.stageAttachment`).
/// A `pending-file` waits in a New chat draft for the workspace: its bytes (`pendingFile`), or for a
/// file too large for one request the id of its upload on the server (`uploadedFile`).
nonisolated struct DraftAttachment: Identifiable, Hashable, Sendable {
    enum Kind: Hashable, Sendable {
        case provider(url: String)
        case staged(stagedPath: String, sizeBytes: Int)
        case pendingFile(dataBase64: String, sizeBytes: Int)
        case uploadedFile(uploadId: String, sizeBytes: Int)
    }

    var id: String
    var kind: Kind
    var mediaType: String
    var filename: String?
    /// Kept verbatim so a write does not drop it (`resizeInfo`).
    var resizeInfo: JSONValue?

    init(id: String = DraftAttachment.newId(), kind: Kind, mediaType: String, filename: String?, resizeInfo: JSONValue? = nil) {
        self.id = id
        self.kind = kind
        self.mediaType = mediaType
        self.filename = filename
        self.resizeInfo = resizeInfo
    }

    /// The web's generateAttachmentId shape (`<ms>-<9 base36 chars>`).
    static func newId() -> String {
        let alphabet = Array("0123456789abcdefghijklmnopqrstuvwxyz")
        let suffix = String((0..<9).map { _ in alphabet.randomElement()! })
        return "\(Int(Date().timeIntervalSince1970 * 1000))-\(suffix)"
    }

    /// Nil for metadata only (a view's list) or an unknown kind.
    init?(json: JSONValue) {
        guard let id = json["id"]?.string, let mediaType = json["mediaType"]?.string else { return nil }
        switch json["kind"]?.string {
        case "provider":
            guard let url = json["url"]?.string else { return nil }
            kind = .provider(url: url)
        case "staged":
            guard let path = json["stagedPath"]?.string else { return nil }
            kind = .staged(stagedPath: path, sizeBytes: json["sizeBytes"]?.int ?? 0)
        case "pending-file":
            let size = json["sizeBytes"]?.int ?? 0
            if let uploadId = json["uploadId"]?.string {
                kind = .uploadedFile(uploadId: uploadId, sizeBytes: size)
            } else if let data = json["dataBase64"]?.string {
                kind = .pendingFile(dataBase64: data, sizeBytes: size)
            } else {
                return nil
            }
        default:
            return nil
        }
        self.id = id
        self.mediaType = mediaType
        filename = json["filename"]?.string
        resizeInfo = json["resizeInfo"]
    }

    var json: JSONValue {
        var o: [String: JSONValue] = ["id": .string(id), "mediaType": .string(mediaType)]
        switch kind {
        case .provider(let url):
            o["kind"] = "provider"
            o["url"] = .string(url)
            if let filename { o["filename"] = .string(filename) }
            if let resizeInfo { o["resizeInfo"] = resizeInfo }
        case .staged(let path, let size):
            o["kind"] = "staged"
            o["filename"] = .string(filename ?? "")
            o["sizeBytes"] = .number(Double(size))
            o["stagedPath"] = .string(path)
        case .pendingFile(let data, let size):
            o["kind"] = "pending-file"
            o["filename"] = .string(filename ?? "")
            o["sizeBytes"] = .number(Double(size))
            o["dataBase64"] = .string(data)
        case .uploadedFile(let uploadId, let size):
            o["kind"] = "pending-file"
            o["filename"] = .string(filename ?? "")
            o["sizeBytes"] = .number(Double(size))
            o["uploadId"] = .string(uploadId)
        }
        return .object(o)
    }

    var filePart: FilePart? {
        guard case .provider(let url) = kind else { return nil }
        return FilePart(url: url, mediaType: mediaType, filename: filename)
    }

    init(filePart p: FilePart, id: String = DraftAttachment.newId()) {
        self.init(id: id, kind: .provider(url: p.url), mediaType: p.mediaType, filename: p.filename)
    }

    var isImage: Bool { mediaType.hasPrefix("image/") }

    /// Whether a send must stage this file into its workspace first.
    var isPendingFile: Bool {
        switch kind {
        case .pendingFile, .uploadedFile: true
        case .provider, .staged: false
        }
    }

    /// The id, kind and media type a view lists (`DraftAttachmentMetadataSchema`), to tell whether
    /// the loaded payloads still match the server's list.
    var metadataKey: String {
        let k: String = switch kind {
        case .provider: "provider"
        case .staged: "staged"
        case .pendingFile, .uploadedFile: "pending-file"
        }
        return "\(id)|\(k)|\(mediaType)|\(filename ?? "")"
    }

    static func metadataKey(_ v: JSONValue) -> String {
        "\(v["id"]?.string ?? "")|\(v["kind"]?.string ?? "")|\(v["mediaType"]?.string ?? "")|\(v["filename"]?.string ?? "")"
    }
}

/// Turning picked or pasted files into attachments the way the web composer does
/// (`attachmentsHandling.ts`): images and PDFs go inline, large images are scaled to 2000 px,
/// everything else is staged into the workspace.
nonisolated enum AttachmentRules {
    static let maxImageDimension = 2000
    static let maxStagedBytes = 100 * 1024 * 1024
    /// Larger files upload in chunks. Up to this size the one request also works on servers without
    /// `workspace.uploadAttachmentChunk`.
    static let maxInlineStagedBytes = 10 * 1024 * 1024
    static let uploadChunkBytes = 1536 * 1024
    static let maxSvgChars = 50_000
    static let svgMediaType = "image/svg+xml"
    static let pdfMediaType = "application/pdf"
    /// The characters encodeURIComponent leaves as they are.
    private static let uriComponentSafe = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")

    private static let extensionMediaTypes: [String: String] = [
        "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp",
        "bmp": "image/bmp", "avif": "image/avif", "svg": svgMediaType, "pdf": pdfMediaType,
    ]

    static func normalize(_ mediaType: String) -> String {
        String(mediaType.lowercased().trimmingCharacters(in: .whitespaces).split(separator: ";").first ?? "")
    }

    /// The web's getSupportedAttachmentMediaType: an image or PDF type, by type or extension.
    static func providerMediaType(mediaType: String?, filename: String) -> String? {
        let trimmed = mediaType?.trimmingCharacters(in: .whitespaces) ?? ""
        let raw = trimmed.isEmpty ? extensionMediaTypes[(filename as NSString).pathExtension.lowercased()] ?? "" : trimmed
        let n = normalize(raw)
        guard !n.isEmpty, n.count <= 100, n.wholeMatch(of: /[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+/) != nil else { return nil }
        return n.hasPrefix("image/") || n == pdfMediaType ? n : nil
    }

    enum Failure: LocalizedError, Equatable {
        case unreadableImage
        case svgTooLong(Int)
        case tooLargeToStage

        var errorDescription: String? {
            switch self {
            case .unreadableImage: "Failed to read image dimensions"
            case .svgTooLong(let n):
                "SVG attachments must be \(maxSvgChars.formatted(.number.locale(Locale(identifier: "en_US")))) characters or less (this one is \(n.formatted(.number.locale(Locale(identifier: "en_US")))))."
            case .tooLargeToStage:
                "Attachments larger than \(maxStagedBytes.formatted(.number.locale(Locale(identifier: "en_US")))) bytes cannot be staged."
            }
        }
    }

    /// A provider attachment for an image or PDF. HEIC and other camera formats become JPEG, as
    /// iOS Safari uploads them to the web composer; images over 2000 px are scaled down to fit,
    /// as JPEG (quality 0.9) for a JPEG source and PNG otherwise (the web's canvas resize).
    static func providerAttachment(data: Data, mediaType: String, filename: String?) throws -> DraftAttachment {
        let name = filename?.trimmingCharacters(in: .whitespaces).isEmpty == false ? filename : nil
        if mediaType == svgMediaType {
            let text = String(decoding: data, as: UTF8.self)
            if text.count > maxSvgChars { throw Failure.svgTooLong(text.count) }
            let encoded = text.addingPercentEncoding(withAllowedCharacters: uriComponentSafe) ?? ""
            return DraftAttachment(kind: .provider(url: "data:\(svgMediaType),\(encoded)"), mediaType: mediaType, filename: name)
        }
        guard mediaType.hasPrefix("image/") else {
            return DraftAttachment(kind: .provider(url: "data:\(mediaType);base64,\(data.base64EncodedString())"), mediaType: mediaType, filename: name)
        }
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int, w > 0, h > 0
        else { throw Failure.unreadableImage }
        let webDecodable: Set<String> = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif"]
        let fits = w <= maxImageDimension && h <= maxImageDimension
        if fits, webDecodable.contains(mediaType) {
            return DraftAttachment(kind: .provider(url: "data:\(mediaType);base64,\(data.base64EncodedString())"), mediaType: mediaType, filename: name)
        }
        let converting = !webDecodable.contains(mediaType)
        let out = converting || mediaType == "image/jpeg" ? "image/jpeg" : "image/png"
        let scale = fits ? 1 : min(Double(maxImageDimension) / Double(w), Double(maxImageDimension) / Double(h))
        let nw = max(1, Int((Double(w) * scale).rounded())), nh = max(1, Int((Double(h) * scale).rounded()))
        guard let encoded = encode(source, maxPixel: max(nw, nh), as: out) else { throw Failure.unreadableImage }
        let renamed = converting ? name.map { (($0 as NSString).deletingPathExtension as String) + ".jpg" } : name
        let resize: JSONValue? = fits ? nil : ["originalWidth": .number(Double(w)), "originalHeight": .number(Double(h)),
                                                "newWidth": .number(Double(nw)), "newHeight": .number(Double(nh))]
        return DraftAttachment(kind: .provider(url: "data:\(out);base64,\(encoded.base64EncodedString())"), mediaType: out,
                               filename: renamed, resizeInfo: resize)
    }

    private static func encode(_ source: CGImageSource, maxPixel: Int, as mediaType: String) -> Data? {
        let opts: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                     kCGImageSourceThumbnailMaxPixelSize: maxPixel]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary) else { return nil }
        let data = NSMutableData()
        let type = (mediaType == "image/jpeg" ? UTType.jpeg : UTType.png).identifier as CFString
        guard let dest = CGImageDestinationCreateWithData(data, type, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, mediaType == "image/jpeg" ? [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary : nil)
        return CGImageDestinationFinalize(dest) ? data as Data : nil
    }

    /// A file that is not an image or PDF, ready to stage: a large one is uploaded here.
    static func pendingKind(_ call: RPCCall, data: Data) async throws -> DraftAttachment.Kind {
        guard data.count <= maxStagedBytes else { throw Failure.tooLargeToStage }
        guard data.count > maxInlineStagedBytes else {
            return .pendingFile(dataBase64: data.base64EncodedString(), sizeBytes: data.count)
        }
        var uploadId: String?
        for offset in stride(from: 0, to: data.count, by: uploadChunkBytes) {
            let start = data.startIndex + offset
            let chunk = data[start..<min(start + uploadChunkBytes, data.endIndex)]
            let r = try await call("workspace/uploadAttachmentChunk", [
                "uploadId": uploadId.map { .string($0) } ?? .null, "offset": .number(Double(offset)),
                "dataBase64": .string(chunk.base64EncodedString()),
            ])
            guard let id = r["data"]?["uploadId"]?.string else { throw APIError.decoding }
            uploadId = id
        }
        guard let uploadId else { throw APIError.decoding }
        return .uploadedFile(uploadId: uploadId, sizeBytes: data.count)
    }

    /// The `workspace.stageAttachment` input for a pending file; nil for any other attachment.
    static func stageRequest(workspaceId: String, kind: DraftAttachment.Kind, filename: String, mediaType: String?) -> JSONValue? {
        var request: [String: JSONValue] = [
            "workspaceId": .string(workspaceId), "filename": .string(filename),
            "mediaType": mediaType.map { .string($0) } ?? .null,
        ]
        switch kind {
        case .pendingFile(let data, let size):
            request["dataBase64"] = .string(data)
            request["sizeBytes"] = .number(Double(size))
        case .uploadedFile(let uploadId, let size):
            request["uploadId"] = .string(uploadId)
            request["sizeBytes"] = .number(Double(size))
        case .provider, .staged:
            return nil
        }
        return .object(request)
    }
}

/// The `<attached-files>` notice a send appends for staged files (`stagedAttachments.ts`), which
/// the agent reads instead of a native attachment.
nonisolated enum StagedAttachmentNotice {
    static let noticeText = "The user attached file(s) that were saved into the workspace filesystem. These are not native model attachments; use filesystem tools such as `bash`, `file_read`, or archive tools to inspect them if needed."

    static func append(_ text: String, _ attachments: [DraftAttachment]) -> String {
        let n = build(attachments)
        if n.isEmpty { return text }
        return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? String(n.drop(while: \.isWhitespace)) : text + "\n" + n
    }

    static func build(_ attachments: [DraftAttachment]) -> String {
        let lines = attachments.compactMap { a -> String? in
            guard case .staged(let path, let size) = a.kind else { return nil }
            return "- `\(a.filename ?? "")` (`\(a.mediaType)`, \(formatBytes(size))): `\(path)`"
        }
        if lines.isEmpty { return "" }
        return "\n<attached-files>\n\(noticeText)\n\n\(lines.joined(separator: "\n"))\n</attached-files>"
    }

    /// The visible text and the staged files of a notice the web generated.
    static func parse(_ text: String) -> (text: String, attachments: [DraftAttachment]) {
        var found: [DraftAttachment] = []
        let visible = text.replacing(/\n?<attached-files>[\s\S]*?<\/attached-files>/) { m in
            let block = String(m.output)
            guard block.trimmingCharacters(in: .newlines).hasPrefix("<attached-files>\n\(noticeText)\n\n") else { return block }
            var parsed: [DraftAttachment] = []
            for line in block.split(separator: "\n") {
                guard let l = line.trimmingCharacters(in: .whitespaces).wholeMatch(of: /- `([^`]+)` \(`([^`]+)`, ([^)]+)\): `([^`]+)`/) else { continue }
                parsed.append(DraftAttachment(kind: .staged(stagedPath: String(l.4), sizeBytes: sizeBytes(String(l.3))),
                                              mediaType: String(l.2), filename: String(l.1)))
            }
            if parsed.isEmpty { return block }
            found += parsed
            return ""
        }
        return (String(visible.reversed().drop(while: \.isWhitespace).reversed()), found)
    }

    static func formatBytes(_ b: Int) -> String {
        if b < 1024 { return "\(b) B" }
        if b < 1024 * 1024 { return String(format: "%.1f KB", Double(b) / 1024) }
        return String(format: "%.1f MB", Double(b) / (1024 * 1024))
    }

    private static func sizeBytes(_ label: String) -> Int {
        guard let m = label.trimmingCharacters(in: .whitespaces).wholeMatch(of: /(\d+(?:\.\d+)?) (B|KB|MB)/), let n = Double(m.1) else { return 0 }
        return Int((n * (m.2 == "B" ? 1 : m.2 == "KB" ? 1024 : 1024 * 1024)).rounded())
    }
}
