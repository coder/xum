import CoreGraphics

/// What the chat bar can still show for the room the system leaves it (#8568). On the folded
/// iPhone Duo cover the clock shares the bar's row, and every Live Activity widens the status
/// cluster: measured there (iOS 27.2), the room is about 266 pt with no Live Activity, 213 pt
/// with one, and about 190 pt with two plus location. The trailing controls collapse into the
/// ⋯ menu in a fixed order (the PR badges first, then the bell, then the info button), and the
/// title truncates, then hides.
struct ChatTopBarFold: Equatable {
    /// The workspace PR badge in the bar; collapsed, the PR is a ⋯ menu row (#8605).
    var showsPRBadge: Bool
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
    /// One bell/info/menu button in the bar (each is a 32 pt square).
    private static let control: CGFloat = 32
    /// The spacing between two bar buttons.
    private static let spacing: CGFloat = 2
    /// The back button plus the bar's leading margin, measured on the Duo cover.
    private static let backReserve: CGFloat = 64
    /// The narrowest title that still reads; below it iOS was dropping the principal item.
    private static let titleMinimum: CGFloat = 56
    /// Slack between the bar's groups.
    private static let gap: CGFloat = 8
    /// The PR badge's fixed chrome (glyph, `PR #`, external-link mark, horizontal padding) and
    /// one digit of the PR number at the 12 pt meta font, so a 5-digit number gets the room it
    /// needs instead of overflowing the room a 4-digit one fits in (#8605 review).
    private static let prBadgeChrome: CGFloat = 46
    private static let prDigit: CGFloat = 7.5
    /// The stack badge (layers glyph, branch count, chevron) with the same digit rule; a stack's
    /// branch count is small but not always a single digit.
    private static let stackBadgeChrome: CGFloat = 40.5

    static func prBadgeWidth(digits: Int) -> CGFloat {
        prBadgeChrome + prDigit * CGFloat(max(1, digits))
    }

    static func stackBadgeWidth(digits: Int) -> CGFloat {
        stackBadgeChrome + prDigit * CGFloat(max(1, digits))
    }

    /// The trailing cluster's width for what is still shown (the ⋯ menu, when the chat has
    /// one, is last).
    private static func trailing(_ fold: ChatTopBarFold, hasMenu: Bool,
                                 prDigits: Int, stackDigits: Int) -> CGFloat {
        var width: CGFloat = 0
        if hasMenu { width += control }
        if fold.showsStackBadge { width += spacing + stackBadgeWidth(digits: stackDigits) }
        if fold.showsPRBadge { width += spacing + prBadgeWidth(digits: prDigits) }
        if fold.showsBell { width += spacing + control }
        if fold.showsInfo { width += spacing + control }
        return width
    }

    static func fold(forRoom room: CGFloat?, hasPRBadge: Bool = false, hasStackBadge: Bool = false,
                     prNumberDigits: Int = 4, stackBranchDigits: Int = 1,
                     hasMenu: Bool = true, hasBell: Bool = true) -> ChatTopBarFold {
        guard let room else {
            // Not measured yet (no horizontal status bar): lay out as today.
            return ChatTopBarFold(showsPRBadge: hasPRBadge, showsStackBadge: hasStackBadge,
                                  showsBell: hasBell, showsInfo: true, showsTitle: true)
        }
        func fits(_ width: CGFloat) -> Bool { room >= backReserve + gap + width + titleMinimum }
        // A chat without the ⋯ menu (a side chat) has no menu for its controls to collapse into;
        // its info button is the trailing anchor and never folds, and it shows no badges at all:
        // its main chat's bar carries them.
        var fold = ChatTopBarFold(showsPRBadge: hasPRBadge, showsStackBadge: hasStackBadge,
                                  showsBell: hasBell, showsInfo: true, showsTitle: true)
        if hasMenu {
            if !fits(trailing(fold, hasMenu: true, prDigits: prNumberDigits, stackDigits: stackBranchDigits)) {
                fold.showsStackBadge = false
            }
            if !fits(trailing(fold, hasMenu: true, prDigits: prNumberDigits, stackDigits: stackBranchDigits)) {
                fold.showsPRBadge = false
            }
            if !fits(trailing(fold, hasMenu: true, prDigits: prNumberDigits, stackDigits: stackBranchDigits)) {
                fold.showsBell = false
            }
            if !fits(trailing(fold, hasMenu: true, prDigits: prNumberDigits, stackDigits: stackBranchDigits)) {
                fold.showsInfo = false
            }
        }
        if !fits(trailing(fold, hasMenu: hasMenu, prDigits: prNumberDigits, stackDigits: stackBranchDigits)) {
            fold.showsTitle = false
        }
        return fold
    }
}
