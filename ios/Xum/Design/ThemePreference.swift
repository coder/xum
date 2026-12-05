import Synchronization
import SwiftUI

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

    private static let current = Mutex(XumPalette.coder)

    /// Read by the dynamic color providers, which run on SwiftUI's render thread.
    static var active: XumPalette {
        get { current.withLock { $0 } }
        set { current.withLock { $0 = newValue } }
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
        // The palette is read when a dynamic color resolves, so set it before this body's
        // children render; a new identity re-resolves every color (SwiftUI only redraws a view
        // whose inputs changed). Navigation state lives in AppModel, so the rebuild keeps it.
        XumPalette.active = theme.palette
        return content
            .id(theme.palette)
            .preferredColorScheme(theme.colorScheme)
            .environment(\.xumTheme, theme)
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