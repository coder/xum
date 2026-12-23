import SwiftUI
import Testing
import WebKit
@testable import Xum

/// TestFlight feedback B6: a mermaid fence showed its source.
@MainActor
struct MermaidTests {
    private func draw(_ source: String, timeout: Duration = .seconds(30)) async -> (size: CGSize?, renderer: MermaidRenderer) {
        let renderer = MermaidRenderer(zoomable: false, timeout: timeout)
        let size = await withCheckedContinuation { c in
            var waiting: CheckedContinuation<CGSize?, Never>? = c
            renderer.onDraw = { waiting?.resume(returning: $0); waiting = nil }
            renderer.draw(.init(source: source, maxWidth: 360, style: MermaidLayout.style(EnvironmentValues()), zoomable: false))
        }
        return (size, renderer)
    }

    private func inPage(_ script: String, _ renderer: MermaidRenderer) async throws -> String {
        String(describing: try await renderer.view.callAsyncJavaScript(script, arguments: [:], in: nil, contentWorld: .defaultClient) ?? "nil")
    }

    private let flowchart = "flowchart RL\n  E[\"#1456 old support path removed: needs Kyle\"] --> D[\"#1455 entry\"]\n  D --> C[\"#1452 known issues\"]"

    @Test func aFlowchartIsDrawnWithItsLabels() async throws {
        let (size, renderer) = await draw(flowchart)
        let measured = try #require(size)
        #expect(measured.width > 50 && measured.height > 50)
        let text = try await inPage("return document.querySelector('svg').textContent.replace(/\\s+/g, ' ')", renderer)
        #expect(text.contains("#1456") && text.contains("#1452 known issues"))
    }

    @Test func aBrokenDiagramOrOneThatNeverFinishesFallsBackToItsSource() async {
        #expect(await draw("flowchart LR\n  A[unclosed --> B").size == nil)
        #expect(await draw("not a diagram").size == nil)
        #expect(await draw(flowchart, timeout: .zero).size == nil)
    }

    /// The page must stay inert even if a renderer bug let markup through.
    @Test func markupInTheDrawingCannotRunLoadOrNavigate() async throws {
        let (_, renderer) = await draw(flowchart)
        _ = try await inPage("""
        document.body.innerHTML = `<svg onload="document.title='ran'"></svg><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" onload="document.title='ran'" onerror="document.title='ran'">`;
        const s = document.createElement('script'); s.textContent = "document.title='ran'"; document.body.append(s);
        await new Promise(r => setTimeout(r, 300));
        """, renderer)
        #expect(try await inPage("return document.title + '|' + document.querySelector('img').naturalWidth", renderer) == "|0")
        _ = try await inPage("location.href = 'https://example.com/'; await new Promise(r => setTimeout(r, 300));", renderer)
        #expect(renderer.view.url?.absoluteString == "about:blank")
    }

    @Test func aWideColumnFitsTheDiagramAndANarrowOneScrollsIt() {
        let wide = CGSize(width: 1400, height: 600)
        #expect(MermaidLayout.displaySize(wide, width: 360) == wide)
        #expect(MermaidLayout.displaySize(wide, width: 700) == CGSize(width: 700, height: 300))
        #expect(MermaidLayout.displaySize(CGSize(width: 100, height: 80), width: 700) == CGSize(width: 100, height: 80))
        #expect(MermaidLayout.displaySize(CGSize(width: 100, height: 40_000), width: 360).height == 4000)
    }
}
