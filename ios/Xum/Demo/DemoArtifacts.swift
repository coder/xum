import Foundation

nonisolated enum DemoShelf: Hashable, Sendable {
    case global, project(String)
}

extension DemoServer {
    // The sample is immutable, so each shelf needs only its pin metadata, not a second copy.
    nonisolated private static let report = """
    <!doctype html>
    <html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Release checks</title>
    <style>
    :root { color-scheme: light dark; font: 16px/1.5 -apple-system, sans-serif; }
    body { margin: auto; max-width: 36rem; padding: 1.25rem; }
    h1 { font-size: 1.6rem; margin: .25rem 0 1rem; }
    h2 { font-size: 1rem; margin: 1.3rem 0 .25rem; }
    small { color: GrayText; letter-spacing: .08em; }
    p { margin: .25rem 0; }
    meter { width: 100%; height: 1.25rem; accent-color: seagreen; }
    </style></head><body>
    <small>DEMO · TEST REPORT</small><h1>Release checks</h1>
    <h2>API rate limits</h2><p>5 of 5 tests passed</p><meter min="0" max="5" value="5">5/5</meter>
    <p>Free plans allow 60 requests per minute. Pro plans allow 600.</p>
    <h2>Checkout reliability</h2><p>20 of 20 repeat runs passed</p><meter min="0" max="20" value="20">20/20</meter>
    <p>The weekend discount test now uses a fixed Saturday instead of the runner's clock.</p>
    <h2>Production build</h2><p>Passed. The new bundle is 6% smaller.</p>
    </body></html>
    """

    func artifacts(_ procedure: String, _ body: JSONValue?) -> Reply {
        guard state.config["experiments"]?["artifacts"]?.bool == true else {
            return .error(status: 400, code: "BAD_REQUEST", message: WorkspaceInfoStore.artifactsDisabled)
        }
        guard let id = body?["workspaceId"]?.string else { return .badRequest }
        guard let workspace = state.workspace(id) else { return .failure(.string("Workspace \(id) not found")) }
        let path: JSONValue = "release-checks.html"
        let size = Self.report.utf8.count
        let file: JSONValue = ["path": path, "kind": "html", "size": .number(Double(size)),
                               "modifiedMs": .number(state.openedAt.timeIntervalSince1970 * 1000)]
        let seeded = state.fixtures.chats[id] != nil
        let project = workspace["projectPath"]?.string.map(DemoShelf.project)
        let scope = body?["scope"]?.string
        let shelf: DemoShelf? = scope == "global" ? .global : scope == "project" ? project : nil
        let missing = Reply.failure("Artifact not found")
        switch procedure {
        case "artifacts/list":
            return .success(["available": true, "dir": .string("/home/demo/.xum/sessions/\(id)/scratch/artifacts"),
                             "entries": .array(seeded ? [file] : []), "truncated": false])
        case "artifacts/listPinned":
            return .success(["available": true, "files": []])
        case "artifacts/listShelf":
            func entries(_ shelf: DemoShelf?) -> JSONValue {
                .array(shelf.flatMap { state.artifactPins[$0] }.map { [$0] } ?? [])
            }
            return .success(["project": ["available": true, "entries": entries(project)], "global": entries(.global)])
        case "artifacts/pinToShelf":
            guard seeded, body?["path"] == path, let shelf, let scope else { return missing }
            let previous = state.artifactPins[shelf]?["pinnedAtMs"]?.double ?? 0
            state.artifactPins[shelf] = ["scope": .string(scope), "name": path, "file": path, "title": "Release checks",
                                         "kind": "html", "size": .number(Double(size)), "sourceWorkspaceId": .string(id),
                                         "sourcePath": path, "pinnedBy": "user", "pinnedAtMs": .number(max(Self.nowMs(), previous + 1))]
            return .success(["name": path])
        case "artifacts/unpinShelf":
            guard let shelf, body?["name"] == path else { return missing }
            guard let pin = state.artifactPins[shelf] else { return .success() }
            guard body?["expectedPinnedAtMs"] == pin["pinnedAtMs"] else {
                return .failure("This shelf entry changed since it was listed; refresh and try again.")
            }
            state.artifactPins[shelf] = nil
            return .success()
        case "artifacts/read", "artifacts/readShelf":
            if procedure == "artifacts/read" {
                guard seeded, body?["path"] == path else { return missing }
            } else {
                guard let shelf, body?["name"] == path, state.artifactPins[shelf] != nil else { return missing }
            }
            if let index = body?["downloadChunk"]?.int {
                let length = min(body?["maxBytes"]?.int ?? size, size)
                guard length > 0, index >= 0, index <= (size - 1) / length else { return .badRequest }
                let start = index * length
                let bytes = Data(Self.report.utf8).subdata(in: start..<min(start + length, size))
                return .success(file.setting("status", "ok").setting("downloadOffset", .number(Double(start)))
                    .setting("encoding", "base64").setting("lossless", true)
                    .setting("content", .string(bytes.base64EncodedString())))
            }
            if let cap = body?["maxBytes"]?.int, size > cap {
                return .success(file.setting("status", "too_large").setting("maxBytes", .number(Double(cap))))
            }
            return .success(file.setting("status", "ok").setting("content", .string(Self.report))
                .setting("encoding", "utf8").setting("lossless", true))
        default: return .unavailable
        }
    }
}
