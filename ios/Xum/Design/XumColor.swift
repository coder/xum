import SwiftUI
import UIKit

/// The Coder web tokens as coder/coder `/agents` uses them, named after the web tokens. Dark
/// values match the Coder Agents iOS app (`CoderColor.swift`, its DECISIONS O1); that app is dark
/// only, so light values come from the same tokens in coder/coder `site/src/index.css` (`:root`),
/// which keeps both themes on one palette instead of inventing a light pass.
/// Dynamic colors resolve on SwiftUI's async render thread, so these must not be MainActor
/// isolated (the default here); an isolated provider closure traps in `dispatch_assert_queue`.
nonisolated enum XumColor {
    static let surfacePrimary = dyn(0x09090B, light: 0xFFFFFF, flexoki: (0x100F0F, light: 0xFFFCF0))
    static let surfaceSecondary = dyn(0x18181B, light: 0xF4F4F5, flexoki: (0x1C1B1A, light: 0xF8F5E8))
    static let surfaceTertiary = dyn(0x27272A, light: 0xE4E4E7, flexoki: (0x282726, light: 0xF2F0E5))
    static let surfaceQuaternary = dyn(0x3F3F46, light: 0xD4D4D8, flexoki: (0x343331, light: 0xDAD8CE))
    static let surfaceInvertPrimary = dyn(0xE4E4E7, light: 0x27272A, flexoki: (0xCECDC3, light: 0x282726))
    static let border = dyn(0x27272A, light: 0xE4E4E7, flexoki: (0x343331, light: 0xDAD8CE))
    static let borderSecondary = dyn(0x3F3F46, light: 0xA1A1AA, flexoki: (0x403E3C, light: 0xCECDC3))
    static let borderControl = dyn(0x71717A, light: 0x71717A, flexoki: (0x878580, light: 0x6F6E69))
    static let contentPrimary = dyn(0xFFFFFF, light: 0x09090B, flexoki: (0xFFFCF0, light: 0x100F0F))
    static let contentSecondary = dyn(0xA1A1AA, light: 0x52525B, flexoki: (0x9F9D96, light: 0x575653))
    static let contentDisabled = dyn(0x3F3F46, light: 0xA1A1AA, flexoki: (0x403E3C, light: 0xB7B5AC))
    static let contentInvert = dyn(0x09090B, light: 0xFAFAFA, flexoki: (0x100F0F, light: 0xFFFCF0))
    /// Links and focus rings, the only hue in the chrome.
    static let contentLink = dyn(0x61A6FA, light: 0x2463EB, flexoki: (0x66A0C8, light: 0x205EA6))
    static let success = dyn(0x21C45D, light: 0x157F3C, flexoki: (0x879A39, light: 0x4D6008))
    static let warning = dyn(0xFDBA72, light: 0xFB923C, flexoki: (0xD0A215, light: 0xAD8301))
    static let destructive = dyn(0xF87272, light: 0xDC2626, flexoki: (0xD14D41, light: 0xAF3029))
    static let gitAddedBright = dyn(0x21C45D, light: 0x157F3C, flexoki: (0x879A39, light: 0x66800B))
    static let gitDeletedBright = dyn(0xF87272, light: 0xBA1C1C, flexoki: (0xD14D41, light: 0xAF3029))
    static let gitMergedBright = dyn(0xBF83FC, light: 0x7E22CE, flexoki: (0x8B7EC8, light: 0x5E409D))
    static let gitAdded = dyn(0x85EFAC, light: 0x157F3C, flexoki: (0xA0AF54, light: 0x4D6008))
    static let gitDeleted = dyn(0xFCA6A6, light: 0xBA1C1C, flexoki: (0xE8705F, light: 0xAF3029))
    static let gitModified = dyn(0xFDBA72, light: 0xC03F0C, flexoki: (0xDA702C, light: 0xBC5215))
    static let surfaceGitAdded = dyn(0x1F2F1F, light: 0xDEFCE9, flexoki: (0x1A1E0C, light: 0xEDEECF))
    static let surfaceGitDeleted = dyn(0x382423, light: 0xFEE1E1, flexoki: (0x261312, light: 0xFFE1D5))
    static let highlightSky = dyn(0xA6E8F2, light: 0x16495A, flexoki: (0x3AA99F, light: 0x24837B))
    static let borderWarning = dyn(0xFDBA74, light: 0xFDBA74, flexoki: (0xD0A215, light: 0xAD8301))
    /// The web's `--color-backgrounded`: background processes and the watching (armed monitor) dot.
    static let backgrounded = dyn(0x3CA7DD, light: 0x269DD9, flexoki: (0x3AA99F, light: 0x24837B))
    static let surfaceGreen = dyn(0x052E16, light: 0xBBF7D0, flexoki: (0x1A1E0C, light: 0xEDEECF))
    static let surfaceSky = dyn(0x0A2833, light: 0xD0EFF6, flexoki: (0x101F1D, light: 0xDDF1E4))
    static let surfaceGrey = dyn(0x18181B, light: 0xF4F4F5, flexoki: (0x1C1B1A, light: 0xF8F5E8))
    static let surfaceOrange = dyn(0x451507, light: 0xFFEDD6, flexoki: (0x27180E, light: 0xFFE7CE))
    static let surfaceDestructive = dyn(0x430A0A, light: 0xFEE1E1, flexoki: (0x261312, light: 0xFFE1D5))
    /// `syntax-key` and `syntax-string`: keywords and string literals in code.
    static let syntaxKey = dyn(0x9ADBFE, light: 0x0451A4, flexoki: (0x4385BE, light: 0x205EA6))
    static let syntaxString = dyn(0xCE9278, light: 0xA21515, flexoki: (0x3AA99F, light: 0x24837B))

    /// Xum's agent colors (the desktop's mode dots), which Coder has no token for. They mark a
    /// mode next to its name, never as the only signal.
    static let agentPlan = dyn(0x73A9E3, light: 0x1F66AD, flexoki: (0x4385BE, light: 0x205EA6))
    static let agentExec = dyn(0x9747FF, light: 0x7511E2, flexoki: (0x8B7EC8, light: 0x5E409D))
    static let agentAsk = dyn(0x6E5CFF, light: 0x6E5CFF, flexoki: (0x6E5CFF, light: 0x6E5CFF))
    static let agentExplore = dyn(0x0E9AA7, light: 0x0E9AA7, flexoki: (0x3AA99F, light: 0x24837B))

    /// The faint fill of composer chips and round buttons: white over the dark composer, ink
    /// over the light one.
    static func overlay(_ opacity: Double) -> Color {
        Color(uiColor: UIColor { $0.userInterfaceStyle == .dark
            ? UIColor.white.withAlphaComponent(opacity)
            : UIColor(hex: $0.xumPalette == .flexoki ? 0x100F0F : 0x09090B).withAlphaComponent(opacity * 0.6)
        })
    }

    /// `flexoki` holds the web's flexoki-dark and flexoki-light values (src/browser/styles/globals.css),
    /// mapped onto these Coder token names; the `XumPaletteTrait` picks the family when the color resolves.
    private static func dyn(_ dark: Int, light: Int, flexoki: (dark: Int, light: Int)) -> Color {
        Color(uiColor: UIColor {
            let isDark = $0.userInterfaceStyle == .dark
            return $0.xumPalette == .flexoki
                ? UIColor(hex: isDark ? flexoki.dark : flexoki.light)
                : UIColor(hex: isDark ? dark : light)
        })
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

    static let readableWidth: CGFloat = 720
    static let todoChipWidth: CGFloat = 320
    static let tableCellWidthRegular: CGFloat = 360
    static let userBubbleMaximum: CGFloat = 520
    static let userBubbleFraction: CGFloat = 0.75

    static func readableInset(in width: CGFloat) -> CGFloat {
        max(listMargin, (width - readableWidth) / 2)
    }

    static func userBubbleWidth(in width: CGFloat) -> CGFloat {
        min(userBubbleMaximum, width * userBubbleFraction)
    }

    static let cardRadius: CGFloat = 16
    /// A notice is often a list row of its own. iOS rounds an inset grouped section by 26 pt and
    /// clips the row to it, so a card with smaller corners loses its outline there.
    static let noticeRadius: CGFloat = 26
    static let tileRadius: CGFloat = 8
    static let tileSmallRadius: CGFloat = 6
    static let codeRadius: CGFloat = 6

    static let touchTarget: CGFloat = 44
    static let eventRowPadding: CGFloat = 10
    static let eventCompactBelow: CGFloat = 600
    static let eventTitleSize: CGFloat = 15
    static let eventTitleSpacing: CGFloat = 1
    static let eventPillPadding: CGFloat = 7
    static let eventContentLimit: CGFloat = 320
    static let eventThreadWidth: CGFloat = 2
    static let rowMinHeight: CGFloat = 56
    static let tileSize: CGFloat = 36
    static let listTileSize: CGFloat = 28
    static let statusGlyph: CGFloat = 20
    static let statusDot: CGFloat = 9
    static let sendButton: CGFloat = 44

    static func chatBarSolidStop(bar: CGFloat) -> CGFloat {
        bar / (bar + space12)
    }

    static let compactBarSpacing: CGFloat = 2
    static let shortWindow: CGFloat = 700

    static let narrowSidebarWidth: CGFloat = 320
    static let sidebarMinWidth: CGFloat = 290
    static let sidebarIdealWidth: CGFloat = 360
    static let sidebarMaxWidth: CGFloat = 440

    static let sidebarChevronHeight: CGFloat = 18
    static let sidePanelWidth: CGFloat = 360
    static let chatColumnMinimum: CGFloat = 440

    static func shouldYieldSidebar(detailWidth: CGFloat) -> Bool {
        detailWidth > 0 && detailWidth < sidePanelWidth + chatColumnMinimum
    }
}

nonisolated extension UIColor {
    convenience init(hex: Int) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}
