import SwiftUI

/// A full review text: monospace, untruncated, selectable, and scrollable past a few hundred
/// points. UITextView keeps a long definition cheap to lay out and lets the user read all of it.
struct ReviewTextBox: UIViewRepresentable {
    let text: String
    var maxHeight: CGFloat = 280

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = true
        view.dataDetectorTypes = []
        view.backgroundColor = UIColor(XumColor.surfacePrimary)
        view.textColor = UIColor(XumColor.contentPrimary)
        view.font = UIFont(name: XumFonts.Face.codeRegular.rawValue, size: 12) ?? .monospacedSystemFont(ofSize: 12, weight: .regular)
        view.textContainerInset = UIEdgeInsets(top: 6, left: 4, bottom: 6, right: 4)
        view.layer.cornerRadius = 6
        view.layer.borderWidth = 1
        view.layer.borderColor = UIColor(XumColor.border).cgColor
        view.text = text
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        if view.text != text { view.text = text }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let width = proposal.width ?? 320
        let fit = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: width, height: min(fit.height, maxHeight))
    }
}
