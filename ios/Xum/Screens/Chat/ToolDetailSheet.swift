import SwiftUI
import UIKit

/// Step detail (docs/02 §9, H7): one tool call with its siblings in the card, tabs by tool, Copy
/// and Ask About This. A `.large` sheet on compact width, the chat's side column on regular width.
struct ToolDetailSheet: View {
    let tool: ToolCall
    /// Receives the quoted reference; the composer appends it (`StepText.appending`).
    var onAsk: (String) -> Void = { _ in }
    /// Set when shown as the side panel, where there is no presentation to dismiss.
    var onClose: (() -> Void)?
    /// The steps of the card `tool` is in, for "Step n of m" and previous / next.
    var steps: [ToolCall] = []
    /// Previous / next move the selection here; without it the detail moves on its own.
    var onNavigate: ((ToolCall) -> Void)?

    @Environment(\.dismiss) private var dismissPresentation
    private func dismiss() { if let onClose { onClose() } else { dismissPresentation() } }
    @State private var localId: String?
    @State private var pickedTab: StepTab?
    @State private var copied = false

    private var list: [ToolCall] { steps.contains(where: { $0.id == tool.id }) ? steps : [tool] }
    private var current: ToolCall {
        if onNavigate == nil, let localId, let t = list.first(where: { $0.id == localId }) { return t }
        return tool
    }
    private var index: Int { list.firstIndex { $0.id == current.id } ?? 0 }
    private var tabs: [StepTab] { StepTab.tabs(for: current.name) }
    private var tab: StepTab { pickedTab.flatMap { tabs.contains($0) ? $0 : nil } ?? tabs[0] }

    var body: some View {
        VStack(spacing: 0) {
            header
                .padding(.horizontal, 16)
                .padding(.top, 12)
            summary
                .padding(.horizontal, 20)
                .padding(.top, 14)
            Picker("Step detail", selection: Binding(get: { tab }, set: { pickedTab = $0 })) {
                ForEach(tabs, id: \.self) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16)
            .padding(.top, 14)
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .padding(.horizontal, 16)
                .padding(.top, 12)
            bottomBar
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
        }
        .background(XumColor.surfacePrimary)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(1.5))
            copied = false
        }
    }

    private func go(_ delta: Int) {
        let i = index + delta
        guard list.indices.contains(i) else { return }
        pickedTab = nil
        if let onNavigate { onNavigate(list[i]) } else { localId = list[i].id }
    }

    private var header: some View {
        HStack(spacing: 8) {
            roundButton("xmark", label: "Close") { dismiss() }
            Spacer(minLength: 8)
            Text("Step \(index + 1) of \(list.count)")
                .textStyle(.rowTitle, size: 17)
                .foregroundStyle(XumColor.contentPrimary)
                .monospacedDigit()
            Spacer(minLength: 8)
            HStack(spacing: 6) {
                roundButton("chevron.up", label: "Previous step") { go(-1) }.disabled(index == 0)
                roundButton("chevron.down", label: "Next step") { go(1) }.disabled(index >= list.count - 1)
            }
        }
    }

    private func roundButton(_ icon: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 15, weight: .semibold))
                .frame(width: 44, height: 44)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(XumColor.contentPrimary)
        .glassCircle()
        .accessibilityLabel(label)
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: ToolMeta.icon(current.name))
                    .font(.system(size: 14))
                    .foregroundStyle(XumColor.contentSecondary)
                Text(summaryTarget)
                    .textStyle(.code, size: 16)
                    .foregroundStyle(XumColor.contentPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            HStack(spacing: 4) {
                if let code = StepText.exitCode(current) {
                    Text("exit \(code)").foregroundStyle(code == 0 ? XumColor.success : XumColor.destructive)
                } else if current.state != .done {
                    Text(current.state.label).foregroundStyle(stateColor)
                }
                if !metaTail.isEmpty {
                    Text((hasLead ? "· " : "") + metaTail).foregroundStyle(XumColor.contentSecondary)
                }
            }
            .textStyle(.meta)
            .monospacedDigit()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    /// The full command or path: the row truncates it, the detail wraps it.
    private var summaryTarget: String {
        if current.name == "bash" { return current.input["script"]?.string ?? current.input["command"]?.string ?? "" }
        return ToolMeta.summary(current)
    }

    private var hasLead: Bool { StepText.exitCode(current) != nil || current.state != .done }

    private var stateColor: Color {
        switch current.state {
        case .running: XumColor.contentLink
        case .failed: XumColor.destructive
        case .interrupted: XumColor.warning
        case .done: XumColor.contentSecondary
        }
    }

    private var metaTail: String {
        var parts: [String] = []
        if let d = current.duration { parts.append(ChatFormat.duration(d)) }
        if let s = current.startedAt { parts.append(ChatFormat.time.string(from: s)) }
        return parts.joined(separator: " · ")
    }

    private var diff: [StepDiffLine] { ToolMeta.diffLines(current) }

    private var outputText: String {
        let out = StepText.output(current.output)
        return out.isEmpty && current.state == .running ? current.liveOutput : out
    }

    private var fileLines: [StepFileLine] {
        if StepKind.of(current.name) == .read { return StepFileLine.parse(StepText.output(current.output), numbered: true) }
        let text = ToolMeta.editTexts(current)?.new ?? ""
        return StepFileLine.parse(text, numbered: false)
    }

    private var resultText: String {
        guard let output = current.output, !output.isNull else { return "" }
        let text = StepText.output(output)
        return text.isEmpty ? output.prettyString : text
    }

    @ViewBuilder private var content: some View {
        switch tab {
        case .output:
            if outputText.isEmpty { emptyText(current.state == .running ? "No output yet." : "No output.") } else {
                StepCodeView(lines: StepFileLine.parse(outputText, numbered: false).map { .init(text: $0.text) })
            }
        case .diff:
            if diff.isEmpty { emptyText("No file changes in this call.") } else {
                StepCodeView(lines: diff.map(StepCodeView.Line.init), path: path)
            }
        case .file:
            if fileLines.isEmpty { emptyText("This call has no file content.") } else {
                StepCodeView(lines: fileLines.map { .init(text: $0.text, number: $0.number) }, path: path)
            }
        case .result:
            if resultText.isEmpty { emptyText(current.state == .running ? "No result yet." : "No result.") } else {
                StepCodeView(lines: StepFileLine.parse(resultText, numbered: false).map { .init(text: $0.text) })
            }
        case .call:
            StepCodeView(lines: StepFileLine.parse(current.input.prettyString, numbered: false).map { .init(text: $0.text) })
        }
    }

    private var path: String? { current.input["path"]?.string ?? current.input["file_path"]?.string }

    private func emptyText(_ s: String) -> some View {
        Text(s)
            .textStyle(.callout)
            .foregroundStyle(XumColor.contentSecondary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 40)
    }

    /// What Copy takes: the open tab's text.
    private var copyText: String {
        switch tab {
        case .output: outputText
        case .diff: StepDiff.text(diff)
        case .file: fileLines.map(\.text).joined(separator: "\n")
        case .result: resultText
        case .call: current.input.prettyString
        }
    }

    private var bottomBar: some View {
        HStack(spacing: 10) {
            Button {
                UIPasteboard.general.string = copyText
                copied = true
            } label: {
                ActionLabel(title: copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
            }
            .secondaryActionStyle(controlSize: .large)
            Button {
                onAsk(StepText.askReference(current))
                dismiss()
            } label: {
                ActionLabel(title: "Ask About This")
            }
            .primaryActionStyle(controlSize: .large)
        }
    }
}

/// Mono lines that scroll both ways inside a bordered box, so nothing is cut off. Numbers show
/// only when a line has a real one; diff rows carry their sign and tint.
struct StepCodeView: View {
    struct Line: Equatable {
        var text: String
        var number: Int?
        var kind: StepDiffLine.Kind?

        init(text: String, number: Int? = nil, kind: StepDiffLine.Kind? = nil) {
            self.text = text
            self.number = number
            self.kind = kind
        }

        init(_ d: StepDiffLine) {
            self.init(text: d.text, number: d.kind == .del ? d.oldNumber : d.newNumber, kind: d.kind)
        }
    }

    let lines: [Line]
    var path: String?

    @State private var viewport: CGFloat = 0

    private var numberWidth: CGFloat? {
        let maxNumber = lines.compactMap(\.number).max()
        return maxNumber.map { CGFloat(String($0).count) * 8 + 8 }
    }

    private var isDiff: Bool { lines.contains { $0.kind != nil } }

    var body: some View {
        ScrollView([.vertical, .horizontal]) {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in row(line) }
            }
            .padding(.vertical, 8)
            .frame(minWidth: viewport, alignment: .leading)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { viewport = $0 }
        .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: XumMetrics.cardRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: XumMetrics.cardRadius, style: .continuous).strokeBorder(XumColor.border))
        .clipShape(RoundedRectangle(cornerRadius: XumMetrics.cardRadius, style: .continuous))
    }

    @ViewBuilder private func row(_ line: Line) -> some View {
        HStack(spacing: 0) {
            if let numberWidth {
                Text(line.number.map(String.init) ?? "")
                    .foregroundStyle(XumColor.contentSecondary)
                    .frame(width: numberWidth, alignment: .trailing)
                    .padding(.trailing, 8)
            }
            if isDiff {
                Text(sign(line.kind))
                    .foregroundStyle(line.kind == .add ? XumColor.gitAdded : XumColor.gitDeleted)
                    .frame(width: 16)
            }
            Group {
                if line.kind == .hunk {
                    Text(line.text).foregroundStyle(XumColor.highlightSky)
                } else if isDiff {
                    Text(Syntax.highlight(line.text.isEmpty ? " " : line.text, path: path))
                } else {
                    Text(line.text.isEmpty ? " " : line.text)
                }
            }
            .fixedSize()
            .padding(.trailing, 12)
        }
        .padding(.leading, isDiff || numberWidth != nil ? 4 : 12)
        .textStyle(.code, size: 12.5)
        .foregroundStyle(XumColor.contentPrimary)
        .frame(minHeight: 20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(background(line.kind))
    }

    private func sign(_ kind: StepDiffLine.Kind?) -> String {
        switch kind {
        case .add: "+"
        case .del: "-"
        default: " "
        }
    }

    private func background(_ kind: StepDiffLine.Kind?) -> Color? {
        switch kind {
        case .del: XumColor.surfaceGitDeleted
        case .add: XumColor.surfaceGitAdded
        default: nil
        }
    }
}

/// Segmented control: the selected pill raised on `surface-tertiary` in a `surface-secondary` track.
struct SegmentedTabs: View {
    let options: [String]
    @Binding var selection: Int

    var body: some View {
        HStack(spacing: 0) {
            ForEach(options.indices, id: \.self) { i in
                Button { selection = i } label: {
                    Text(options[i])
                        .font(.geist(14, weight: .medium))
                        .foregroundStyle(i == selection ? XumColor.contentPrimary : XumColor.contentSecondary)
                        .frame(maxWidth: .infinity)
                        .frame(height: 32)
                        .background {
                            if i == selection {
                                Capsule()
                                    .fill(XumColor.surfaceTertiary)
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(2)
        .background(XumColor.surfaceSecondary, in: Capsule())
        .overlay(Capsule().strokeBorder(XumColor.border))
    }
}

/// One line of the phone's own LCS diff of an edit's before and after text.
struct DiffLine {
    enum Kind { case context, del, add }
    let kind: Kind
    let text: String
}

enum Diff {
    /// Line diff (LCS) between two strings; huge inputs fall back to plain removals + additions.
    static func build(old: String, new: String) -> [DiffLine] {
        var a = old.isEmpty ? [] : old.components(separatedBy: "\n")
        var b = new.isEmpty ? [] : new.components(separatedBy: "\n")
        // A trailing newline is not a content line.
        if a.last?.isEmpty == true { a.removeLast() }
        if b.last?.isEmpty == true { b.removeLast() }
        if a.isEmpty, b.isEmpty { return [] }
        if a.count * b.count > 250_000 {
            var out: [DiffLine] = []
            for l in a { out.append(DiffLine(kind: .del, text: l)) }
            for l in b { out.append(DiffLine(kind: .add, text: l)) }
            return out
        }
        let n = a.count, m = b.count
        var table = [[Int]](repeating: [Int](repeating: 0, count: m + 1), count: n + 1)
        for i in stride(from: n - 1, through: 0, by: -1) {
            for j in stride(from: m - 1, through: 0, by: -1) {
                table[i][j] = a[i] == b[j] ? table[i + 1][j + 1] + 1 : max(table[i + 1][j], table[i][j + 1])
            }
        }
        var out: [DiffLine] = []
        var i = 0, j = 0
        while i < n, j < m {
            if a[i] == b[j] {
                out.append(DiffLine(kind: .context, text: a[i]))
                i += 1
                j += 1
            } else if table[i + 1][j] >= table[i][j + 1] {
                out.append(DiffLine(kind: .del, text: a[i]))
                i += 1
            } else {
                out.append(DiffLine(kind: .add, text: b[j]))
                j += 1
            }
        }
        while i < n {
            out.append(DiffLine(kind: .del, text: a[i]))
            i += 1
        }
        while j < m {
            out.append(DiffLine(kind: .add, text: b[j]))
            j += 1
        }
        return out
    }
}