import CoreGraphics

/// What the chat bar can still show for the room the system leaves it (#8568). On the folded
/// iPhone Duo cover the clock shares the bar's row, and every Live Activity widens the status
/// cluster: measured there (iOS 27.2), the room is about 266 pt with no Live Activity, 213 pt
/// with one, and about 190 pt with two plus location. The trailing controls collapse into the
/// ⋯ menu in a fixed order (the stack badge first, then the bell, then the info button), and the
/// title truncates, then hides.
struct ChatTopBarFold: Equatable {
    /// The PR stack badge in the bar; collapsed, the stack is ⋯ menu rows.
    var showsStackBadge: Bool
    /// The notify bell in the bar; collapsed, its toggles live in the ⋯ menu.
    var showsBell: Bool
    /// The workspace info button in the bar; collapsed, it is a ⋯ menu row.
    var showsInfo: Bool
    /// The principal title; hidden entirely once even the bare trailing cluster barely fits.
    var showsTitle: Bool
}

enum ChatTopBarFolding {
    struct Metrics {
        let control: CGFloat
        let spacing: CGFloat

        static let compact = Metrics(control: XumMetrics.space32, spacing: XumMetrics.compactBarSpacing)
        static let regular = Metrics(control: XumMetrics.touchTarget, spacing: XumMetrics.space12)
    }

    /// The back button plus the bar's leading margin, measured on the Duo cover.
    private static let backReserve: CGFloat = 64
    /// The narrowest title that still reads; below it iOS was dropping the principal item.
    private static let titleMinimum: CGFloat = 56
    /// Slack between the bar's groups.
    private static let gap: CGFloat = 8
    private static let stackBadgeChrome: CGFloat = 40.5
    private static let stackDigit: CGFloat = 7.5

    private static func stackBadgeWidth(digits: Int) -> CGFloat {
        stackBadgeChrome + stackDigit * CGFloat(max(1, digits))
    }

    /// The trailing cluster's width for what is still shown (the ⋯ menu, when the chat has
    /// one, is last).
    private static func trailing(_ fold: ChatTopBarFold, hasMenu: Bool,
                                 stackDigits: Int, metrics: Metrics) -> CGFloat {
        let (control, spacing) = (metrics.control, metrics.spacing)
        var width: CGFloat = 0
        if hasMenu { width += control }
        if fold.showsStackBadge { width += spacing + stackBadgeWidth(digits: stackDigits) }
        if fold.showsBell { width += spacing + control }
        if fold.showsInfo { width += spacing + control }
        return width
    }

    static func fold(forRoom room: CGFloat?, hasStackBadge: Bool = false,
                     stackBranchDigits: Int = 1,
                     hasMenu: Bool = true, hasBell: Bool = true, metrics: Metrics = .compact) -> ChatTopBarFold {
        guard let room else {
            // Not measured yet (no horizontal status bar): lay out as today.
            return ChatTopBarFold(showsStackBadge: hasStackBadge,
                                  showsBell: hasBell, showsInfo: true, showsTitle: true)
        }
        func fits(_ fold: ChatTopBarFold) -> Bool {
            let width = trailing(fold, hasMenu: hasMenu, stackDigits: stackBranchDigits, metrics: metrics)
            return room >= backReserve + gap + width + titleMinimum
        }
        // A chat without the ⋯ menu (a side chat) has no menu for its controls to collapse into;
        // its info button is the trailing anchor and never folds.
        var fold = ChatTopBarFold(showsStackBadge: hasStackBadge,
                                  showsBell: hasBell, showsInfo: true, showsTitle: true)
        if hasMenu {
            if !fits(fold) {
                fold.showsStackBadge = false
            }
            if !fits(fold) {
                fold.showsBell = false
            }
            if !fits(fold) {
                fold.showsInfo = false
            }
        }
        if !fits(fold) {
            fold.showsTitle = false
        }
        return fold
    }
}
