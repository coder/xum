import Foundation

/// The flat list's project identity on each root row (ProjectSidebar.tsx buildProjectBadge,
/// ProjectAvatar.tsx): a name, the color its avatar is tinted from and an optional icon.
struct ProjectBadge: Equatable, Sendable {
    var name: String
    /// "#rrggbb".
    var color: String
    /// The project's stored lucide icon name (src/common/constants/projectIcons.ts).
    var icon: String?

    /// getFlatProjectBadge: scratch and multi-project chats get neutral badges; a sub-project
    /// row is "Parent / Sub" in the parent's color and icon unless it has a color of its own.
    static func of(_ w: Workspace, configs: [String: JSONValue]) -> ProjectBadge {
        if w.isScratch { return ProjectBadge(name: "Scratch", color: ProjectColors.defaultColor) }
        if (w.raw["projects"]?.array?.count ?? 0) > 1 { return ProjectBadge(name: "Multi-project", color: ProjectColors.defaultColor) }
        let parent = project(w.projectPath, configs: configs)
        if let sub = w.raw["subProjectPath"]?.string, let config = configs[sub],
           config["parentProjectPath"]?.string == w.projectPath {
            return ProjectBadge(name: "\(parent.name) / \(displayName(sub, config))",
                                color: ProjectColors.resolve(config["color"]?.string, fallback: parent.color), icon: parent.icon)
        }
        return parent
    }

    static func project(_ path: String, configs: [String: JSONValue]) -> ProjectBadge {
        let config = configs[path]
        let name = config?["displayName"]?.string ?? basename(path)
        return ProjectBadge(name: name, color: ProjectColors.resolve(config?["color"]?.string, fallback: ProjectColors.hashed(name)),
                            icon: config?["icon"]?.string)
    }

    /// getProjectDisplayName.
    private static func displayName(_ path: String, _ config: JSONValue?) -> String {
        let trimmed = config?["displayName"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? basename(path) : trimmed
    }

    private static func basename(_ path: String) -> String {
        path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path
    }

    /// getProjectMonogram: the first letter or digit, uppercased, with up to two marks.
    var monogram: String {
        let name = name.precomposedStringWithCanonicalMapping
        guard let i = name.unicodeScalars.firstIndex(where: { CharacterSet.letters.contains($0) || CharacterSet.decimalDigits.contains($0) })
        else { return "#" }
        var scalars = String.UnicodeScalarView([name.unicodeScalars[i]])
        for s in name.unicodeScalars[name.unicodeScalars.index(after: i)...].prefix(2) {
            guard CharacterSet.nonBaseCharacters.contains(s) else { break }
            scalars.append(s)
        }
        return String(scalars).uppercased().precomposedStringWithCanonicalMapping
    }
}

/// projectAvatarColors.ts: avatar tints computed in OKLCH so every hue reads at 4.5:1.
enum ProjectColors {
    /// SECTION_COLOR_PALETTE.
    static let palette: [(name: String, hex: String)] = [
        ("Gray", "#6b7280"), ("Slate", "#64748b"), ("Blue", "#5a9bd4"), ("Cyan", "#22d3ee"), ("Teal", "#4ab5a7"),
        ("Green", "#4caf7c"), ("Yellow", "#d9b836"), ("Orange", "#e5853a"), ("Red", "#e54545"), ("Pink", "#d465a5"),
    ]
    static let defaultColor = palette[0].hex

    enum Mode { case dark, light }
    typealias RGB = (r: Double, g: Double, b: Double)
    private struct OKLCH { var l: Double, c: Double, h: Double }

    /// resolveProjectAvatarColor over resolveSectionColor.
    static func resolve(_ configured: String?, fallback: String) -> String {
        guard let configured, !configured.isEmpty else { return fallback }
        let t = configured.trimmingCharacters(in: .whitespacesAndNewlines)
        if let p = palette.first(where: { $0.name.lowercased() == t.lowercased() }) { return p.hex }
        let hex = t.hasPrefix("#") ? String(t.dropFirst()) : ""
        guard hex.allSatisfy(\.isHexDigit) else { return defaultColor }
        switch hex.count {
        case 3: return "#" + hex.map { "\($0)\($0)" }.joined().lowercased()
        case 6: return "#" + hex.lowercased()
        case 8: return "#" + hex.prefix(6).lowercased()
        default: return defaultColor
        }
    }

    /// getHashedProjectColor: an FNV-1a hue at a fixed tone.
    static func hashed(_ name: String) -> String {
        var hash: UInt32 = 0x811c9dc5
        for s in name.unicodeScalars {
            hash ^= s.value
            hash = hash &* 0x01000193
        }
        return hex(rgb(OKLCH(l: 0.68, c: 0.12, h: Double(hash % 360) * .pi / 180)))
    }

    /// getProjectAvatarColors: (background, foreground) as "#rrggbb".
    static func avatar(_ baseHex: String, mode: Mode) -> (background: String, foreground: String) {
        let base = oklch(parse(baseHex) ?? (128, 128, 128))
        let (bgL, bgMaxC, letterL0, letterMaxC, step) = mode == .dark ? (0.28, 0.045, 0.81, 0.1, 0.01) : (0.94, 0.04, 0.45, 0.12, -0.01)
        let background = hex(rgb(OKLCH(l: bgL, c: min(base.c * 0.3, bgMaxC), h: base.h)))
        let letterC = min(base.c, letterMaxC)
        var letterL = letterL0
        var foreground = hex(rgb(OKLCH(l: letterL, c: letterC, h: base.h)))
        while contrast(foreground, background) < 4.5, letterL > 0, letterL < 1 {
            letterL = min(1, max(0, letterL + step))
            foreground = hex(rgb(OKLCH(l: letterL, c: letterC, h: base.h)))
        }
        return (background, foreground)
    }

    static func parse(_ hex: String) -> RGB? {
        let h = hex.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "#", with: "")
        guard h.count == 6, let v = UInt32(h, radix: 16) else { return nil }
        return (Double((v >> 16) & 255), Double((v >> 8) & 255), Double(v & 255))
    }

    static func contrast(_ a: String, _ b: String) -> Double {
        guard let x = parse(a), let y = parse(b) else { return 1 }
        let (la, lb) = (luminance(x), luminance(y))
        return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
    }

    private static func hex(_ c: RGB) -> String {
        String(format: "#%02x%02x%02x", Int(c.r), Int(c.g), Int(c.b))
    }

    private static func toLinear(_ v: Double) -> Double {
        let c = v / 255
        return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
    }

    private static func toSRGB(_ v: Double) -> Double {
        (v <= 0.0031308 ? v * 12.92 : 1.055 * pow(v, 1 / 2.4) - 0.055) * 255
    }

    private static func luminance(_ c: RGB) -> Double {
        0.2126 * toLinear(c.r) + 0.7152 * toLinear(c.g) + 0.0722 * toLinear(c.b)
    }

    private static func oklch(_ c: RGB) -> OKLCH {
        let (r, g, b) = (toLinear(c.r), toLinear(c.g), toLinear(c.b))
        let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
        let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
        let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
        let a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
        let bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
        return OKLCH(l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, c: hypot(a, bb), h: atan2(bb, a))
    }

    private static func linear(_ c: OKLCH) -> RGB {
        let a = c.c * cos(c.h), b = c.c * sin(c.h)
        let l = pow(c.l + 0.3963377774 * a + 0.2158037573 * b, 3)
        let m = pow(c.l - 0.1055613458 * a - 0.0638541728 * b, 3)
        let s = pow(c.l - 0.0894841775 * a - 1.291485548 * b, 3)
        return (4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
                -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
                -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
    }

    private static func inGamut(_ c: RGB) -> Bool {
        [c.r, c.g, c.b].allSatisfy { $0 >= -1e-4 && $0 <= 1 + 1e-4 }
    }

    /// oklchToRgb: out-of-gamut colors lose chroma (bisected) until they fit.
    private static func rgb(_ color: OKLCH) -> RGB {
        var low = 0.0, high = color.c
        if !inGamut(linear(color)) {
            for _ in 0..<20 {
                let mid = (low + high) / 2
                if inGamut(linear(OKLCH(l: color.l, c: mid, h: color.h))) { low = mid } else { high = mid }
            }
            high = low
        }
        let c = linear(OKLCH(l: color.l, c: high, h: color.h))
        func channel(_ v: Double) -> Double { min(255, max(0, toSRGB(min(1, max(0, v))).rounded())) }
        return (channel(c.r), channel(c.g), channel(c.b))
    }
}
