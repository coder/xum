import Foundation
import Testing
import UniformTypeIdentifiers
@testable import Xum

/// The artifact menu's Share presents the artifact as a real named file (#8555): an HTML report
/// shares as `report.html` with the html type, so Files and other apps treat it as a web page,
/// and every text kind shares under its own name instead of as pasted raw text.
struct ShareFileTests {
    private let html = "<!doctype html><html><body><h1>Build Report</h1></body></html>"

    @Test func anHtmlArtifactSharesUnderItsOwnNameAndBytes() throws {
        let url = try #require(ShareFile.make(data: Data(html.utf8), name: "report.html", type: .html))
        #expect(url.lastPathComponent == "report.html")
        #expect(try Data(contentsOf: url) == Data(html.utf8))
        #expect(UTType(filenameExtension: url.pathExtension)?.conforms(to: .html) == true)
    }

    @Test func aMarkdownArtifactSharesUnderItsOwnName() throws {
        let url = try #require(ShareFile.make(data: Data("# notes\n".utf8), name: "notes.md", type: .plainText))
        #expect(url.lastPathComponent == "notes.md")
        #expect(try String(contentsOf: url, encoding: .utf8) == "# notes\n")
        #expect(UTType(filenameExtension: url.pathExtension)?.conforms(to: .text) == true)
    }

    @Test func aNameWithoutAnExtensionTakesTheTypesPreferredOne() throws {
        let url = try #require(ShareFile.make(data: Data("<p>x</p>".utf8), name: "report", type: .html))
        #expect(url.lastPathComponent == "report.html")
        #expect(try String(contentsOf: url, encoding: .utf8) == "<p>x</p>")
    }

    @Test func anEmptyNameOrUnwritableNameBuildsNothing() {
        #expect(ShareFile.make(data: Data("x".utf8), name: "", type: .plainText) == nil)
        #expect(ShareFile.make(data: Data("x".utf8), name: "..", type: .plainText) == nil)
    }

    private func store(using transport: HTTPTransport) -> ArtifactStore {
        let client = APIClient(baseURL: URL(string: "https://share.invalid/")!, credential: nil, transport: transport)
        return WorkspaceInfoStore(workspaceId: "w", client: client).artifacts
    }

    /// The menu's Share builds the file from the artifact the preview just read: the entry's own
    /// name (with its extension's type) and the read text.
    @Test func theStoreBuildsTheShareFileFromTheReadArtifact() async throws {
        let server = ArtifactShelfTests.Server([
            "artifacts/read": #"{"success":true,"data":{"status":"ok","content":"<!doctype html><html><body><h1>Build Report</h1></body></html>","encoding":"utf8"}}"#,
        ])
        let store = store(using: HTTPTransport { try await server.reply($0) })
        let entry = ArtifactEntry(path: "report.html", kind: "html", size: 64, modified: nil)
        _ = try await store.read(entry)
        var pinned = entry
        pinned.source = .pinned
        #expect(!store.canShare(pinned))
        await #expect(throws: CancellationError.self) { try await store.shareFile(for: pinned) }
        #expect(store.canShare(entry))
        let url = try await store.shareFile(for: entry)
        defer { ShareFile.remove(url) }
        #expect(url.lastPathComponent == "report.html")
        #expect(try String(contentsOf: url, encoding: .utf8) == html)
    }

    @Test(arguments: ["photo.png", "report.pdf"])
    func sharesPreviewBytesWithoutAnotherRequest(name: String) async throws {
        let server = ArtifactShelfTests.Server(["artifacts/read": #"{"success":true,"data":{"status":"ok","encoding":"base64","content":"AP8B"}}"#])
        let store = store(using: HTTPTransport { try await server.reply($0) })
        let entry = ArtifactEntry(path: name, kind: name.hasSuffix(".pdf") ? "pdf" : "image", size: 3, modified: nil)
        _ = try await store.read(entry)
        #expect(store.canShare(entry))
        let url = try await store.shareFile(for: entry)
        defer { ShareFile.remove(url) }
        #expect(url.lastPathComponent == name)
        #expect(try Data(contentsOf: url) == Data([0, 255, 1]))
        #expect(server.bodies("artifacts/read").count == 1)
    }

    @Test(arguments: ["too_large", "binary", "ok"])
    func downloadsOriginalBytesWhenThePreviewCannotSupplyThem(status: String) async throws {
        let net = fakeNet { request in
            let body = JSONValue.parse(request.httpBody ?? Data())
            guard request.url?.path == "/api/artifacts/read", body?["path"]?.string == "out/build.apk" else { return nil }
            switch body?["downloadChunk"]?.int {
            case nil: return (200, #"{"success":true,"data":{"status":"\#(status)","size":5,"modifiedMs":42,"lossless":false,"content":"�"}}"#)
            case 0: return (200, #"{"success":true,"data":{"status":"ok","size":5,"modifiedMs":42,"encoding":"base64","downloadOffset":0,"content":"AP8B"}}"#)
            case 1: return (200, #"{"success":true,"data":{"status":"ok","size":5,"modifiedMs":42,"encoding":"base64","downloadOffset":3,"content":"AgM="}}"#)
            default: return nil
            }
        }
        let store = store(using: net)
        let entry = ArtifactEntry(path: "out/build.apk", kind: "text", size: 5, modified: nil)
        _ = try await store.read(entry)
        #expect(store.canShare(entry))
        let url = try await store.shareFile(for: entry)
        defer { ShareFile.remove(url) }
        #expect(url.lastPathComponent == "build.apk")
        #expect(try Data(contentsOf: url) == Data([0, 255, 1, 2, 3]))
    }

    @Test func sharesThePinnedCopyRatherThanTheWorkspaceFile() async throws {
        let net = fakeNet { request in
            let body = JSONValue.parse(request.httpBody ?? Data())
            guard request.url?.path == "/api/artifacts/readShelf", body?["name"]?.string == "build-2.apk",
                  body?["scope"]?.string == "project", body?["path"] == nil else { return nil }
            if body?["downloadChunk"] == nil {
                return (200, #"{"success":true,"data":{"status":"binary","size":3,"modifiedMs":42}}"#)
            }
            return (200, #"{"success":true,"data":{"status":"ok","size":3,"modifiedMs":42,"downloadOffset":0,"encoding":"base64","content":"AP8B"}}"#)
        }
        let store = store(using: net)
        let entry = ArtifactEntry(path: "build.apk", kind: "text", size: 3, modified: nil,
                                  source: .shelf(scope: "project", name: "build-2.apk", pinnedAtMs: 42, pinnedByAgent: false))
        _ = try await store.read(entry)
        let url = try await store.shareFile(for: entry)
        defer { ShareFile.remove(url) }
        #expect(url.lastPathComponent == "build.apk")
        #expect(try Data(contentsOf: url) == Data([0, 255, 1]))
    }

    @Test(arguments: ["", #""downloadOffset":0, "modifiedMs":43,"#, #""downloadOffset":1, "modifiedMs":42,"#])
    func rejectsUnsupportedChangedOrOutOfOrderDownloads(metadata: String) async throws {
        let net = fakeNet { request in
            if JSONValue.parse(request.httpBody ?? Data())?["downloadChunk"] == nil {
                return (200, #"{"success":true,"data":{"status":"binary","size":3,"modifiedMs":42}}"#)
            }
            return (200, #"{"success":true,"data":{\#(metadata)"status":"ok","size":3,"encoding":"base64","content":"AP8B"}}"#)
        }
        let store = store(using: net)
        let entry = ArtifactEntry(path: "build.apk", kind: "text", size: 3, modified: nil)
        _ = try await store.read(entry)
        await #expect(throws: APIError.self) { try await store.shareFile(for: entry) }
    }
}
