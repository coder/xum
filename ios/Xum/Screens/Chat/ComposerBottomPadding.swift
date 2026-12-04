import SwiftUI

enum ComposerBottomPadding {
    /// Above the keyboard the composer keeps 8 pt. Without it the composer reaches into the home
    /// indicator's room and stops 16 pt above the screen's edge: 8 pt over the whole inset left a
    /// gap that read as wasted space (Mike).
    static func value(keyboardUp: Bool, homeIndicatorInset: CGFloat) -> CGFloat {
        guard !keyboardUp, homeIndicatorInset > 0 else { return 8 }
        return min(8, 16 - homeIndicatorInset)
    }
}
