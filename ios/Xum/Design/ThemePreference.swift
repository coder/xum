import SwiftUI
import UIKit

/// The server's `appearance.theme` (src/common/types/userPreferences.ts), the web's five themes.
enum ServerTheme: String, CaseIterable, Hashable {
    case auto, light, dark
    case flexokiLight = "flexoki-light"
    case flexokiDark = "flexoki-dark"

    /// As the web's ThemeContext: a missing or unknown value is "auto".
    init(preference: String?) {
        self = preference.flatMap(ServerTheme.init(rawValue:)) ?? .auto
    }

    var label: String {
        switch self {
        case .auto: "Auto"
        case .light: "Light"
        case .dark: "Dark"
        case .flexokiLight: "Flexoki Light"
        case .flexokiDark: "Flexoki Dark"
        }
    }
}

/// This iPhone's appearance, persisted under `xum.appearance`. It is an override: by default the
/// app follows the server's theme, so the phone looks like Xum on the computer, and any other
/// choice replaces that theme on this device only. "system" is the raw value this setting used
/// before it could follow the server; it keeps meaning "follow the OS" (the web's Auto).
enum Appearance: String, CaseIterable, Hashable {
    case server
    case system, light, dark
    case flexokiLight = "flexoki-light"
    case flexokiDark = "flexoki-dark"

    static let storageKey = "xum.appearance"

    var label: String {
        switch self {
        case .server: "Match server"
        case .system: ServerTheme.auto.label
        case .light: ServerTheme.light.label
        case .dark: ServerTheme.dark.label
        case .flexokiLight: ServerTheme.flexokiLight.label
        case .flexokiDark: ServerTheme.flexokiDark.label
        }
    }

    /// The theme this override picks; nil follows the server's.
    var theme: ServerTheme? {
        switch self {
        case .server: nil
        case .system: .auto
        case .light: .light
        case .dark: .dark
        case .flexokiLight: .flexokiLight
        case .flexokiDark: .flexokiDark
        }
    }
}

/// The color family the tokens in `XumColor` resolve to.
nonisolated enum XumPalette: Hashable, Sendable {
    case coder, flexoki
}

/// The palette as a trait, so the dynamic colors read it from the trait collection they resolve
/// against and UIKit re-resolves them when it changes, as it does for light and dark, without
/// rebuilding the views (and the state) that use them.
nonisolated struct XumPaletteTrait: UITraitDefinition {
    static let defaultValue = XumPalette.coder
    static let affectsColorAppearance = true
    static let identifier = "com.coder.xum.palette"
}

nonisolated extension UITraitCollection {
    var xumPalette: XumPalette { self[XumPaletteTrait.self] }
}

nonisolated extension UIMutableTraits {
    var xumPalette: XumPalette {
        get { self[XumPaletteTrait.self] }
        set { self[XumPaletteTrait.self] = newValue }
    }
}

/// Bridges the SwiftUI environment value to the trait, in every hosting controller (sheets too).
nonisolated struct XumPaletteKey: EnvironmentKey, UITraitBridgedEnvironmentKey {
    static let defaultValue = XumPalette.coder
    static func read(from traitCollection: UITraitCollection) -> XumPalette { traitCollection.xumPalette }
    static func write(to mutableTraits: inout UIMutableTraits, value: XumPalette) { mutableTraits.xumPalette = value }
}

extension EnvironmentValues {
    var xumPalette: XumPalette {
        get { self[XumPaletteKey.self] }
        set { self[XumPaletteKey.self] = newValue }
    }
}

/// What the app shows: a forced scheme (nil follows the OS) and a palette.
struct ResolvedTheme: Equatable {
    var colorScheme: ColorScheme?
    var palette: XumPalette

    /// The override wins; "Match server" (or an unreadable stored value) uses the server's
    /// theme, which is "auto" until its config loads.
    static func resolve(serverTheme: String?, override: String?) -> ResolvedTheme {
        let theme = override.flatMap(Appearance.init(rawValue:))?.theme ?? ServerTheme(preference: serverTheme)
        switch theme {
        case .auto: return ResolvedTheme(colorScheme: nil, palette: .coder)
        case .light: return ResolvedTheme(colorScheme: .light, palette: .coder)
        case .dark: return ResolvedTheme(colorScheme: .dark, palette: .coder)
        case .flexokiLight: return ResolvedTheme(colorScheme: .light, palette: .flexoki)
        case .flexokiDark: return ResolvedTheme(colorScheme: .dark, palette: .flexoki)
        }
    }
}

private struct ThemeModifier: ViewModifier {
    let theme: ResolvedTheme

    func body(content: Content) -> some View {
        content
            .preferredColorScheme(theme.colorScheme)
            .environment(\.xumPalette, theme.palette)
            .environment(\.xumTheme, theme)
            // The environment reaches only this hosting controller's traits: an open sheet (its
            // own controller) kept the old palette. The scene's traits reach every window and
            // presentation, and the bridge reads them back into each one's environment.
            .onChange(of: theme.palette, initial: true) { _, palette in
                for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
                    scene.traitOverrides.xumPalette = palette
                }
            }
    }
}

/// A sheet presented in the same update that changes the root's scheme (a launch-behavior
/// sheet as the config loads) kept the old scheme, so presentations state the scheme too.
private struct PresentationThemeModifier: ViewModifier {
    @Environment(\.xumTheme) private var theme

    func body(content: Content) -> some View {
        content.preferredColorScheme(theme.colorScheme)
    }
}

extension EnvironmentValues {
    @Entry var xumTheme = ResolvedTheme(colorScheme: nil, palette: .coder)
}

extension View {
    /// Applies the resolved theme: its scheme (nil follows the system) and palette.
    func xumTheme(_ theme: ResolvedTheme) -> some View {
        modifier(ThemeModifier(theme: theme))
    }

    /// The root's theme scheme on a sheet or cover's content.
    func xumPresentationTheme() -> some View {
        modifier(PresentationThemeModifier())
    }
}