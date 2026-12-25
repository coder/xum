import AuthenticationServices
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

    private static var signIn: (id: UUID, session: ASWebAuthenticationSession)?

    /// A provider's or MCP server's sign-in page, with the logins the user has in Safari. The Xum
    /// server receives the redirect and answers the app's waiting request, so no callback URL comes
    /// here: the app closes the page when that answer arrives. `closed` runs when the user closes it.
    static func openSignIn(_ url: URL, closed: @escaping @MainActor () -> Void = {}) {
        closeSignIn()
        guard ["http", "https"].contains(url.scheme?.lowercased()) else {
            UIApplication.shared.open(url)
            return
        }
        let id = UUID()
        let session = ASWebAuthenticationSession(url: url, callback: .customScheme("xum")) { _, _ in
            Task { @MainActor in
                // Not after closeSignIn, or for a page that a newer one replaced.
                guard signIn?.id == id else { return }
                signIn = nil
                closed()
            }
        }
        session.presentationContextProvider = WebAuthAnchor.shared
        signIn = (id, session)
        if !session.start() {
            signIn = nil
            UIApplication.shared.open(url)
        }
    }

    static func closeSignIn() {
        let open = signIn
        signIn = nil
        open?.session.cancel()
    }

    /// A finished or cancelled sign-in closes GitHub's page.
    static func close() {
        guard let safari = shown, !safari.isBeingDismissed else { return }
        safari.dismiss(animated: true)
        shown = nil
    }
}
