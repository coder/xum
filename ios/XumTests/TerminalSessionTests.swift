import Foundation
import Testing
@testable import Xum

@MainActor
@Suite(.timeLimit(.minutes(1)))
struct TerminalSessionTests {
    private final class Shell {
        let output = AsyncThrowingStream<Data, Error>.makeStream()
        let exit = AsyncThrowingStream<Data, Error>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        var writes: [JSONValue] = []
        var sizes: [JSONValue] = []
        var sizeAtAttach: JSONValue?

        var client: APIClient {
            let transport = HTTPTransport(stream: { request in
                let stream = await self.open(request)
                return (stream, Self.response(request))
            }, send: { request in
                try await self.accept(request)
                return (Data(), Self.response(request))
            })
            return APIClient(baseURL: URL(string: "http://127.0.0.1:1/")!, credential: nil, transport: transport)
        }

        func open(_ request: URLRequest) -> AsyncThrowingStream<Data, Error> {
            if request.url?.lastPathComponent == "attach" {
                sizeAtAttach = sizes.last
                return output.stream
            }
            return exit.stream
        }

        nonisolated static func response(_ request: URLRequest) -> HTTPURLResponse {
            HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        }

        func accept(_ request: URLRequest) async throws {
            let body = try #require(request.httpBody.flatMap(JSONValue.parse))
            switch request.url?.lastPathComponent {
            case "resize": sizes.append(body)
            case "sendInput":
                writes.append(body)
                if writes.count == 1 { for await _ in release.stream { break } }
            default: Issue.record("Unexpected terminal operation")
            }
        }

        func emit(_ type: String, _ data: String) throws {
            let json = try JSONEncoder().encode(["type": type, "data": data])
            output.continuation.yield(Data("event: message\ndata: \(String(decoding: json, as: UTF8.self))\n\n".utf8))
        }
    }

    @Test func replayThenOutputAndOrderedWritesUntilExit() async throws {
        let shell = Shell(), session = TerminalSession()
        let task = Task { await session.connect(client: shell.client, id: "chosen") }
        defer { task.cancel() }
        session.view.resize(cols: 44, rows: 21)
        session.view.send(txt: "before attachment")
        try shell.emit("screenState", "start")
        try shell.emit("output", "\u{1B}[32m✓\u{1B}[0m\u{1B}[6n")
        func screen() -> String { String(decoding: session.view.getTerminal().getBufferAsData(), as: UTF8.self) }
        await eventually { screen().contains("start✓") }
        #expect(screen().contains("start✓"))
        #expect(shell.sizeAtAttach == ["sessionId": "chosen", "cols": 44, "rows": 21])
        session.view.send(txt: "echo ")
        await eventually { !shell.writes.isEmpty }
        session.view.send(txt: "café")
        session.view.send([13])
        session.sizeChanged(source: session.view, newCols: 47, newRows: 19)
        shell.release.continuation.yield()
        await eventually { shell.writes.count >= 2 }
        #expect(shell.writes == [["sessionId": "chosen", "data": "echo "], ["sessionId": "chosen", "data": "café\r"]])
        #expect(shell.sizes.last == ["sessionId": "chosen", "cols": 47, "rows": 19])
        shell.exit.continuation.yield(Data("event: message\ndata: 7\n\n".utf8))
        await eventually { session.status == .exited(7) }
        #expect(session.status == .exited(7))
        try shell.emit("output", "final")
        shell.output.continuation.finish()
        await task.value
        #expect(screen().contains("start✓final"))
        #expect(session.status == .exited(7))
        #expect(session.view.isUserInteractionEnabled)
        #expect(session.view.inputAccessoryView == nil)
    }

    @Test func earlyExitStillDisplaysTheSnapshotWithoutReopeningInput() async throws {
        let shell = Shell(), session = TerminalSession()
        session.view.resize(cols: 44, rows: 21)
        let task = Task { await session.connect(client: shell.client, id: "ended") }
        defer { task.cancel() }
        shell.exit.continuation.yield(Data("event: message\ndata: 3\n\n".utf8))
        await eventually { session.status == .exited(3) }
        try shell.emit("screenState", "completed")
        try shell.emit("output", " task")
        shell.output.continuation.finish()
        await task.value
        #expect(String(decoding: session.view.getTerminal().getBufferAsData(), as: UTF8.self).contains("completed task"))
        #expect(session.status == .exited(3))
        #expect(session.view.inputAccessoryView == nil)
    }

    @Test func droppedStreamCancelsOutstandingInputWithoutSendingTheQueuedReturn() async throws {
        let shell = Shell(), session = TerminalSession()
        let task = Task { await session.connect(client: shell.client, id: "a") }
        defer { task.cancel() }
        session.view.resize(cols: 46, rows: 24)
        try shell.emit("screenState", "")
        await eventually { session.status == .live }
        session.view.send(txt: "ls")
        await eventually { !shell.writes.isEmpty }
        session.view.send([13])
        shell.output.continuation.finish(throwing: URLError(.networkConnectionLost))
        await task.value
        guard case .disconnected = session.status else { Issue.record("Expected disconnection"); return }
        #expect(shell.writes == [["sessionId": "a", "data": "ls"]])
        #expect(session.view.isUserInteractionEnabled)
        #expect(session.view.inputAccessoryView == nil)
    }
}
