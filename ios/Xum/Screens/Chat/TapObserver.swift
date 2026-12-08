import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

/// Sees each tap without taking part in it: it never recognizes, so no button, menu or text
/// selection waits for it or loses its touch.
final class TapObservingRecognizer: UIGestureRecognizer {
    var onTap: () -> Void = {}
    private var start: CGPoint?

    init() {
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard start == nil, touches.count == 1, let touch = touches.first else {
            state = .failed
            return
        }
        start = touch.location(in: nil)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let start, let touch = touches.first else { return }
        let point = touch.location(in: nil)
        if hypot(point.x - start.x, point.y - start.y) > DragKeyboardDismiss.threshold { state = .failed }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        if start != nil { onTap() }
        state = .failed
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        state = .failed
    }

    override func reset() {
        start = nil
    }

    override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }

    /// A row's own button or tap gesture recognizes first, and would end this one otherwise.
    override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }
}

/// Reports each tap that lands inside the view it backs, those its UIKit controls (a segmented
/// picker) handle included, which a SwiftUI simultaneous gesture never sees.
struct TapObserver: UIViewRepresentable {
    let onTap: () -> Void

    func makeUIView(context: Context) -> TapObserverView {
        let view = TapObserverView()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: TapObserverView, context: Context) {
        view.recognizer.onTap = onTap
    }
}

final class TapObserverView: UIView, UIGestureRecognizerDelegate {
    private(set) lazy var recognizer: TapObservingRecognizer = {
        let recognizer = TapObservingRecognizer()
        recognizer.delegate = self
        return recognizer
    }()

    override func didMoveToWindow() {
        super.didMoveToWindow()
        recognizer.view?.removeGestureRecognizer(recognizer)
        window?.addGestureRecognizer(recognizer)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        // A sheet or popover over this area is not part of it.
        guard let root = window?.rootViewController?.view, touch.view?.isDescendant(of: root) == true else { return false }
        return bounds.contains(touch.location(in: self))
    }
}
