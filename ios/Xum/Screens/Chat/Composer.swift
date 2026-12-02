import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Glass composer above the tab bar, shared by Chat and NewChat.
struct Composer: View {
    @Binding var text: String
    @Binding var agent: String
    @Binding var modelId: String
    @Binding var thinking: ThinkingLevel
    var placeholder: String
    var isStreaming: Bool
    var contextFraction: Double?
    /// False while the chat cannot take a send yet (transcript or models still loading).
    var ready = true
    var attachments: [DraftAttachment] = []
    var processingAttachments = 0
    /// Nil leaves the paperclip off.
    var onPick: (([PickedFile]) -> Void)?
    var onRemoveAttachment: (String) -> Void = { _ in }
    var onSend: () -> Void
    /// The web's long-press choice on Send: queue for after the turn instead of after the step.
    var onSendAfterTurn: (() -> Void)?
    var onStop: () -> Void
    /// Each change focuses the field (the plan card's Revise).
    var focusRequest = 0
    /// A sheet covers the composer. Its focus must end with the sheet's arrival: SwiftUI keeps
    /// it otherwise, and the keyboard comes back over the sheet when a menu there opens.
    var covered = false

    @FocusState private var focused: Bool
    @State private var showPicker = false
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var photoItems: [PhotosPickerItem] = []

    private var canSend: Bool {
        ready && (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty) && processingAttachments == 0
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !attachments.isEmpty || processingAttachments > 0 {
                ComposerAttachmentStrip(attachments: attachments, processing: processingAttachments, onRemove: onRemoveAttachment)
            }
            TextField(placeholder, text: $text, axis: .vertical)
                .textStyle(.body)
                .foregroundStyle(XumColor.contentPrimary)
                .lineLimit(1...6)
                .padding(.horizontal, 2)
                .focused($focused)
            HStack(spacing: ComposerMetrics.spacing) {
                // Clipped, not clip-disabled: on narrow widths (Duo cover) the chips scroll under
                // their own edge instead of drawing over the attach button.
                ScrollView(.horizontal, showsIndicators: false) { chips }
                    .layoutPriority(-1)
                Spacer(minLength: 0)
                contextChip
                attachButton
                sendStopButton
            }
        }
        .padding(.init(top: 12, leading: 16, bottom: 8, trailing: 10))
        .glassRect(26)
        .onChange(of: focusRequest) { focused = true }
        .onChange(of: covered) { if covered { focused = false } }
        .popover(isPresented: $showPicker, arrowEdge: .bottom) {
            PickersPopover(agent: $agent, modelId: $modelId, thinking: $thinking)
                .presentationCompactAdaptation(.popover)
                .presentationBackground(XumColor.surfacePrimary)
        }
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: 10, matching: .images)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            Task { onPick?(await Self.load(items)) }
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            onPick?(urls.compactMap(Self.read))
        }
    }

    private static func load(_ items: [PhotosPickerItem]) async -> [PickedFile] {
        var out: [PickedFile] = []
        for (i, item) in items.enumerated() {
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            let type = item.supportedContentTypes.first { $0.conforms(to: .image) }
            out.append(PickedFile(data: data, filename: "image-\(i + 1).\(type?.preferredFilenameExtension ?? "jpg")",
                                  mediaType: type?.preferredMIMEType))
        }
        return out
    }

    private static func read(_ url: URL) -> PickedFile? {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url) else { return nil }
        return PickedFile(data: data, filename: url.lastPathComponent, mediaType: UTType(filenameExtension: url.pathExtension)?.preferredMIMEType)
    }

    private func pasteImage() {
        let board = UIPasteboard.general
        if let png = board.data(forPasteboardType: UTType.png.identifier) {
            onPick?([PickedFile(data: png, filename: "image.png", mediaType: "image/png")])
        } else if let jpeg = board.data(forPasteboardType: UTType.jpeg.identifier) {
            onPick?([PickedFile(data: jpeg, filename: "image.jpg", mediaType: "image/jpeg")])
        } else if let png = board.image?.pngData() {
            onPick?([PickedFile(data: png, filename: "image.png", mediaType: "image/png")])
        }
    }

    private var chips: some View {
        HStack(spacing: ComposerMetrics.spacing) {
            chip {
                HStack(spacing: 6) {
                    StatusDot(color: AgentOption.color(agent), size: 8)
                    Text(AgentOption.label(agent))
                }
            }
            chip {
                HStack(spacing: 6) {
                    Text(ModelName.display(modelId))
                    EffortBars(fraction: EffortBars.fraction(of: thinking))
                    Text(thinking.chip)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(XumColor.contentSecondary)
                        .rotationEffect(.degrees(showPicker ? 180 : 0))
                }
            }
        }
    }

    private func chip<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        Button { showPicker = true } label: {
            content()
                .fixedSize()
                .composerChip(isPresented: showPicker)
        }
        .buttonStyle(.plain)
    }

    private var contextChip: some View {
        ContextRing(fraction: contextFraction ?? 0, color: ContextRing.color(contextFraction ?? 0))
            .frame(width: ComposerMetrics.roundButton, height: ComposerMetrics.roundButton)
            .accessibilityElement()
            .accessibilityLabel(contextFraction.map { "Context \(Int(($0 * 100).rounded()))% used" } ?? "Context usage")
    }

    private var attachButton: some View {
        Menu {
            Button { showPhotos = true } label: { Label("Photo Library", systemImage: "photo.on.rectangle") }
            Button { showFiles = true } label: { Label("Files", systemImage: "folder") }
            if UIPasteboard.general.hasImages {
                Button(action: pasteImage) { Label("Paste Image", systemImage: "doc.on.clipboard") }
            }
        } label: {
            Image(systemName: "paperclip")
                .composerRoundButton()
        }
        .disabled(onPick == nil)
        .opacity(onPick == nil ? 0.5 : 1)
        .accessibilityLabel("Attach")
    }

    /// Send; while streaming with an empty field, Stop replaces it.
    @ViewBuilder private var sendStopButton: some View {
        if isStreaming, !canSend {
            Button(action: onStop) {
                Image(systemName: "stop.fill")
                    .font(.system(size: 12, weight: .bold))
                    .composerRoundButton(prominent: true)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop")
        } else {
            Button(action: onSend) {
                Image(systemName: "arrow.up")
                    .composerRoundButton(prominent: true)
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .opacity(canSend ? 1 : 0.32)
            .contextMenu {
                if canSend, let onSendAfterTurn {
                    Button(QueuedMessage.DispatchMode.toolEnd.menuLabel, action: onSend)
                    Button(QueuedMessage.DispatchMode.turnEnd.menuLabel, action: onSendAfterTurn)
                }
            }
            .accessibilityLabel("Send")
        }
    }
}
