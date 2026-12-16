import AVFAudio
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The chat composer (docs/02 §5): the field, then compact controls: agent menu, one model chip
/// with the thinking level (its popover sets both), context ring, attach, Stop and Send. One row
/// on regular width.
struct Composer: View {
    @Binding var text: String
    var focused: FocusState<Bool>.Binding
    /// The caret, for the inline `$skill` and `@file` menus.
    var selection: Binding<TextSelection?>?
    @Binding var agent: String
    @Binding var modelId: String
    @Binding var thinking: ThinkingLevel
    var agents: [AgentDescriptor]?
    var voiceChat: ChatStore?
    /// The auto model routing experiment is on and Auto is the model dimension's pick: the chip
    /// reads Auto and the picker pins its row (ModelSelector's trigger).
    var autoRouting = false
    var autoActive = false
    var onPickAuto: (() -> Void)?
    var placeholder: String
    var isStreaming: Bool
    /// A command's request is in flight (the web's sending state): Send waits and shows it.
    var sending = false
    var contextFraction: Double?
    /// False while the chat cannot take a send yet (transcript or models still loading).
    var ready = true
    var attachments: [DraftAttachment] = []
    var processingAttachments = 0
    /// A question card sits above: the composer is the one-row form with Stop and Send (H5).
    var oneRow = false
    /// The field's tallest size: 6 lines, 3 on a short window (docs/04 §2).
    var maxLines = 6
    /// Nil leaves the paperclip off.
    /// A pick: how many files it holds and how to read them (photos load for a while).
    var onPick: ((Int, @escaping @MainActor () async -> [PickedFile]) -> Void)?
    var onRemoveAttachment: (String) -> Void = { _ in }
    /// Review notes attached from the Changes tab, sent before the text.
    var reviews: [ReviewNote] = []
    var onDetachReview: (String) -> Void = { _ in }
    var onDeleteReview: (String) -> Void = { _ in }
    var onSend: () -> Void
    /// The web's long-press choice on Send: queue for after the turn instead of after the step.
    var onSendAfterTurn: (() -> Void)?
    var onStop: () -> Void
    /// Set while a sent message is open for editing: the banner's Cancel (Escape on a keyboard).
    var onCancelEdit: (() -> Void)?
    /// Focus asks for the field (the plan card's Revise), blur ends its focus: a tap elsewhere
    /// in the chat, or a sheet's arrival. SwiftUI keeps a covered field's focus, and the
    /// keyboard came back over the sheet when a menu there opened.
    var focusRequester: ComposerFocusRequester?
    /// The context ring opens the workspace's Stats.
    var onContext: (() -> Void)?
    /// Nil hides the model popover's speed rows (this model's route has no Fast mode).
    var onPickSpeed: ((String) -> Void)? = nil
    var ultrafast = false
    var shownTier: String? = nil
    /// Nil hides the model popover's Pro row (this model's route cannot send Pro).
    var onPickPro: (() -> Void)? = nil
    var proActive = false
    /// A deliberate thinking tap (picker slider or segments) marks the chat's thinking pick;
    /// the clamp a model row applies is not a pick (issue #8502 item 4).
    var onPickThinking: ((ThinkingLevel) -> Void)? = nil

    @Environment(AppModel.self) private var app
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var rowWidth: CGFloat?
    @ScaledMetric(relativeTo: .subheadline) private var chipSpace: CGFloat = 150
    private static let minimumFieldWidth: CGFloat = 150
    @State private var showModels = false
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var photoItems: [PhotosPickerItem] = []

    private var canSend: Bool {
        ready && hasContent && processingAttachments == 0 && !sending
    }

    private var hasContent: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty || !reviews.isEmpty
    }

    private var showsSend: Bool { !isStreaming || hasContent || sending }

    // Reserve Stop and Send together so typing during a turn never moves the field to a
    // different branch of the view tree and drops keyboard focus.
    private var inlineField: Bool {
        sizeClass == .regular && (rowWidth ?? .infinity) >= chipSpace + Self.minimumFieldWidth + (voiceChat == nil ? 4 : 5) * XumMetrics.touchTarget
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let error = voiceChat?.voice.error {
                Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
            }
            if let onCancelEdit { editBanner(onCancel: onCancelEdit) }
            if !reviews.isEmpty {
                ComposerReviewStrip(reviews: reviews, onDetach: onDetachReview, onDelete: onDeleteReview)
            }
            if !attachments.isEmpty || processingAttachments > 0 {
                ComposerAttachmentStrip(attachments: attachments, processing: processingAttachments, onRemove: onRemoveAttachment)
            }
            if oneRow {
                HStack(alignment: .bottom, spacing: ComposerMetrics.spacing) {
                    field
                    actionButtons
                }
            } else if inlineField {
                HStack(spacing: 0) {
                    agentChip
                    field.padding(.horizontal, 10).frame(minWidth: Self.minimumFieldWidth)
                    modelChip
                    actions
                }
            } else {
                field
                let buttons: CGFloat = (isStreaming && showsSend ? 4 : 3) + (voiceChat == nil ? 0 : 1)
                let wrap = (rowWidth ?? .infinity) + 8 < chipSpace + buttons * XumMetrics.touchTarget
                let layout = wrap ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0))
                                  : AnyLayout(HStackLayout(spacing: 0))
                layout {
                    HStack(spacing: ComposerMetrics.spacing) {
                        agentChip
                        modelChip
                        Spacer(minLength: 0)
                    }
                    actions
                }
                .environment(\.composerChipsTight, true)
                .padding(.leading, -8)
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { rowWidth = $0 }
        .padding(.init(top: 8, leading: 14, bottom: 4, trailing: 6))
        // A Menu lifts its glass ancestor along with the paperclip when the field is empty.
        .background { Color.clear.glassRect(26).allowsHitTesting(false) }
        .onChange(of: focusRequester?.requests ?? ComposerFocusRequests()) { old, new in
            if let focus = ComposerFocusRequests.resolve(from: old, to: new) { focused.wrappedValue = focus }
        }
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: 10, matching: .images)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            onPick?(items.count) { await Self.load(items) }
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            let files = urls.compactMap(Self.read)
            onPick?(files.count) { files }
        }
    }

    private func editBanner(onCancel: @escaping () -> Void) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "pencil")
                .font(.system(size: 12, weight: .semibold))
            Text("Editing message")
                .textStyle(.caption)
            Spacer(minLength: 8)
            Button("Cancel", action: onCancel)
                .textStyle(.caption)
                .fontWeight(.semibold)
                .keyboardShortcut(.escape, modifiers: [])
        }
        .foregroundStyle(XumColor.warning)
    }

    private var field: some View {
        textField
            .textStyle(.body)
            .foregroundStyle(XumColor.contentPrimary)
            .lineLimit(1...max(1, maxLines))
            .padding(.horizontal, 2)
            .focused(focused)
            .frame(minHeight: oneRow ? ComposerMetrics.roundButton : nil)
            .modifier(PasteImages(enabled: onPick != nil, attach: attach))
            .background(PlainPunctuation(plain: text.hasPrefix("/")))
    }

    @ViewBuilder private var textField: some View {
        if let selection {
            TextField(placeholder, text: $text, selection: selection, axis: .vertical)
        } else {
            TextField(placeholder, text: $text, axis: .vertical)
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

    private func attach(_ images: [PastedImage]) {
        guard !images.isEmpty else { return }
        let files = PastedImage.files(images)
        onPick?(files.count) { files }
    }

    private func pasteImage() {
        let board = UIPasteboard.general
        if let png = board.data(forPasteboardType: UTType.png.identifier) {
            onPick?(1) { [PickedFile(data: png, filename: "image.png", mediaType: "image/png")] }
        } else if let jpeg = board.data(forPasteboardType: UTType.jpeg.identifier) {
            onPick?(1) { [PickedFile(data: jpeg, filename: "image.jpg", mediaType: "image/jpeg")] }
        } else if let png = board.image?.pngData() {
            onPick?(1) { [PickedFile(data: png, filename: "image.png", mediaType: "image/png")] }
        }
    }

    private var agentChip: some View {
        let descriptor = agents?.first { $0.id == agent }
        let name = descriptor?.name ?? AgentOption.label(agent)
        return AgentMenu(agent: $agent, agents: agents) {
            HStack(spacing: 6) {
                StatusDot(color: AgentOption.color(agent, descriptor: descriptor), size: 8)
                Text(name).truncationMode(.tail)
            }
            .composerChip()
            .frame(minWidth: XumMetrics.touchTarget)
        }
        .accessibilityLabel("Agent: \(name)")
    }

    private var actions: some View {
        HStack(spacing: 0) {
            contextRing
            attachButton
            actionButtons
        }
        .fixedSize()
    }

    private var modelChip: some View {
        let level = ThinkingPolicy.clamp(thinking, for: modelId)
        let label = autoRouting && autoActive ? "Auto" : ModelName.display(modelId)
        let speed = shownTier == "priority" ? "fast mode" : ultrafast && shownTier == "ultrafast" ? "ultrafast mode" : nil
        return Button { showModels = true } label: {
            HStack(spacing: 5) {
                let bars = EffortBars(fraction: EffortBars.fraction(of: level))
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 5) {
                        Text(label)
                        bars
                        Text(level.shortLabel)
                    }
                    .fixedSize()
                    HStack(spacing: 5) {
                        Text(label).truncationMode(.tail)
                        bars.fixedSize()
                    }
                }
                if proActive {
                    // The web chip's data-thinking-pro-status badge.
                    Text("PRO")
                        .textStyle(.meta)
                        .foregroundStyle(XumColor.contentSecondary)
                        .padding(.horizontal, 4)
                        .overlay(RoundedRectangle(cornerRadius: 3).strokeBorder(XumColor.border, lineWidth: 1))
                        .accessibilityHidden(true)
                }
                SpeedGlyph(shownTier: shownTier, ultrafast: ultrafast)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(XumColor.contentSecondary)
            }
            .frame(minWidth: 44)
            .composerChip(isPresented: showModels)
        }
        .buttonStyle(.plain)
        .frame(minWidth: 64)
        .accessibilityLabel("Model: \(label), thinking \(level.label)\(proActive ? ", pro mode" : "")\(speed.map { ", \($0)" } ?? "")")
        .popover(isPresented: $showModels, arrowEdge: .bottom) {
            ModelPicker(modelId: $modelId, thinking: $thinking, catalog: app.composerModels, hidden: app.composerHiddenModels,
                        defaultModel: app.defaultModel, autoRouting: autoRouting, autoActive: autoActive,
                        onPickAuto: {
                            onPickAuto?()
                            showModels = false
                        },
                        onPickModel: { showModels = false },
                        onPickSpeed: onPickSpeed, ultrafast: ultrafast, shownTier: shownTier,
                        onPickPro: onPickPro, proActive: proActive, onPickThinking: onPickThinking)
                .presentationCompactAdaptation(.popover)
        }
    }

    private var contextRing: some View {
        Button { onContext?() } label: {
            ContextRing(fraction: contextFraction ?? 0, color: ContextRing.color(contextFraction ?? 0))
                .frame(width: XumMetrics.touchTarget, height: XumMetrics.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(onContext == nil)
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

    /// Stop never leaves while a turn runs: alone on an empty field, beside Send (which queues)
    /// once there is text (docs/02 §5).
    @ViewBuilder private var actionButtons: some View {
        if let voiceChat {
            let listening = voiceChat.voice.listening
            Button(action: voiceChat.toggleListening) {
                Image(systemName: listening ? "speaker.wave.2.fill" : "speaker.slash")
                    .composerRoundButton(prominent: listening)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(listening ? "Mute spoken replies" : "Listen to spoken replies")
            .keyboardShortcut("l", modifiers: [.command, .shift])
            .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { note in
                if note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                    voiceChat.voice.mute()
                }
            }
        }
        if isStreaming {
            Button(action: onStop) {
                Image(systemName: "stop.fill")
                    .font(.system(size: 12, weight: .bold))
                    .composerRoundButton(prominent: !hasContent)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop the agent")
        }
        if showsSend {
            Button(action: onSend) {
                Group {
                    if sending { ProgressView().tint(XumColor.contentInvert).controlSize(.small) } else { Image(systemName: "arrow.up") }
                }
                .composerRoundButton(prominent: true)
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .opacity(canSend || sending ? 1 : 0.32)
            .keyboardShortcut(.return, modifiers: .command)
            .contextMenu {
                if canSend, onCancelEdit == nil, let onSendAfterTurn {
                    Button(QueuedMessage.DispatchMode.toolEnd.menuLabel, action: onSend)
                    Button(QueuedMessage.DispatchMode.turnEnd.menuLabel, action: onSendAfterTurn)
                }
            }
            .accessibilityLabel(sending ? "Sending" : "Send")
        }
    }
}

/// Smart Punctuation off while the text is a slash command, so `--turns` and `"quoted"` stay as
/// typed. SwiftUI has no modifier for it: this finds the field's UITextView, the nearest one
/// above the marker.
private struct PlainPunctuation: UIViewRepresentable {
    var plain: Bool

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        let plain = plain
        // The marker joins the hierarchy after this update returns.
        DispatchQueue.main.async {
            var ancestor = view.superview
            while let current = ancestor {
                if let field = Self.textView(in: current) {
                    let dashes: UITextSmartDashesType = plain ? .no : .default
                    let quotes: UITextSmartQuotesType = plain ? .no : .default
                    guard field.smartDashesType != dashes || field.smartQuotesType != quotes else { return }
                    field.smartDashesType = dashes
                    field.smartQuotesType = quotes
                    // The keyboard reads the traits when the field gains focus.
                    if field.isFirstResponder { field.reloadInputViews() }
                    return
                }
                ancestor = current.superview
            }
        }
    }

    private static func textView(in view: UIView) -> UITextView? {
        if let field = view as? UITextView { return field }
        for child in view.subviews { if let field = textView(in: child) { return field } }
        return nil
    }
}

/// The field takes pasted images (Mike), on iOS 27, the first release with a paste destination
/// on iPhone; before it the paperclip's Paste Image stays the way in.
private struct PasteImages: ViewModifier {
    /// Fixed for a composer: the new chat's composer has no attachments.
    var enabled: Bool
    var attach: ([PastedImage]) -> Void

    func body(content: Content) -> some View {
        if #available(iOS 27.0, *), enabled {
            content.pasteDestination(for: PastedImage.self, action: attach)
        } else {
            content
        }
    }
}
