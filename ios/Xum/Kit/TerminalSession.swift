import Observation
import SwiftTerm
import UIKit

@Observable final class TerminalSession: TerminalViewDelegate {
    enum Status: Equatable {
        case connecting, live, exited(Int), disconnected(String)
    }

    private(set) var status = Status.connecting
    private let writes = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
    private var input = ""
    private var size: (cols: Int, rows: Int)?

    @ObservationIgnored lazy var view: TerminalView = {
        let view = WorkspaceTerminalView(frame: .zero, font: .monospacedSystemFont(ofSize: 13, weight: .regular))
        view.getTerminal().setCursorStyle(.steadyBlock)
        view.terminalDelegate = self
        view.nativeBackgroundColor = .black
        view.nativeForegroundColor = .white
        view.caretColor = .systemGreen
        view.keyboardAppearance = .dark
        view.isUserInteractionEnabled = false
        return view
    }()

    func connect(client: APIClient, id: String) async {
        let body: JSONValue = ["sessionId": .string(id)]
        defer {
            _ = view.resignFirstResponder()
            view.terminalDelegate = nil
            view.inputAccessoryView = nil
            view.inputView = UIView(frame: .zero)
            view.allowMouseReporting = false
            view.isUserInteractionEnabled = true
            view.updateUiClosed()
            writes.continuation.finish()
        }
        do {
            for await _ in writes.stream {
                try await sendPendingSize(client, id)
                if size == nil { break }
            }
            try Task.checkCancellation()
            let code = try await withThrowingTaskGroup(of: Int.self) { group in
                group.addTask { try await self.read(client, body) }
                group.addTask { try await self.write(client, id) }
                group.addTask {
                    for try await code in await client.subscribe("terminal/onExit", body) {
                        guard let code = code.int else { throw APIError.decoding }
                        return code
                    }
                    throw URLError(.networkConnectionLost)
                }
                defer { group.cancelAll() }
                return try await group.next()
            }
            if !Task.isCancelled, let code { status = .exited(code) }
        } catch {
            if !Task.isCancelled {
                status = .disconnected((error as? APIError)?.errorDescription ?? "Terminal connection lost")
            }
        }
    }

    private func read(_ client: APIClient, _ body: JSONValue) async throws -> Int {
        for try await event in client.subscribe("terminal/attach", body) {
            try Task.checkCancellation()
            guard let data = event["data"]?.string else { throw APIError.decoding }
            switch (status, event["type"]?.string) {
            case (.connecting, "screenState"):
                view.feed(text: data)
                status = .live
                view.isUserInteractionEnabled = true
                _ = view.becomeFirstResponder()
            case (.live, "output"): view.feed(text: data)
            default: throw APIError.decoding
            }
        }
        throw URLError(.networkConnectionLost)
    }

    private func sendPendingSize(_ client: APIClient, _ id: String) async throws {
        try Task.checkCancellation()
        guard let size else { return }
        self.size = nil
        try await client.call("terminal/resize", [
            "sessionId": .string(id), "cols": .number(Double(size.cols)), "rows": .number(Double(size.rows)),
        ])
    }

    private func write(_ client: APIClient, _ id: String) async throws -> Int {
        for await _ in writes.stream {
            try await sendPendingSize(client, id)
            try Task.checkCancellation()
            if !input.isEmpty {
                let data = input
                input = ""
                try await client.call("terminal/sendInput", ["sessionId": .string(id), "data": .string(data)])
            }
        }
        throw CancellationError()
    }

    func send(source: TerminalView, data: ArraySlice<UInt8>) {
        guard status == .live else { return }
        input += String(decoding: data, as: UTF8.self)
        writes.continuation.yield()
    }

    func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        guard newCols > 0, newRows > 0 else { return }
        size = (newCols, newRows)
        writes.continuation.yield()
    }

    func setTerminalTitle(source: TerminalView, title: String) {}
    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
    func scrolled(source: TerminalView, position: Double) {}
    func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {}
    func clipboardCopy(source: TerminalView, content: Data) {}
}

private final class WorkspaceTerminalView: TerminalView {
    // The backend's headless terminal already replies to device queries, so this send
    // must stay empty or the reply would also go out as if it were user input.
    override func send(source: Terminal, data: ArraySlice<UInt8>) {}
    override func isProcessTrusted(source: Terminal) -> Bool { false }
}
