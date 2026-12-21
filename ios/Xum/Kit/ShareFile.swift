import Foundation
import UniformTypeIdentifiers

/// The file a share sheet presents: bytes written to a uniquely named file in the app's temp
/// directory, so the user can save a real file to Files or open it in another app (the web's
/// artifact Download) instead of pasting raw text.
enum ShareFile {
    nonisolated static func remove(_ url: URL) {
        let directory = url.deletingLastPathComponent()
        guard UUID(uuidString: directory.lastPathComponent) != nil,
              directory.deletingLastPathComponent().standardizedFileURL == FileManager.default.temporaryDirectory.standardizedFileURL else { return }
        try? FileManager.default.removeItem(at: directory)
    }

    /// Writes `data` under `name` (a bare file name; one without an extension takes `type`'s
    /// preferred one) and returns the file's URL, or nil when the name or the write is unusable.
    static func make(data: Data, name: String, type: UTType) -> URL? {
        var base = (name as NSString).lastPathComponent
        guard !base.isEmpty, base != ".", base != ".." else { return nil }
        if (base as NSString).pathExtension.isEmpty, let ext = type.preferredFilenameExtension {
            base += "." + ext
        }
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let url = dir.appending(path: base)
            try data.write(to: url, options: .atomic)
            return url
        } catch { return nil }
    }
}
