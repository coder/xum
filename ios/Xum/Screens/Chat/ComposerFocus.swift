import Foundation
import Observation

/// The chat's requests for the composer's focus: each change of a count is one request.
struct ComposerFocusRequests: Equatable {
    var focus = 0
    var blur = 0

    /// The focus the composer takes after `old` became `new`, nil for none. A button that
    /// focuses the composer is also a tap that blurs it, and both land in one update.
    static func resolve(from old: ComposerFocusRequests, to new: ComposerFocusRequests) -> Bool? {
        if new.focus != old.focus { return true }
        if new.blur != old.blur { return false }
        return nil
    }
}

/// What the chat's side panel or sheet shows.
struct ChatPanelContent: Equatable {
    var toolId: String?
    var activity: ActivityChipKind?
    var info = false
    /// Compact width shows the panel as a sheet.
    var sheet = false

    var isOpen: Bool { toolId != nil || activity != nil || info }

    /// Opening a panel or sheet, or swapping its content, ends the composer's focus: a sheet
    /// keeps the keyboard otherwise, and on regular width the panel sits beside it. An open
    /// panel that becomes a sheet when the window narrows ends it too.
    func takesFocus(from old: ChatPanelContent) -> Bool {
        (toolId != nil && toolId != old.toolId) || (activity != nil && activity != old.activity) || (info && !old.info)
            || (isOpen && sheet && !old.sheet)
    }
}

/// Holds the chat's focus requests outside the chat's own state: only the composer reads
/// them, so a request does not redraw the chat under the finger.
@MainActor @Observable
final class ComposerFocusRequester {
    private(set) var requests = ComposerFocusRequests()
    @ObservationIgnored private var blurPending = false

    /// A focus asked for by the tap that also asked for a blur wins over it.
    func focus() {
        blurPending = false
        requests.focus += 1
    }

    /// The blur lands once the tap's own handling is done: a segmented picker lost its switch
    /// when the keyboard went down while it still held the touch.
    func blur() {
        blurPending = true
        DispatchQueue.main.async { [self] in
            guard blurPending else { return }
            blurPending = false
            requests.blur += 1
        }
    }
}
