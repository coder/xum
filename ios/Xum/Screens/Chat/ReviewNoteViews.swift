import SwiftUI

/// One review note (ReviewNoteData): where it points and what it says.
struct ReviewNoteChip: View {
    let data: JSONValue
    var maxWidth: CGFloat = 240

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 5) {
                Image(systemName: "text.bubble").font(.system(size: 11)).foregroundStyle(XumColor.highlightSky)
                // The whole location the message sends, not just the file name: the folders come
                // from the checkout too.
                Text(ReviewNote.location(data))
                    .textStyle(.code, size: 11.5)
                    .foregroundStyle(XumColor.contentSecondary)
                    .lineLimit(3)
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
    @State private var previewing: ReviewNote?

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(reviews) { r in
                    // A tap shows the block exactly as the agent gets it: the chip shows only the path
                    // and the comment, and the selected code comes from the checkout.
                    Button { previewing = r } label: { ReviewNoteChip(data: r.data, maxWidth: 220) }
                        .buttonStyle(.plain)
                        .accessibilityHint("Shows what the message sends")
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
                            Button { previewing = r } label: { Label("Show what is sent", systemImage: "eye") }
                            Button { onDetach(r.id) } label: { Label("Detach", systemImage: "arrow.uturn.left") }
                            Button(role: .destructive) { onDelete(r.id) } label: { Label("Delete", systemImage: "trash") }
                        }
                }
            }
        }
        .sheet(item: $previewing) { r in ReviewNoteSentPreview(data: r.data) }
    }
}

/// One note's block as the message carries it (formatReviewForModel).
struct ReviewNoteSentPreview: View {
    let data: JSONValue
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                Text(ReviewNote.forModel(data))
                    .textStyle(.code, size: 12.5)
                    .foregroundStyle(XumColor.contentPrimary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
            }
            .background(XumColor.surfacePrimary)
            .navigationTitle("Sent with the message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}
