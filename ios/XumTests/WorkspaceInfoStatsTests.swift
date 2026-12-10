import Foundation
import Testing
@testable import Xum

@MainActor
struct WorkspaceInfoStatsTests {
    /// Answers each procedure from a closure and records the bodies it was sent.
    nonisolated final class Server: @unchecked Sendable {
        private let lock = NSLock()
        private(set) var calls: [(path: String, body: [String: Any])] = []
        let answer: @Sendable (String, [String: Any]) async throws -> String

        init(_ answer: @escaping @Sendable (String, [String: Any]) async throws -> String) { self.answer = answer }

        func reply(_ req: URLRequest) async throws -> (Data, URLResponse) {
            let path = String((req.url?.path() ?? "").split(separator: "/api/").last ?? "")
            let body = (try? JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]) ?? [:]
            lock.withLock { calls.append((path, body)) }
            let out = try await answer(path, body)
            return (Data(out.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }

    private func store(_ server: Server) -> WorkspaceInfoStore {
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:9/")!, credential: nil, transport: HTTPTransport { try await server.reply($0) })
        return WorkspaceInfoStore(workspaceId: "w", client: client)
    }

    nonisolated private static func bucket(input: Int = 0, cached: Int = 0, write: Int = 0, writeCost: Double? = nil, unknown: Bool = false) -> String {
        let cost = writeCost.map { #","cost_usd":\#($0)"# } ?? ""
        return #"{"input":{"tokens":\#(input),"cost_usd":0.01},"cached":{"tokens":\#(cached),"cost_usd":0.001},"cacheCreate":{"tokens":\#(write)\#(cost)},"output":{"tokens":10,"cost_usd":0.02},"reasoning":{"tokens":0},"hasUnknownCosts":\#(unknown)}"#
    }

    @Test func cacheHealthKeepsAKnownRewriteCostDespiteAnUnpricedBucketThatWroteNothing() async throws {
        let s = Server { path, _ in
            switch path {
            case "workspace/getSessionUsage":
                return #"{"byModel":{"a":\#(Self.bucket(input: 100, cached: 600, write: 300, writeCost: 0.5)),"b":\#(Self.bucket(input: 50, unknown: true))}}"#
            default: return "{}"
            }
        }
        let st = store(s)
        await st.loadUsage()
        let h = try #require(st.cacheHealth)
        #expect(h.writeTokens == 300)
        #expect(h.rewriteCost == 0.5)
        #expect(abs((h.readRatio ?? 0) - 600.0 / 1050.0) < 1e-9)
    }

    @Test func cacheHealthIsUnknownWhenAWritingBucketIsUnpricedAndAbsentWithoutCacheTokens() async throws {
        let s = Server { path, _ in
            path == "workspace/getSessionUsage"
                ? #"{"byModel":{"a":\#(Self.bucket(input: 100, write: 300, writeCost: 0.5)),"b":\#(Self.bucket(input: 10, write: 5, unknown: true))}}"#
                : "{}"
        }
        let st = store(s)
        await st.loadUsage()
        #expect(st.cacheHealth?.rewriteCost == nil)
        #expect(st.cacheHealth?.writeTokens == 305)

        let plain = store(Server { path, _ in path == "workspace/getSessionUsage" ? #"{"byModel":{"a":\#(Self.bucket(input: 100))}}"# : "{}" })
        await plain.loadUsage()
        #expect(plain.cacheHealth == nil)
    }

    @Test func subagentNoteCountsOnlyOpenSubagentsNotRolledUpIntoTheLedger() async throws {
        let s = Server { path, _ in
            switch path {
            case "workspace/getSessionUsage":
                return #"{"byModel":{"a":\#(Self.bucket(input: 1))},"rolledUpFrom":{"gone":true}}"#
            case "workspace/getSubagentUsage":
                return #"{"children":{"open":{"workspaceCount":2,"byModel":{"a":\#(Self.bucket(input: 1))}},"gone":{"workspaceCount":5,"byModel":{"a":\#(Self.bucket(input: 1))}}}}"#
            default: return "{}"
            }
        }
        let st = store(s)
        await st.loadUsage()
        #expect(st.subagentCount == 2)
        #expect(abs(st.subagentCost - 0.031) < 1e-9)
        #expect(abs(st.totalCost - 0.062) < 1e-9)
    }

    @Test func onlyTheNewestContextBreakdownLands() async throws {
        let s = Server { path, body in
            guard path == "tokenizer/calculateStats" else { return "{}" }
            let model = body["model"] as? String ?? ""
            if model == "old" { try await Task.sleep(for: .milliseconds(300)) }
            return #"{"consumers":[{"name":"\#(model)","tokens":10,"percentage":100}],"topFilePaths":[{"path":"a.swift","tokens":4}],"totalTokens":10}"#
        }
        let st = store(s)
        async let first: Void = st.loadContextBreakdown(model: "old")
        try await Task.sleep(for: .milliseconds(100))
        await st.loadContextBreakdown(model: "new")
        await first
        #expect(st.contextBreakdown?.consumers.map(\.name) == ["new"])
        #expect(st.contextBreakdown?.files.map(\.path) == ["a.swift"])
        #expect(!st.contextBreakdownLoading)
    }

    @Test func toggleAllStopsAtARefusalAndKeepsWhatTheServerTook() async throws {
        let s = Server { path, body in
            switch path {
            case "workspace/getPostCompactionState":
                return #"{"planPath":"/p/plan.md","trackedFilePaths":["/p/a","/p/b"],"excludedItems":["file:/p/a"]}"#
            case "workspace/setPostCompactionExclusion":
                return body["itemId"] as? String == "file:/p/b"
                    ? #"{"success":false,"error":"Workspace is compacting"}"#
                    : #"{"success":true,"data":null}"#
            default: return "{}"
            }
        }
        let st = store(s)
        await st.loadPostCompaction()
        let state = try #require(st.postCompaction)
        let all = [PostCompactionState.planItem] + state.trackedFilePaths.map(PostCompactionState.fileItem)
        await st.setExcluded(all, true)
        #expect(st.postCompaction?.excluded == ["plan", "file:/p/a"])
        #expect(st.postCompactionError == "Workspace is compacting")
        // The already excluded file is not sent again.
        let sent = s.calls.filter { $0.path == "workspace/setPostCompactionExclusion" }.compactMap { $0.body["itemId"] as? String }
        #expect(sent == ["plan", "file:/p/b"])
    }
}
