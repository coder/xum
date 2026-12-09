import SwiftUI

/// One review note (ReviewNoteData): where it points and what it says.
struct ReviewNoteChip: View {
    let data: JSONValue
    var maxWidth: CGFloat = 240

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 5) {
                Image(systemName: "text.bubble").font(.system(size: 11)).foregroundStyle(XumColor.highlightSky)
                Text("\(((data["filePath"]?.string ?? "") as NSString).lastPathComponent):\(data["lineRange"]?.string ?? "")")
                    .textStyle(.code, size: 11.5)
                    .foregroundStyle(XumColor.contentSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Text(data["userNote"]?.string ?? "")
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentPrimary)
                .lineLimit(2)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: maxWidth, alignment: .leading)
        .background(XumColor.surfaceTertiary, in: RoundedRectangle(cornerRadius: XumMetrics.tileRadius))
        .accessibilityElement(children: .combine)
    }
}

/// The web's AttachedReviewsPanel: the notes the next send carries. The cross takes a note out of
/// the message and keeps it on its diff line; the menu also deletes it.
struct ComposerReviewStrip: View {
    let reviews: [ReviewNote]
    var onDetach: (String) -> Void
    var onDelete: (String) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(reviews) { r in
                    ReviewNoteChip(data: r.data, maxWidth: 220)
                        .padding(.trailing, 14)
                        .overlay(alignment: .topTrailing) {
                            Button { onDetach(r.id) } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(XumColor.contentPrimary)
                                    .frame(width: 20, height: 20)
                                    .background(XumColor.surfaceQuaternary, in: Circle())
                                    .padding(2)
                                    .contentShape(Rectangle().inset(by: -8))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Detach review note")
                        }
                        .contextMenu {
                            Button { onDetach(r.id) } label: { Label("Detach", systemImage: "arrow.uturn.left") }
                            Button(role: .destructive) { onDelete(r.id) } label: { Label("Delete", systemImage: "trash") }
                        }
                }
            }
        }
    }
}
