import SwiftUI
import UIKit

/// The Coder web tokens as coder/coder `/agents` uses them, named after the web tokens. Dark
/// values match the Coder Agents iOS app (`CoderColor.swift`, its DECISIONS O1); that app is dark
/// only, so light values come from the same tokens in coder/coder `site/src/index.css` (`:root`),
/// which keeps both themes on one palette instead of inventing a light pass.
/// Dynamic colors resolve on SwiftUI's async render thread, so these must not be MainActor
/// isolated (the default here); an isolated provider closure traps in `dispatch_assert_queue`.
nonisolated enum XumColor {
    static let surfacePrimary = dyn(0x09090B, light: 0xFFFFFF)
    static let surfaceSecondary = dyn(0x18181B, light: 0xF4F4F5)
    static let surfaceTertiary = dyn(0x27272A, light: 0xE4E4E7)
    static let surfaceQuaternary = dyn(0x3F3F46, light: 0xD4D4D8)
    static let surfaceInvertPrimary = dyn(0xE4E4E7, light: 0x27272A)
    static let border = dyn(0x27272A, light: 0xE4E4E7)
    static let borderSecondary = dyn(0x3F3F46, light: 0xA1A1AA)
    static let borderControl = dyn(0x71717A, light: 0x71717A)
    static let contentPrimary = dyn(0xFFFFFF, light: 0x09090B)
    static let contentSecondary = dyn(0xA1A1AA, light: 0x52525B)
    static let contentDisabled = dyn(0x3F3F46, light: 0xA1A1AA)
    static let contentInvert = dyn(0x09090B, light: 0xFAFAFA)
    /// Links and focus rings, the only hue in the chrome.
    static let contentLink = dyn(0x61A6FA, light: 0x2463EB)
    static let success = dyn(0x21C45D, light: 0x157F3C)
    static let warning = dyn(0xFDBA72, light: 0xFB923C)
    static let destructive = dyn(0xF87272, light: 0xDC2626)
    static let gitAddedBright = dyn(0x21C45D, light: 0x157F3C)
    static let gitDeletedBright = dyn(0xF87272, light: 0xBA1C1C)
    static let gitMergedBright = dyn(0xBF83FC, light: 0x7E22CE)
    static let gitAdded = dyn(0x85EFAC, light: 0x157F3C)
    static let gitDeleted = dyn(0xFCA6A6, light: 0xBA1C1C)
    static let gitModified = dyn(0xFDBA72, light: 0xC03F0C)
    static let surfaceGitAdded = dyn(0x1F2F1F, light: 0xDEFCE9)
    static let surfaceGitDeleted = dyn(0x382423, light: 0xFEE1E1)
    static let highlightSky = dyn(0xA6E8F2, light: 0x16495A)
    static let borderWarning = dyn(0xFDBA74, light: 0xFDBA74)
    static let surfaceGreen = dyn(0x052E16, light: 0xBBF7D0)
    static let surfaceSky = dyn(0x0A2833, light: 0xD0EFF6)
    static let surfaceGrey = dyn(0x18181B, light: 0xF4F4F5)
    static let surfaceOrange = dyn(0x451507, light: 0xFFEDD6)
    static let surfaceDestructive = dyn(0x430A0A, light: 0xFEE1E1)
    /// `syntax-key` and `syntax-string`: keywords and string literals in code.
    static let syntaxKey = dyn(0x9ADBFE, light: 0x0451A4)
    static let syntaxString = dyn(0xCE9278, light: 0xA21515)

    /// Xum's agent colors (the desktop's mode dots), which Coder has no token for. They mark a
    /// mode next to its name, never as the only signal.
    static let agentPlan = dyn(0x73A9E3, light: 0x1F66AD)
    static let agentExec = dyn(0x9747FF, light: 0x7511E2)
    static let agentAsk = dyn(0x6E5CFF, light: 0x6E5CFF)
    static let agentExplore = dyn(0x0E9AA7, light: 0x0E9AA7)

    /// The faint fill of composer chips and round buttons: white over the dark composer, ink
    /// over the light one.
    static func overlay(_ opacity: Double) -> Color {
        Color(uiColor: UIColor { $0.userInterfaceStyle == .dark
            ? UIColor.white.withAlphaComponent(opacity)
            : UIColor(hex: 0x09090B).withAlphaComponent(opacity * 0.6)
        })
    }

    private static func dyn(_ dark: Int, light: Int) -> Color {
        Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
    }
}

/// Spacing, radius and size tokens (Coder Agents docs/09, Spacing, shape, material).
nonisolated enum XumMetrics {
    static let space4: CGFloat = 4
    static let space8: CGFloat = 8
    static let space12: CGFloat = 12
    static let space16: CGFloat = 16
    static let space20: CGFloat = 20
    static let space24: CGFloat = 24
    static let space32: CGFloat = 32
    static let space40: CGFloat = 40

    static let listMargin: CGFloat = 16
    static let onboardingMargin: CGFloat = 24

    static let cardRadius: CGFloat = 16
    static let tileRadius: CGFloat = 8
    static let tileSmallRadius: CGFloat = 6
    static let codeRadius: CGFloat = 6

    static let touchTarget: CGFloat = 44
    static let rowMinHeight: CGFloat = 56
    static let tileSize: CGFloat = 36
    static let listTileSize: CGFloat = 28
    static let avatarSize: CGFloat = 36
    static let statusGlyph: CGFloat = 20
    static let statusDot: CGFloat = 9
    static let sendButton: CGFloat = 44
}

nonisolated extension UIColor {
    convenience init(hex: Int) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}
