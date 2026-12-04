import SafariServices
import UIKit

/// Web pages inside the app. GitHub's device page opens here, not in Safari, so this app stays in
/// front and its waiting sign-in request is not dropped while the user enters the code.
enum InAppBrowser {
    private static weak var shown: SFSafariViewController?

    /// Presents over the topmost view controller with UIKit, not as a SwiftUI sheet: hosted in a
    /// sheet, the Safari view's Done button also dismissed the sign-in sheet under it, which
    /// cancelled the sign-in.
    static func open(_ url: URL, fallback: (URL) -> Void) {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
        guard var top = scene?.keyWindow?.rootViewController else {
            fallback(url)
            return
        }
        while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
        let safari = SFSafariViewController(url: url)
        safari.dismissButtonStyle = .done
        top.present(safari, animated: true)
        shown = safari
    }

    /// A finished or cancelled sign-in closes GitHub's page.
    static func close() {
        guard let safari = shown, !safari.isBeingDismissed else { return }
        safari.dismiss(animated: true)
        shown = nil
    }
}
