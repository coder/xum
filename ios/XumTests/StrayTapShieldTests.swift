import SwiftUI
import Testing
import UIKit
@testable import Xum

/// #3873: a tap that missed the composer's controls opened the tool row scrolled behind it.
@MainActor
struct StrayTapShieldTests {
    private final class Transcript: UIView {}
    private struct TranscriptView: UIViewRepresentable {
        let view: Transcript
        func makeUIView(context: Context) -> Transcript { view }
        func updateUIView(_ view: Transcript, context: Context) {}
    }

    /// The bottom stack's shape over a transcript: two chips, then a composer that takes no touches.
    private struct Screen: View {
        let transcript: Transcript
        let shielded: Bool

        var body: some View {
            let stack = VStack(spacing: ComposerBottomPadding.gap) {
                HStack(spacing: ComposerMetrics.spacing) {
                    ForEach(0..<2) { i in
                        Button {} label: { Color.clear.frame(width: 60, height: 32).composerChip(floating: true) }
                            .buttonStyle(.plain)
                            .frame(width: 80)
                    }
                    Spacer(minLength: 0)
                }
                .frame(height: 32)
                Color.clear.frame(height: 80).allowsHitTesting(false).strayTapEdge()
            }
            .padding(.horizontal, 12)
            .padding(.bottom, ComposerBottomPadding.gap)
            TranscriptView(view: transcript)
                .ignoresSafeArea()
                .overlay(alignment: .bottom) {
                    if shielded { stack.strayTapShield(bottomInset: 0) } else { stack }
                }
        }
    }

    /// Whether a tap at each point, up from the bottom edge, reaches the transcript.
    private func reaches(_ points: [CGPoint], shielded: Bool) throws -> [Bool] {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 600)
        let transcript = Transcript()
        let host = UIHostingController(rootView: Screen(transcript: transcript, shielded: shielded).ignoresSafeArea())
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        return points.map { p in
            window.hitTest(CGPoint(x: p.x, y: window.bounds.height - p.y), with: nil)?.isDescendant(of: transcript) == true
        }
    }

    @Test func tapsAroundTheComposerDoNotReachTheTranscript() throws {
        let below = CGPoint(x: 200, y: 4), inside = CGPoint(x: 200, y: 48), beside = CGPoint(x: 5, y: 48)
        let above = CGPoint(x: 300, y: 92), betweenChips = CGPoint(x: 95, y: 112)
        let besideChips = CGPoint(x: 330, y: 112), transcript = CGPoint(x: 200, y: 400)
        #expect(try reaches([below, inside, beside, above], shielded: false) == [true, true, true, true])
        #expect(try reaches([below, inside, beside, above, betweenChips], shielded: true) == [false, false, false, false, false])
        #expect(try reaches([besideChips, transcript], shielded: true) == [true, true])
    }
}
