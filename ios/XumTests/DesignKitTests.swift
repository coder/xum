import SwiftUI
import Testing
import UIKit
@testable import Xum

@MainActor
struct DesignKitTests {
    /// Every text style renders in a bundled face; a missing or misnamed file would fall back to
    /// the system font without an error.
    @Test func bundledFacesRegister() {
        #expect(XumFonts.register())
        for face in XumFonts.Face.allCases {
            #expect(XumFonts.fileURL(face) != nil, "\(face.rawValue) is not in the bundle")
            #expect(UIFont(name: face.rawValue, size: 12)?.fontName == face.rawValue)
        }
        for style in XumTextStyle.allCases {
            #expect(style.uiFont?.fontName == style.spec.face.rawValue)
        }
    }

    /// Tokens follow the appearance setting, and text stays readable on the screen background in
    /// both: a token that ignored the trait would keep its dark value on a white screen.
    @Test func tokensResolvePerAppearance() {
        let light = UITraitCollection(userInterfaceStyle: .light)
        let dark = UITraitCollection(userInterfaceStyle: .dark)
        func luminance(_ color: Color, _ traits: UITraitCollection) -> CGFloat {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            UIColor(color).resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
            func lin(_ c: CGFloat) -> CGFloat { c <= 0.03928 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
            return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
        }
        func contrast(_ a: Color, _ b: Color, _ traits: UITraitCollection) -> CGFloat {
            let (x, y) = (luminance(a, traits), luminance(b, traits))
            return (max(x, y) + 0.05) / (min(x, y) + 0.05)
        }
        for token in [XumColor.surfacePrimary, XumColor.surfaceSecondary, XumColor.contentPrimary, XumColor.contentSecondary, XumColor.contentLink] {
            #expect(luminance(token, light) != luminance(token, dark))
        }
        for traits in [light, dark] {
            #expect(contrast(XumColor.contentPrimary, XumColor.surfacePrimary, traits) >= 7)
            #expect(contrast(XumColor.contentSecondary, XumColor.surfaceSecondary, traits) >= 4.5)
            #expect(contrast(XumColor.contentInvert, XumColor.surfaceInvertPrimary, traits) >= 7)
        }
    }

    /// The row glyph's state precedence: a running turn wins over a pending question, which wins
    /// over finished todos.
    @Test func statusPrecedence() {
        #expect(StatusAppearance.listMark(streaming: true, attention: .question("q"), done: true, scratch: false) == .running)
        #expect(StatusAppearance.listMark(streaming: false, attention: .question("q"), done: true, scratch: false).label == "Waiting on you")
        #expect(StatusAppearance.listMark(streaming: false, attention: .error("e"), done: true, scratch: false) == .error)
        #expect(StatusAppearance.listMark(streaming: false, attention: nil, done: true, scratch: true).label == "Done")
        #expect(StatusAppearance.listMark(streaming: false, attention: nil, done: false, scratch: true).label == "Chat")
        #expect(StatusAppearance.listMark(streaming: false, attention: nil, done: false, scratch: false) == .idle)
    }

    /// The row mark follows the web's precedence: real work, then what needs you, then an armed
    /// watcher, then a heartbeat, and only then the quiet states.
    @Test func rowMarkPrecedence() {
        func row(streaming: Bool = false, monitors: Int = 0, heartbeat: Bool = false, attention: Attention? = nil) -> String {
            guard case .object(var o) = workspaceJSON("w") else { fatalError() }
            o["heartbeat"] = ["enabled": .bool(heartbeat)]
            let activity = WorkspaceActivity(json: ["streaming": .bool(streaming), "activeBashMonitorCount": .number(Double(monitors))])
            let text = WorkspaceRow(workspace: Workspace(json: .object(o))!, activity: activity, attention: attention).accessibilityText
            return text.components(separatedBy: ", ")[1]
        }
        #expect(row(streaming: true, monitors: 1, heartbeat: true) == "Running")
        #expect(row(monitors: 1, heartbeat: true, attention: .question("q")) == "Waiting on you")
        #expect(row(monitors: 2, heartbeat: true) == "Watching")
        #expect(row(heartbeat: true) == "Heartbeat on")
        #expect(row() == "Idle")
    }

    /// The live dot pulses on the web's 1.8 s cycle in phase with the clock however often its row
    /// rejoins the window, glows only when asked, and holds still with Reduce Motion.
    @Test func pulseDotKeepsOneSteadyPulseAcrossWindows() throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let view = PulseDotView(frame: CGRect(x: 0, y: 0, width: 10, height: 10))
        view.configure(color: .blue, glow: false, pulsing: true)
        #expect(view.dot.shadowOpacity == 0)
        #expect(view.dot.animationKeys() == nil)

        for _ in 0..<3 {
            window.addSubview(view)
            let keys = try #require(view.dot.animationKeys())
            #expect(keys.count == 1)
            let pulse = try #require(view.dot.animation(forKey: keys[0]) as? CAKeyframeAnimation)
            #expect(pulse.keyPath == "opacity")
            #expect(pulse.values as? [Double] == [1, 0.35, 1])
            #expect(pulse.duration == 1.8)
            #expect(pulse.repeatCount == .infinity)
            let phase = pulse.beginTime.truncatingRemainder(dividingBy: 1.8)
            #expect(min(phase, 1.8 - phase) < 1e-6)
            view.removeFromSuperview()
            #expect(view.dot.animationKeys() == nil)
        }

        window.addSubview(view)
        view.configure(color: .green, glow: true, pulsing: false)
        #expect(view.dot.shadowOpacity > 0)
        #expect(view.dot.animationKeys() == nil)
    }

    /// The spinner turns once a second at a constant speed however often its row leaves and
    /// rejoins the window: each return replaces the turn with one in phase with the clock instead
    /// of stacking or restarting it, which made the glyph speed up and slow down.
    @Test func spinnerKeepsOneSteadyTurnAcrossWindows() throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let view = SpinnerArcView(frame: CGRect(x: 0, y: 0, width: 16, height: 16))
        view.configure(color: .red, lineWidth: 2, inset: 2, spinning: true)
        let arc = try #require(view.layer.sublayers?.first)
        #expect(arc.animationKeys() == nil)

        func expectOneSteadyTurn() throws {
            let keys = try #require(arc.animationKeys())
            #expect(keys.count == 1)
            let turn = try #require(arc.animation(forKey: keys[0]) as? CABasicAnimation)
            #expect(turn.keyPath == "transform.rotation.z")
            // No timing function is linear pacing.
            #expect(turn.timingFunction == nil)
            #expect(turn.duration == 1)
            #expect(turn.repeatCount == .infinity)
            #expect(turn.beginTime.truncatingRemainder(dividingBy: 1) == 0)
        }

        for _ in 0..<3 {
            window.addSubview(view)
            try expectOneSteadyTurn()
            view.removeFromSuperview()
            #expect(arc.animationKeys() == nil)
        }

        window.addSubview(view)
        view.configure(color: .red, lineWidth: 2, inset: 2, spinning: false)
        #expect(arc.animationKeys() == nil)
    }
}
