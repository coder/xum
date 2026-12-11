import SwiftUI
import UIKit

/// `propose_plan` as the plan card (docs/02 §7, H6): title, first steps, the whole plan in a
/// reader, Implement and Revise on the latest plan, and a More menu.
struct PlanCard: View {
    let tool: ToolCall
    let modelName: String?
    let timestamp: Date?
    let canImplement: Bool
    /// The plan file's current text (`workspace.getPlanContent`), for the latest plan only:
    /// current calls keep the plan in that file, not in their input or result.
    var fileContent: String?
    var onImplement: () -> Void = {}
    /// Focuses the composer to ask for changes; the agent stays Plan. Hidden when nil.
    var onRevise: (() -> Void)?
    /// The web's Start Here (`workspace.replaceChatHistory`); hidden from the menu when nil.
    var onStartHere: (() async throws -> Void)?
    /// A turn is running or the transcript is not caught up (the web's useStartHereGate).
    var startHereDisabled = false

    static let previewSteps = 4

    @State private var readerOpen = false
    @State private var confirmingStartHere = false
    @State private var startHereError: String?

    private var markdown: String {
        fileContent ?? tool.input["plan"]?.string ?? tool.output?["planContent"]?.string ?? ""
    }

    private var planPath: String? { tool.output?["planPath"]?.string }

    private var plan: PlanCardSummary {
        PlanCardSummary(markdown: markdown, inputTitle: fileContent == nil ? tool.input["title"]?.string : nil, planPath: planPath)
    }

    var body: some View {
        let plan = plan
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                StatusDot(color: XumColor.agentPlan, size: 9)
                Text("Plan").textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentPrimary)
                Spacer(minLength: 8)
                if let meta = plan.meta {
                    Text(meta).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.middle)
                }
            }
            .frame(minHeight: 48)
            .padding(.horizontal, 14)
            .accessibilityElement(children: .combine)
            Divider().overlay(XumColor.border)
            VStack(alignment: .leading, spacing: 10) {
                Text(plan.title)
                    .textStyle(.rowTitle, size: 17)
                    .fontWeight(.semibold)
                    .foregroundStyle(XumColor.contentPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                ForEach(Array(plan.steps.prefix(Self.previewSteps).enumerated()), id: \.offset) { i, step in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(String(format: "%02d", i + 1)).textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
                        MarkdownInline(text: step, size: 15).font(.geist(15)).foregroundStyle(XumColor.contentPrimary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                if markdown.isEmpty, let planPath {
                    Text("Plan saved to \(planPath)").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                } else if !markdown.isEmpty {
                    Button("Show the whole plan") { readerOpen = true }
                        .textStyle(.rowTitle, size: 15)
                        .foregroundStyle(XumColor.contentLink)
                        .frame(minHeight: 44)
                        .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 14)
            HStack(spacing: 8) {
                // Implement only a plan the user can read.
                if canImplement, !markdown.isEmpty {
                    Button("Implement", action: onImplement).buttonStyle(CardChipStyle(kind: .primary))
                    if let onRevise { Button("Revise", action: onRevise).buttonStyle(CardChipStyle(kind: .secondary)) }
                }
                Spacer(minLength: 0)
                moreMenu
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .card(radius: 18, stroke: XumColor.contentLink.opacity(0.4))
        .fullScreenCover(isPresented: $readerOpen) {
            PlanReader(title: plan.fileName ?? plan.title, markdown: markdown)
        }
        .alert("Start Here", isPresented: $confirmingStartHere) {
            Button("Cancel", role: .cancel) {}
            Button("OK") { startHere() }
        } message: {
            Text("This will start a new context from this message and preserve earlier chat history.")
        }
        .alert("Something went wrong", isPresented: Binding(get: { startHereError != nil }, set: { if !$0 { startHereError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(startHereError ?? "") }
    }

    /// ProposePlanToolCall's Copy, Copy file path and Start Here, with the same inputs.
    private var moreMenu: some View {
        Menu {
            Button { UIPasteboard.general.string = markdown } label: { Label("Copy Plan", systemImage: "doc.on.doc") }
                .disabled(markdown.isEmpty)
            if let planPath {
                Button { UIPasteboard.general.string = planPath } label: { Label("Copy File Path", systemImage: "link") }
            }
            if onStartHere != nil {
                Button { confirmingStartHere = true } label: { Label("Start Here", systemImage: "text.line.first.and.arrowtriangle.forward") }
                    .disabled(startHereDisabled)
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(XumColor.contentPrimary)
                .frame(width: 36, height: 36)
                .background(XumColor.surfaceTertiary, in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("More: copy, copy file path, start a new chat from this plan")
    }

    private func startHere() {
        guard let onStartHere else { return }
        Task {
            do { try await onStartHere() } catch { startHereError = error.localizedDescription }
        }
    }
}

/// The whole plan, rendered, over the chat.
struct PlanReader: View {
    let title: String
    let markdown: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                AssistantTextView(text: markdown)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 16)
                    .textSelection(.enabled)
            }
            .background(XumColor.surfacePrimary)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .topBarLeading) {
                    Button { UIPasteboard.general.string = markdown } label: { Label("Copy Plan", systemImage: "doc.on.doc") }
                }
            }
        }
    }
}

/// A 36 pt capsule inside a card, with a 44 pt hit area (docs/05 §4).
struct CardChipStyle: ButtonStyle {
    enum Kind { case primary, secondary, ghost }
    let kind: Kind
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .textStyle(.rowTitle, size: 15)
            .foregroundStyle(kind == .primary ? XumColor.contentInvert : isEnabled ? XumColor.contentPrimary : XumColor.contentSecondary)
            .padding(.horizontal, 18)
            .frame(minHeight: 36)
            .background {
                switch kind {
                case .primary: Capsule().fill(XumColor.surfaceInvertPrimary)
                case .secondary: Capsule().fill(XumColor.surfaceTertiary)
                case .ghost: Capsule().strokeBorder(XumColor.borderSecondary)
                }
            }
            .opacity(configuration.isPressed ? 0.7 : isEnabled ? 1 : 0.5)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
    }
}

/// The transcript's quiet line for answered questions; Show expands them (docs/02 §3.1).
struct AnsweredQuestionsLine: View {
    let answered: AnsweredQuestions
    @State private var expanded = false
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                layoutIntent?()
                expanded.toggle()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold))
                    Text(answered.summary).textStyle(.caption)
                    Text(expanded ? "Hide" : "Show").textStyle(.caption).foregroundStyle(XumColor.contentLink)
                }
                .foregroundStyle(XumColor.contentSecondary)
                .frame(minHeight: 32)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            if expanded {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(Array(answered.items.enumerated()), id: \.offset) { _, item in
                        VStack(alignment: .leading, spacing: 3) {
                            if !item.header.isEmpty { SectionLabel(item.header) }
                            Text(item.question).textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                            Text(item.answer.isEmpty ? "Skipped" : item.answer)
                                .textStyle(.callout)
                                .foregroundStyle(item.answer.isEmpty ? XumColor.contentSecondary : XumColor.contentPrimary)
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityElement(children: .combine)
                    }
                }
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(XumColor.border).frame(width: 2) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The question card's collapse decision, web `useChainExpansion` parity: the header collapses the
/// card to one bar, and a question that arrives after the collapse re-opens it, so new questions
/// never stay hidden.
enum QuestionCardExpansion {
    /// Whether the card shows its form: it does unless the user collapsed it over exactly the
    /// rows still open; any open row outside that set re-opens it.
    static func isExpanded(collapsedOver: Set<String>?, openRowIds: Set<String>) -> Bool {
        guard let collapsedOver else { return true }
        return openRowIds.contains { !collapsedOver.contains($0) }
    }

    /// The collapse state after the open rows change: once nothing is open any more the collapse
    /// resets, so a later question starts expanded.
    static func pruned(collapsedOver: Set<String>?, openRowIds: Set<String>) -> Set<String>? {
        openRowIds.isEmpty ? nil : collapsedOver
    }
}

/// The open `ask_user_question` call (docs/02 §8, H5): one question per page, nothing chosen at/// The open `ask_user_question` call (docs/02 §8, H5): one question per page, nothing chosen at
/// first, Back / Skip / Next, Submit on the last page. Docked above the composer on compact
/// width, where it scrolls inside itself up to 55% of the window; the side panel on regular width.
struct QuestionCard: View {
    let question: PendingQuestion
    /// Full-height side panel on the Duo inner display.
    var panel = false
    /// The store's copy, so the choices survive the card moving between panel and dock.
    @Binding var form: QuestionForm
    /// Its answer is on its way.
    var busy = false
    /// The docked card's room in the chat, which the keyboard shrinks.
    var maxHeight: CGFloat?
    /// Whether the card shows its form; collapsed it is one bar above the composer.
    var expanded = true
    var onToggle: () -> Void = {}
    var onSubmit: (QuestionAnswers) -> Void = { _ in }

    @State private var windowHeight: CGFloat = 0
    @State private var bodyHeight: CGFloat = 0
    @State private var chromeHeight: CGFloat = 0
    @FocusState private var otherFocused: Bool

    private var index: Int { form.index }
    private var q: PendingQuestion.Question { question.questions[index] }
    private var isLast: Bool { index == question.questions.count - 1 }

    static let maxWindowFraction: CGFloat = 0.55

    var body: some View {
        if expanded {
            expandedBody
        } else {
            collapsedBar
        }
    }

    private var expandedBody: some View {
        VStack(alignment: .leading, spacing: 0) {
            headerButton
                .padding(.bottom, 10)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { chromeHeight = $0 + buttonsHeight }
            ScrollViewReader { proxy in
                ScrollView {
                    questionBody
                        .id(Self.bodyID)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { bodyHeight = $0; followOther(proxy) }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: panel ? nil : scrollHeight)
                .frame(maxHeight: panel ? .infinity : nil)
                // The typed answer grows to four lines and the keyboard shrinks the card: keep the
                // field's last line, where the caret is, in view.
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { _ in followOther(proxy) }
                .onChange(of: otherFocused) { followOther(proxy) }
                // A scroll during the keyboard's animation lands short of the field's bottom.
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in followOther(proxy) }
                // Each question opens at its text, not at the offset the last one was left at.
                .onChange(of: index) { proxy.scrollTo(Self.bodyID, anchor: .top) }
            }
            buttons
                .padding(.top, 10)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { buttonsHeight = $0 }
        }
        .padding(.init(top: 16, leading: 16, bottom: 10, trailing: 16))
        .modifier(QuestionChrome(panel: panel))
        .background { WindowHeightReader { windowHeight = $0 } }
        .onChange(of: index) { otherFocused = false }
    }

    @State private var buttonsHeight: CGFloat = 0
    private static let otherFieldID = "other-answer"
    private static let bodyID = "question-body"

    private func followOther(_ proxy: ScrollViewProxy) {
        guard otherFocused else { return }
        proxy.scrollTo(Self.otherFieldID, anchor: .bottom)
    }

    /// The card is at most 55% of the window (docs/04 §2); what does not fit scrolls.
    private var scrollHeight: CGFloat { min(bodyHeight, scrollLimit ?? bodyHeight) }

    private var scrollLimit: CGFloat? {
        guard !panel, windowHeight > 0 else { return nil }
        var limit = max(120, windowHeight * Self.maxWindowFraction - chromeHeight - 26)
        if let maxHeight { limit = min(limit, max(60, maxHeight - chromeHeight - 26)) }
        return limit
    }

    /// The typed answer grows up to five lines, fewer where the keyboard leaves the card less
    /// room, so the whole field stays in view and scrolls its own text past that.
    private var ownAnswerMaxLines: Int {
        guard let scrollLimit else { return Self.ownAnswerMaxLines }
        let fits = Int((scrollLimit - Self.ownAnswerPadding * 2) / ownAnswerLineHeight)
        return min(Self.ownAnswerMaxLines, max(1, fits))
    }

    private struct QuestionChrome: ViewModifier {
        let panel: Bool
        func body(content: Content) -> some View {
            if panel {
                content.frame(maxHeight: .infinity, alignment: .top)
            } else {
                content.card(radius: 24, stroke: XumColor.warning.opacity(0.34))
            }
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            topicChip(q.header)
            Spacer(minLength: 8)
            Text("\(index + 1) of \(question.questions.count)")
                .textStyle(.meta)
                .monospacedDigit()
                .foregroundStyle(XumColor.contentSecondary)
            Image(systemName: "chevron.down")
                .textStyle(.meta)
                .foregroundStyle(XumColor.contentSecondary)
        }
    }

    private var headerButton: some View {
        Button(action: onToggle) { header }
            .buttonStyle(.plain)
            .accessibilityLabel("Question card")
            .accessibilityValue("Expanded")
            .accessibilityHint("Collapses the question card")
    }

    /// The card collapsed to one bar: topic, the first question, "1 of N" and the chevron.
    private var collapsedBar: some View {
        Button(action: onToggle) {
            HStack(spacing: 8) {
                topicChip(question.questions.first?.header ?? "")
                Text(question.questions.first?.question ?? "")
                    .textStyle(.callout, size: 15)
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 8)
                Text("1 of \(question.questions.count)")
                    .textStyle(.meta)
                    .monospacedDigit()
                    .foregroundStyle(XumColor.contentSecondary)
                Image(systemName: "chevron.up")
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
            }
        }
        .buttonStyle(.plain)
        .padding(.init(top: 16, leading: 16, bottom: 10, trailing: 16))
        .modifier(QuestionChrome(panel: panel))
        .accessibilityLabel("Question card")
        .accessibilityValue("Collapsed")
        .accessibilityHint("Expands the question card")
    }

    @ViewBuilder private func topicChip(_ header: String) -> some View {
        if !header.isEmpty {
            Text(header)
                .textStyle(.label)
                .foregroundStyle(XumColor.warning)
                .lineLimit(1)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(XumColor.warning.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        } else {
            Text("Question").textStyle(.label).foregroundStyle(XumColor.warning)
        }
    }

    private var questionBody: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(q.question)
                .textStyle(.rowTitle, size: panel ? 20 : 17)
                .fontWeight(.semibold)
                .foregroundStyle(XumColor.contentPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 4)
                .accessibilityAddTraits(.isHeader)
            ForEach(q.options.indices, id: \.self) { i in optionRow(i) }
            ownAnswerField
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func optionRow(_ i: Int) -> some View {
        let option = q.options[i]
        let selected = form.isChosen(index, i)
        return Button {
            form.toggle(index, option: i, multi: q.multiSelect)
        } label: {
            QuestionOptionLabel(title: QuestionForm.displayLabel(option.label), detail: option.description,
                                recommended: QuestionForm.isRecommended(option.label), selected: selected, multiSelect: q.multiSelect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityHint(q.multiSelect ? "Select one or more" : "Select one")
    }

    /// The own answer is typed straight into the card, below the options, with no row to pick first.
    private var ownAnswerField: some View {
        TextField("Type your own answer", text: Binding(get: { form.otherText[index] ?? "" },
                                                        set: { form.setOther(index, $0, multi: q.multiSelect) }), axis: .vertical)
            .textStyle(.callout, size: 15)
            .lineLimit(1...ownAnswerMaxLines)
            .focused($otherFocused)
            .padding(.horizontal, 14)
            .padding(.vertical, Self.ownAnswerPadding)
            .frame(minHeight: 52)
            .background(XumColor.surfacePrimary, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(XumColor.borderControl))
            .id(Self.otherFieldID)
    }

    private static let ownAnswerMaxLines = 5
    private static let ownAnswerPadding: CGFloat = 10
    /// The callout style's line height at the field's 15 pt.
    @ScaledMetric(relativeTo: .subheadline) private var ownAnswerLineHeight: CGFloat = 21

    private var buttons: some View {
        HStack(spacing: 8) {
            Button("Back") { form.index -= 1 }
                .buttonStyle(CardChipStyle(kind: .ghost))
                .disabled(index == 0)
            Button("Skip") { advance(skipping: true) }
                .buttonStyle(CardChipStyle(kind: .ghost))
            Spacer(minLength: 0)
            Button(isLast ? "Submit" : "Next") { advance(skipping: false) }
                .buttonStyle(CardChipStyle(kind: .primary))
                .disabled(!form.canAdvance(index))
        }
        .disabled(busy)
    }

    private func advance(skipping: Bool) {
        if skipping { form.skip(index) }
        if isLast { onSubmit(form.answers(question.questions)) } else { form.index += 1 }
    }
}

/// An option row of the question card: title, Recommended tag, description, and the trailing mark.
struct QuestionOptionLabel: View {
    let title: String
    let detail: String
    let recommended: Bool
    let selected: Bool
    let multiSelect: Bool

    static let markWidth: CGFloat = 20

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(title).textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentPrimary)
                    if recommended {
                        Text("Recommended").textStyle(.label).foregroundStyle(XumColor.contentSecondary)
                    }
                }
                if !detail.isEmpty {
                    Text(detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            // A fixed slot, empty or not: picking a row must not rewrap its text.
            ZStack {
                if selected {
                    Image(systemName: "checkmark").font(.system(size: 14, weight: .semibold)).foregroundStyle(XumColor.contentPrimary)
                } else if multiSelect {
                    RoundedRectangle(cornerRadius: 4).strokeBorder(XumColor.borderControl).frame(width: 16, height: 16)
                }
            }
            .frame(width: Self.markWidth)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(minHeight: 52)
        .background(selected ? XumColor.surfaceTertiary : .clear, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous)
            .strokeBorder(selected ? XumColor.contentSecondary : XumColor.borderSecondary))
        .contentShape(Rectangle())
    }
}

/// The question card's choices across pages; nothing is chosen until the user picks.
struct QuestionForm: Equatable {
    var index = 0
    var chosen: [Int: Set<Int>] = [:]
    var otherText: [Int: String] = [:]
    var skipped: Set<Int> = []

    func isChosen(_ q: Int, _ option: Int) -> Bool { chosen[q]?.contains(option) == true }

    private func typed(_ q: Int) -> String { (otherText[q] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    func hasAnswer(_ q: Int) -> Bool { !(chosen[q] ?? []).isEmpty || !typed(q).isEmpty }
    func canAdvance(_ q: Int) -> Bool { hasAnswer(q) || skipped.contains(q) }

    mutating func toggle(_ q: Int, option: Int, multi: Bool) {
        skipped.remove(q)
        if multi {
            var set = chosen[q] ?? []
            if set.contains(option) { set.remove(option) } else { set.insert(option) }
            chosen[q] = set
        } else {
            chosen[q] = [option]
            otherText[q] = nil
        }
    }

    /// In a single-select question the typed answer replaces the picked option, as on the web.
    mutating func setOther(_ q: Int, _ text: String, multi: Bool) {
        otherText[q] = text
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        skipped.remove(q)
        if !multi { chosen[q] = [] }
    }

    mutating func skip(_ q: Int) {
        chosen[q] = []
        otherText[q] = nil
        skipped.insert(q)
    }

    /// The answers in the web's shape: chosen labels joined with ", ", then the typed text; a
    /// skipped question answers "".
    func answers(_ questions: [PendingQuestion.Question]) -> QuestionAnswers {
        var out = QuestionAnswers()
        for (i, q) in questions.enumerated() {
            let picked = (chosen[i] ?? []).sorted().filter(q.options.indices.contains)
            let typedText = typed(i)
            var parts = picked.map { q.options[$0].label }
            if !typedText.isEmpty { parts.append(typedText) }
            out.answers[q.question] = parts.joined(separator: ", ")
            out.selections.append(.init(optionNumbers: picked.map { $0 + 1 }, otherText: typedText))
        }
        return out
    }

    static func isRecommended(_ label: String) -> Bool { label.contains("(Recommended)") }

    /// `(Recommended)` is a marker, not copy for the answer.
    static func displayLabel(_ label: String) -> String {
        label
            .replacingOccurrences(of: " (Recommended)", with: "")
            .replacingOccurrences(of: "(Recommended)", with: "")
            .trimmingCharacters(in: .whitespaces)
    }
}

/// Reports the hosting window's height, which the docked question card sizes itself against.
struct WindowHeightReader: UIViewRepresentable {
    var onChange: (CGFloat) -> Void

    func makeUIView(context: Context) -> ReaderView {
        let v = ReaderView()
        v.isUserInteractionEnabled = false
        v.onChange = onChange
        return v
    }

    func updateUIView(_ uiView: ReaderView, context: Context) { uiView.onChange = onChange }

    final class ReaderView: UIView {
        var onChange: ((CGFloat) -> Void)?
        private var last: CGFloat = 0

        override func layoutSubviews() {
            super.layoutSubviews()
            report()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            report()
        }

        private func report() {
            guard let h = window?.bounds.height, h != last else { return }
            last = h
            let callback = onChange
            DispatchQueue.main.async { callback?(h) }
        }
    }
}

/// A submitted question card: the answers by question text (the tool result and metadata), and
/// per question the picked 1-based option numbers plus the user's own text, which a
/// message-delivered answer is built from (the web's buildAnswerSelections).
struct QuestionAnswers: Hashable, Sendable {
    struct Selection: Hashable, Sendable {
        var optionNumbers: [Int]
        var otherText: String
    }
    var answers: [String: String] = [:]
    var selections: [Selection] = []

    /// The web's buildAskUserQuestionAnswerMessage. SECURITY: question text and option labels are
    /// model-authored, so they never go into the user message: it names questions and options by
    /// number and carries only the text the user typed.
    func message(toolCallId: String) -> String {
        let lines = selections.enumerated().map { i, s -> String in
            var parts: [String] = []
            if !s.optionNumbers.isEmpty {
                parts.append("\(s.optionNumbers.count > 1 ? "options" : "option") \(s.optionNumbers.map(String.init).joined(separator: ", "))")
            }
            let other = s.otherText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !other.isEmpty { parts.append("other: \(Self.jsonString(other))") }
            return "- Question \(i + 1): \(parts.isEmpty ? "skipped" : parts.joined(separator: "; "))"
        }
        return (["The user answered your ask_user_question (tool call \(toolCallId)). Questions and options are numbered as in that call:"]
                + lines + ["Revisit any work that assumed differently."]).joined(separator: "\n")
    }

    /// JSON.stringify of a string.
    static func jsonString(_ s: String) -> String {
        let enc = JSONEncoder()
        enc.outputFormatting = [.withoutEscapingSlashes]
        return (try? enc.encode(s)).map { String(decoding: $0, as: UTF8.self) } ?? "\"\(s)\""
    }
}

/// A bash call the sandbox blocked: the user lets it run once outside, or denies it. Same
/// choice and wording as the desktop SandboxApprovalCard.
struct SandboxApprovalCard: View {
    let approval: SandboxApproval
    /// The store holds one answer per block (a second could send the opposite choice); a failed
    /// one lets the user choose again.
    var busy = false
    var onAnswer: (Bool) async throws -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "lock.trianglebadge.exclamationmark").foregroundStyle(XumColor.warning)
                Text("SANDBOX BLOCKED A COMMAND").textStyle(.label).foregroundStyle(XumColor.warning)
            }
            if !approval.reason.isEmpty {
                Text(approval.reason).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ScrollView {
                Text(approval.script).textStyle(.codeBlock).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
            }
            .frame(maxHeight: 120)
            .background(XumColor.surfacePrimary, in: RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous).strokeBorder(XumColor.border))
            Text("Runs once outside the sandbox, with full access to your files, keys and network.")
                .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button { answer(false) } label: {
                    Text("Deny").textStyle(.rowTitle).padding(.horizontal, 6)
                }
                .outlineActionStyle(minHeight: 48)
                Button { answer(true) } label: {
                    ActionLabel(title: "Run outside once")
                }
                .primaryActionStyle(controlSize: .large)
            }
            .disabled(busy)
        }
        .padding(.init(top: 16, leading: 16, bottom: 14, trailing: 16))
        .glassRect(28)
    }

    private func answer(_ approved: Bool) {
        Task { try? await onAnswer(approved) }
    }
}
