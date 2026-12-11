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

    /// The menu's Share builds the file from the artifact the preview just read: the entry's own
    /// name (with its extension's type) and the read text.
    @Test func theStoreBuildsTheShareFileFromTheReadArtifact() async throws {
        let server = Server([
            "artifacts/list": #"{"success":true,"data":{"available":true,"entries":[]}}"#,
            "artifacts/read": #"{"success":true,"data":{"status":"ok","content":"<!doctype html><html><body><h1>Build Report</h1></body></html>","encoding":"utf8"}}"#,
        ])
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:9/")!, credential: nil, transport: HTTPTransport { try await server.reply($0) })
        let store = WorkspaceInfoStore(workspaceId: "w", client: client)
        let entry = ArtifactEntry(path: "report.html", kind: "html", size: 64, modified: nil)
        _ = try await store.read(entry)
        let url = try #require(store.shareFile(for: entry))
        #expect(url.lastPathComponent == "report.html")
        #expect(try String(contentsOf: url, encoding: .utf8) == html)
    }

    private struct Server {
        let replies: [String: String]

        init(_ replies: [String: String]) { self.replies = replies }

        func reply(_ req: URLRequest) async throws -> (Data, URLResponse) {
            let procedure = String((req.url?.path() ?? "").split(separator: "/api/").last ?? "")
            let json = replies[procedure] ?? #"{"success":true}"#
            return (Data(json.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }
}
