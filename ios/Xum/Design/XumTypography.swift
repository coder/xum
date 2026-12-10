import CoreText
import SwiftUI
import UIKit

/// Registers the bundled Geist faces. Call once at launch, before any view renders.
/// They register through CoreText at runtime rather than `UIAppFonts` because Info.plist is
/// generated from build settings and the file-synchronized group flattens resources into the
/// bundle root; registering by face keeps one list (`Face`) as the source of truth.
enum XumFonts {
    private static let registered: Bool = {
        var all = true
        for face in Face.allCases {
            guard let url = fileURL(face) else { all = false; continue }
            var error: Unmanaged<CFError>?
            if !CTFontManagerRegisterFontsForURL(url as CFURL, .process, &error) {
                // Already registered (a second scene, a test host) is fine.
                all = all && UIFont(name: face.rawValue, size: 12) != nil
            }
        }
        return all
    }()

    @discardableResult
    static func register() -> Bool { registered }

    /// Large navigation titles in the `title` style. SwiftUI has no modifier for the bar's own
    /// title font. Call after `register()`.
    static func styleNavigationTitles() {
        guard let large = XumTextStyle.title.uiFont, let inline = XumTextStyle.rowTitle.uiFont else { return }
        UINavigationBar.appearance().largeTitleTextAttributes = [.font: large]
        UINavigationBar.appearance().titleTextAttributes = [.font: inline.withSize(17)]
    }

    static func fileURL(_ face: Face) -> URL? {
        Bundle.main.url(forResource: face.rawValue, withExtension: "ttf")
            ?? Bundle.main.url(forResource: face.rawValue, withExtension: "ttf", subdirectory: "Fonts")
    }

    /// PostScript names, which are also the file names. The Coder app's display face (Lay
    /// Grotesk) and label face (FT System Mono) are commercial, so like that app's public
    /// checkout Xum renders them with their Geist counterparts.
    enum Face: String, CaseIterable, Sendable {
        case uiRegular = "Geist-Regular"
        case uiMedium = "Geist-Medium"
        case uiSemibold = "Geist-SemiBold"
        case codeRegular = "GeistMono-Regular"
        case codeMedium = "GeistMono-Medium"

        static let display = Face.uiMedium
        static let labelRegular = Face.codeRegular
        static let labelMedium = Face.codeMedium
    }
}

/// Text styles from Coder Agents docs/09, Typography. Each scales with Dynamic Type relative to
/// a system text style.
enum XumTextStyle: CaseIterable, Sendable {
    case display
    case title
    case heading
    case rowTitle
    case body
    case callout
    case caption
    case label
    case meta
    case code
    case codeTitle
    case codeBlock
    case markdownCode

    struct Spec: Sendable {
        var face: XumFonts.Face
        var size: CGFloat
        var relativeTo: Font.TextStyle
        /// CSS line height multiple, nil for the font's natural line height.
        var lineHeight: CGFloat?
        /// Tracking in em.
        var tracking: CGFloat
        var uppercase: Bool
    }

    var spec: Spec {
        switch self {
        case .display: Spec(face: .display, size: 40, relativeTo: .largeTitle, lineHeight: 1.05, tracking: 0, uppercase: false)
        case .title: Spec(face: .display, size: 32, relativeTo: .largeTitle, lineHeight: 1.1, tracking: 0, uppercase: false)
        case .heading: Spec(face: .display, size: 22, relativeTo: .title2, lineHeight: 1.15, tracking: 0, uppercase: false)
        case .rowTitle: Spec(face: .uiMedium, size: 16, relativeTo: .body, lineHeight: nil, tracking: 0, uppercase: false)
        case .body: Spec(face: .uiRegular, size: 16, relativeTo: .body, lineHeight: 1.45, tracking: 0, uppercase: false)
        case .callout: Spec(face: .uiRegular, size: 14, relativeTo: .subheadline, lineHeight: 1.4, tracking: 0, uppercase: false)
        case .caption: Spec(face: .uiRegular, size: 13, relativeTo: .footnote, lineHeight: 1.35, tracking: 0, uppercase: false)
        case .label: Spec(face: .labelMedium, size: 12, relativeTo: .caption, lineHeight: nil, tracking: 0.05, uppercase: true)
        case .meta: Spec(face: .labelRegular, size: 12, relativeTo: .caption, lineHeight: nil, tracking: -0.01, uppercase: false)
        case .code: Spec(face: .codeRegular, size: 13, relativeTo: .footnote, lineHeight: nil, tracking: 0, uppercase: false)
        case .codeTitle: Spec(face: .codeMedium, size: 16, relativeTo: .body, lineHeight: nil, tracking: 0, uppercase: false)
        case .codeBlock: Spec(face: .codeRegular, size: 12.5, relativeTo: .caption, lineHeight: 1.6, tracking: 0, uppercase: false)
        case .markdownCode: Spec(face: .codeRegular, size: 12, relativeTo: .caption, lineHeight: 20.0 / 12, tracking: 0, uppercase: false)
        }
    }

    var font: Font { Font.custom(spec.face.rawValue, size: spec.size, relativeTo: spec.relativeTo) }

    /// The style's face at an explicit size, still scaling with Dynamic Type.
    func font(size: CGFloat) -> Font { Font.custom(spec.face.rawValue, size: size, relativeTo: spec.relativeTo) }

    /// The style's font for UIKit, scaled for the current Dynamic Type size.
    var uiFont: UIFont? {
        guard let font = UIFont(name: spec.face.rawValue, size: spec.size) else { return nil }
        return UIFontMetrics(forTextStyle: spec.relativeTo.uiTextStyle).scaledFont(for: font)
    }

    /// Extra spacing between lines that turns the font's natural line height into the CSS line
    /// height, at the default size or at `size`.
    func extraLineSpacing(size: CGFloat? = nil) -> CGFloat {
        guard let multiple = spec.lineHeight else { return 0 }
        let pointSize = size ?? spec.size
        let ctFont = CTFontCreateWithName(spec.face.rawValue as CFString, pointSize, nil)
        let natural = CTFontGetAscent(ctFont) + CTFontGetDescent(ctFont) + CTFontGetLeading(ctFont)
        return max(0, pointSize * multiple - natural)
    }
}

/// Geist weights for places that need a face by weight (attributed runs, inline overrides).
extension Font {
    static func geist(_ size: CGFloat, weight: Font.Weight = .regular, relativeTo style: Font.TextStyle = .body) -> Font {
        let face: XumFonts.Face = switch weight {
        case .semibold, .bold, .heavy, .black: .uiSemibold
        case .medium: .uiMedium
        default: .uiRegular
        }
        return .custom(face.rawValue, size: size, relativeTo: style)
    }

    static func geistMono(_ size: CGFloat, weight: Font.Weight = .regular, relativeTo style: Font.TextStyle = .footnote) -> Font {
        let face: XumFonts.Face = weight == .regular || weight == .light ? .codeRegular : .codeMedium
        return .custom(face.rawValue, size: size, relativeTo: style)
    }
}

private extension Font.TextStyle {
    var uiTextStyle: UIFont.TextStyle {
        switch self {
        case .largeTitle: .largeTitle
        case .title: .title1
        case .title2: .title2
        case .title3: .title3
        case .headline: .headline
        case .subheadline: .subheadline
        case .callout: .callout
        case .footnote: .footnote
        case .caption: .caption1
        case .caption2: .caption2
        default: .body
        }
    }
}

private struct XumTextStyleModifier: ViewModifier {
    let style: XumTextStyle
    let size: CGFloat?
    @ScaledMetric private var lineSpacing: CGFloat

    init(style: XumTextStyle, size: CGFloat?) {
        self.style = style
        self.size = size
        _lineSpacing = ScaledMetric(wrappedValue: style.extraLineSpacing(size: size), relativeTo: style.spec.relativeTo)
    }

    func body(content: Content) -> some View {
        let pointSize = size ?? style.spec.size
        content
            .font(style.font(size: pointSize))
            .tracking(style.spec.tracking * pointSize)
            .textCase(style.spec.uppercase ? .uppercase : nil)
            .lineSpacing(lineSpacing)
    }
}

extension View {
    /// Applies a text style: face, tracking, case and line height. `size` overrides the style's
    /// point size where a design uses the same face at another size; it still scales.
    func textStyle(_ style: XumTextStyle, size: CGFloat? = nil) -> some View {
        modifier(XumTextStyleModifier(style: style, size: size))
    }
}
