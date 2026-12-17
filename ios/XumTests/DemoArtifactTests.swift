import Foundation
import Testing
@testable import Xum

@MainActor
struct DemoArtifactTests {
    private let demo = DemoServer(pace: .instant)
    private let id = "4b1e9a70c2"

    private func setExperiment(_ client: APIClient, _ enabled: Bool) async throws {
        _ = try await client.call("experiments/set", ["experimentId": "artifacts", "enabled": .bool(enabled)])
    }

    @Test func theExperimentControlsListingAndReadingAcrossRefreshAndReset() async throws {
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
        let info = WorkspaceInfoStore(workspaceId: id, client: client)
        await info.loadArtifacts()
        #expect(info.artifactsUnavailable != nil)
        try await setExperiment(client, true)
        await info.loadArtifacts()
        #expect(info.artifactsUnavailable == nil)
        let report = try #require(info.artifacts.first { $0.kind == "html" })
        guard case .text(let html) = try await info.read(report) else { Issue.record("Missing HTML preview"); return }
        #expect(!html.isEmpty && report.size == html.utf8.count)
        #expect(!html.lowercased().contains("<script") && !html.contains("://"))
        await info.loadArtifacts()
        #expect(info.artifacts.first == report)
        let capped = try await client.call("artifacts/read", ["workspaceId": .string(id), "path": .string(report.path), "maxBytes": 16])
        #expect(capped["data"]?["status"] == "too_large" && capped["data"]?["content"] == nil)
        await #expect(throws: APIError.self) {
            try await client.call("artifacts/read", ["workspaceId": .string(id), "path": "../secrets.txt"])
        }
        try await setExperiment(client, false)
        await info.loadArtifacts()
        #expect(info.artifactsUnavailable != nil)
        await #expect(throws: APIError.self) { try await info.read(report) }
        try await setExperiment(client, true)
        await demo.reset()
        await info.loadArtifacts()
        #expect(info.artifactsUnavailable != nil)
    }

    @Test func pinsAreScopedAndAnOldUnpinCannotRemoveANewerCopy() async throws {
        let client = APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: demo.transport)
        try await setExperiment(client, true)
        let info = WorkspaceInfoStore(workspaceId: id, client: client)
        let other = WorkspaceInfoStore(workspaceId: "2e6fb04d93", client: client)
        await info.loadArtifacts()
        let report = try #require(info.artifacts.first)
        try await info.pinToShelf(report.path, scope: "project")
        let first = try #require(info.shelfEntries.first)
        try await info.pinToShelf(report.path, scope: "project")
        await #expect(throws: APIError.self) { try await info.unpinShelf(first) }
        await info.loadArtifacts()
        let current = try #require(info.shelfEntries.first)
        #expect(current != first)
        try await info.pinToShelf(report.path, scope: "global")
        await other.loadArtifacts()
        #expect(other.shelfEntries.count == 1)
        let shared = try #require(other.shelfEntries.first)
        _ = try await other.read(shared)
        #expect(other.lastReadText?.utf8.count == report.size)
        await #expect(throws: APIError.self) { try await other.read(current) }
        try await other.unpinShelf(shared)
        try await other.unpinShelf(shared)
        await info.loadArtifacts()
        #expect(info.shelfEntries == [current])
        try await setExperiment(client, false)
        await info.loadArtifacts()
        #expect(info.artifacts.isEmpty && info.shelfEntries.isEmpty)
        let projectShelfAvailable = info.projectShelfAvailable
        #expect(!projectShelfAvailable)
        await demo.reset()
        try await setExperiment(client, true)
        await info.loadArtifacts()
        #expect(info.shelfEntries.isEmpty)
    }
}
