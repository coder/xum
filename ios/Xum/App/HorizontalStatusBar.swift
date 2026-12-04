import SwiftUI

extension View {
    /// On the iPhone Duo (iOS 27.1+) the system puts the status bar and toolbar items in a vertical bar on the
    /// trailing edge of both displays, which costs the app an 84 pt column and takes the navigation bar's
    /// title and buttons with it. Safari and the Coder app opt out, so the status sits at the top and the app
    /// keeps the full width.
    @ViewBuilder func horizontalStatusBar() -> some View {
        if #available(iOS 27.1, *) {
            toolbarVerticalBehavior(.disabled)
        } else {
            self
        }
    }
}
