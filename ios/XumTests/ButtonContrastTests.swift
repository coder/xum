import SwiftUI
import Testing
import UIKit
@testable import Xum

/// The app root tints every control with `contentPrimary`, which is white in the dark theme. A
/// filled button must still show its label: the system prominent style draws a white label on
/// the tint, so a bare one was a white pill with no visible text.
@MainActor
struct ButtonContrastTests {
    @Test(arguments: [UIUserInterfaceStyle.dark, .light])
    func primaryActionLabelIsReadableUnderTheAppTint(style: UIUserInterfaceStyle) throws {
        for size in [ControlSize.small, .regular, .large] {
            let image = try render(Button("Apply update") {}.primaryActionStyle(controlSize: size), style: style)
            let contrast = try #require(labelContrast(image))
            #expect(contrast >= 4.5, "\(size) in \(style == .dark ? "dark" : "light"): \(contrast)")
        }
    }

    /// Disabled is the same button at half opacity. The system style's disabled fill was black
    /// under the black label in the dark theme, so a disabled Continue showed no text.
    @Test(arguments: [UIUserInterfaceStyle.dark, .light])
    func disabledPrimaryActionStillShowsItsLabel(style: UIUserInterfaceStyle) throws {
        for size in [ControlSize.small, .regular, .large] {
            let image = try render(Button("Continue") {}.primaryActionStyle(controlSize: size).disabled(true), style: style)
            let contrast = try #require(labelContrast(image))
            #expect(contrast >= 1.8, "\(size) in \(style == .dark ? "dark" : "light"): \(contrast)")
        }
    }

    private func render(_ button: some View, style: UIUserInterfaceStyle) throws -> CGImage {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 320, height: 120)
        window.overrideUserInterfaceStyle = style
        let root = button
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(XumColor.surfaceSecondary)
            .tint(XumColor.contentPrimary)
        window.rootViewController = UIHostingController(rootView: root)
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        let image = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
            _ = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        return try #require(image.cgImage)
    }

    /// The contrast between the button's fill and its label, read from the capsule's middle so
    /// the anti-aliased rim against the screen never counts as text.
    private func labelContrast(_ image: CGImage) -> CGFloat? {
        let (w, h) = (image.width, image.height)
        var px = [UInt8](repeating: 0, count: w * h * 4)
        let drawn = px.withUnsafeMutableBytes { buffer -> Bool in
            guard let ctx = CGContext(data: buffer.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return false }
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        guard drawn else { return nil }
        func lum(_ x: Int, _ y: Int) -> CGFloat {
            let i = (y * w + x) * 4
            func lin(_ c: UInt8) -> CGFloat {
                let v = CGFloat(c) / 255
                return v <= 0.03928 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * lin(px[i]) + 0.7152 * lin(px[i + 1]) + 0.0722 * lin(px[i + 2])
        }
        let screen = lum(0, 0)
        var rows: [Int] = []
        for y in 0..<h where (0..<w).contains(where: { abs(lum($0, y) - screen) > 0.01 }) { rows.append(y) }
        guard let top = rows.first, let bottom = rows.last else { return nil }
        let mid = (top + bottom) / 2
        guard let left = (0..<w).first(where: { abs(lum($0, mid) - screen) > 0.01 }),
              let right = (0..<w).last(where: { abs(lum($0, mid) - screen) > 0.01 }) else { return nil }
        let height = bottom - top
        let (x0, x1) = (left + height / 2, right - height / 2)
        let (y0, y1) = (top + height / 5, bottom - height / 5)
        guard x1 > x0, y1 > y0 else { return nil }
        var values: [CGFloat] = []
        for y in y0..<y1 { for x in x0..<x1 { values.append(lum(x, y)) } }
        let fill = values.reduce(into: [CGFloat: Int]()) { $0[($1 * 200).rounded() / 200, default: 0] += 1 }
            .max { $0.value < $1.value }!.key
        let label = values.sorted { abs($0 - fill) < abs($1 - fill) }[values.count * 97 / 100]
        return (max(fill, label) + 0.05) / (min(fill, label) + 0.05)
    }
}
