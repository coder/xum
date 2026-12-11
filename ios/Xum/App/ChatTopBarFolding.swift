import CoreGraphics

/// What the chat bar can still show for the room the system leaves it (#8568). On the folded
/// iPhone Duo cover the clock shares the bar's row, and every Live Activity widens the status
/// cluster: measured there (iOS 27.2), the room is about 266 pt with no Live Activity, 213 pt
/// with one, and about 190 pt with two plus location. The trailing controls collapse into the
/// ⋯ menu in a fixed order (bell first, then info), and the title truncates, then hides.
struct ChatTopBarFold: Equatable {
    /// The notify bell in the bar; collapsed, its toggles live in the ⋯ menu.
    var showsBell: Bool
    /// The workspace info button in the bar; collapsed, it is a ⋯ menu row.
    var showsInfo: Bool
    /// The principal title; hidden entirely once even the bare menu barely fits.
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

    /// The trailing cluster's width for what is still shown (the ⋯ menu is always last).
    private static func trailing(_ fold: ChatTopBarFold) -> CGFloat {
        var width = control
        if fold.showsInfo { width += spacing + control }
        if fold.showsBell { width += spacing + control }
        return width
    }

    static func fold(forRoom room: CGFloat?, hasMenu: Bool = true, hasBell: Bool = true) -> ChatTopBarFold {
        guard let room else {
            // Not measured yet (no horizontal status bar): lay out as today.
            return ChatTopBarFold(showsBell: true, showsInfo: true, showsTitle: true)
        }
        func fits(_ width: CGFloat) -> Bool { room >= backReserve + gap + width + titleMinimum }
        // A chat without the ⋯ menu (a side chat) has no menu for its controls to collapse into;
        // its info button is the trailing anchor and never folds.
        var fold = ChatTopBarFold(showsBell: hasBell, showsInfo: true, showsTitle: true)
        if hasMenu {
            if !fits(trailing(fold)) { fold.showsBell = false }
            if !fits(trailing(fold)) { fold.showsInfo = false }
            if room < backReserve + gap + trailing(fold) + titleMinimum { fold.showsTitle = false }
        } else {
            if room < backReserve + gap + trailing(fold) + titleMinimum { fold.showsTitle = false }
        }
        return fold
    }
}
