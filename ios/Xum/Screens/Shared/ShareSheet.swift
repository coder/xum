import SwiftUI
import UniformTypeIdentifiers

/// The system share sheet over a file, opening at half height: a plain page sheet shows
/// `UIActivityViewController` full-height with a dead bottom half, while the system share
/// sheet presents at medium height and the user can pull it to large (#8555). Shared so the
/// artifact share (#8556) and later callers reuse one presentation.
struct ShareSheet: View {
    let url: URL

    var body: some View {
        ActivityShareSheet(url: url)
            .presentationDetents([.medium, .large])
    }
}

private struct ActivityShareSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        controller.completionWithItemsHandler = { _, _, _, _ in
            ShareFile.remove(url)
        }
        return controller
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}