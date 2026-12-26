import SwiftUI
import UIKit

/// What the activity line shows now, read once per render of the line.
struct ActivityLineState {
    var todos: [TodoItem]
    var tray: SubAgentTray
    var bashes: [BackgroundProcess]
    var watchers: [Watcher]
    var instructions: ChatInstructions?

    var chips: [ActivityChipKind] {
        ActivityChipKind.allCases.filter { kind in
            switch kind {
            case .todo: !todos.isEmpty
            case .subAgents: !tray.isEmpty
            case .bashes: !bashes.isEmpty
            case .watchers: !watchers.isEmpty
            case .instructions: instructions?.isActive == true
            }
        }
    }
}

/// The composer's activity line (the web's ChatActivityLine): one chip per kind of activity,
/// each opening its list in the activity panel. It replaces the TODO dock, so the line takes one
/// row whatever runs; chips that do not fit fold into "+N".
struct ActivityLine: View {
    let state: ActivityLineState
    @Binding var open: ActivityChipKind?
    let prs: [PRBadgeEntry]

    var body: some View {
        let chips = state.chips
        if !chips.isEmpty || !prs.isEmpty {
            HStack(spacing: ComposerMetrics.spacing) {
                if chips.isEmpty {
                    Spacer(minLength: 0)
                } else {
                    ViewThatFits(in: .horizontal) {
                        ForEach(Array(ActivityOverflow.candidates(chips).enumerated()), id: \.offset) { _, c in
                            line(c.shown, hidden: c.hidden)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                if prs.count == 1 {
                    PRBadgeView(entry: prs[0]).fixedSize()
                } else if !prs.isEmpty {
                    PRListBadgeView(entries: prs).fixedSize()
                }
            }
            // At accessibility sizes even TODO, +N and the PR can exceed a phone's width.
            .dynamicTypeSize(...(prs.isEmpty ? DynamicTypeSize.accessibility5 : .xxxLarge))
        }
    }

    private func line(_ shown: [ActivityChipKind], hidden: [ActivityChipKind]) -> some View {
        HStack(spacing: ComposerMetrics.spacing) {
            ForEach(shown) { chip($0) }
            if shown.last == .todo || shown.isEmpty { Spacer(minLength: 0) }
            if !hidden.isEmpty { more(hidden) }
        }
    }

    @ViewBuilder private func chip(_ kind: ActivityChipKind) -> some View {
        Button { open = open == kind ? nil : kind } label: { chipLabel(kind) }
            .buttonStyle(.plain)
            .accessibilityLabel(accessibilityLabel(kind))
            .accessibilityAddTraits(open == kind ? .isSelected : [])
    }

    @ViewBuilder private func chipLabel(_ kind: ActivityChipKind) -> some View {
        switch kind {
        case .todo:
            TodoChipLabel(todos: state.todos, isPresented: open == kind)
        case .subAgents:
            HStack(spacing: 5) {
                Image(systemName: state.tray.namesWorkflows ? "point.3.connected.trianglepath.dotted" : "person.2")
                    .font(.system(size: 12, weight: .semibold))
                Text("\(state.tray.count)").monospacedDigit()
                if state.tray.isLive { LiveDot() }
            }
            .composerChip(isPresented: open == kind, floating: true)
        case .bashes:
            HStack(spacing: 5) {
                Image(systemName: "terminal").font(.system(size: 12, weight: .semibold))
                Text("\(state.bashes.count)").monospacedDigit()
                if state.bashes.contains(where: \.isRunning) { LiveDot() }
            }
            .composerChip(isPresented: open == kind, floating: true)
        case .watchers:
            HStack(spacing: 5) {
                Image(systemName: "eye").font(.system(size: 12, weight: .semibold))
                Text("\(state.watchers.count)").monospacedDigit()
            }
            .composerChip(isPresented: open == kind, floating: true)
        case .instructions:
            Image(systemName: "book")
                .font(.system(size: 12, weight: .semibold))
                .composerChip(isPresented: open == kind, floating: true)
        }
    }

    private func more(_ hidden: [ActivityChipKind]) -> some View {
        Menu {
            ForEach(hidden) { kind in
                Button { open = kind } label: { Text(tabTitle(kind, state: state)) }
            }
        } label: {
            Text("+\(hidden.count)").monospacedDigit()
                .composerChip(isPresented: open.map { hidden.contains($0) } ?? false, floating: true)
        }
        .accessibilityLabel("\(hidden.count) more")
    }

    private func accessibilityLabel(_ kind: ActivityChipKind) -> String {
        switch kind {
        case .todo:
            let done = state.todos.filter { $0.status == "completed" }.count
            return "TODO, \(done) of \(state.todos.count) done" + (TodoLine.current(state.todos).map { ": \($0.content)" } ?? "")
        case .subAgents: return state.tray.chipLabel
        case .bashes: return BackgroundBashes.chipLabel(state.bashes.count)
        case .watchers: return Watchers.chipLabel(state.watchers.count)
        case .instructions: return "Chat Instructions: \(state.instructions?.firstLine ?? "")"
        }
    }
}

func tabTitle(_ kind: ActivityChipKind, state: ActivityLineState) -> String {
    switch kind {
    case .todo: "TODO \(state.todos.filter { $0.status == "completed" }.count)/\(state.todos.count)"
    case .subAgents: "\(state.tray.tabTitle) \(state.tray.count)"
    case .bashes: "Bashes \(state.bashes.count)"
    case .watchers: "Watchers \(state.watchers.count)"
    case .instructions: "Instructions"
    }
}

/// The chips' live dot: something under the chip is still running.
private struct LiveDot: View {
    var body: some View { StatusDot(color: XumColor.success, size: 6) }
}

struct TodoChipLabel: View {
    let todos: [TodoItem]
    let isPresented: Bool
    @Environment(\.horizontalSizeClass) private var sizeClass

    var body: some View {
        let regular = sizeClass == .regular
        HStack(spacing: ComposerMetrics.spacing) {
            TodoRing(todos: todos)
            let step = Text(TodoLine.current(todos)?.content ?? "TODO").truncationMode(.tail)
            if regular {
                Text("\(todos.filter { $0.status == "completed" }.count)/\(todos.count)")
                    .monospacedDigit()
                    .foregroundStyle(XumColor.contentSecondary)
                    .layoutPriority(1)
                step
            } else {
                // Compact overflow fitting reserves the step's ideal width before truncating it.
                step.frame(minWidth: 40, idealWidth: 104, maxWidth: .infinity, alignment: .leading)
            }
        }
        .composerChip(isPresented: isPresented, floating: true)
        .frame(maxWidth: regular ? XumMetrics.todoChipWidth : nil, alignment: .leading)
        .fixedSize(horizontal: regular, vertical: false)
    }
}

/// The TODO chip's progress ring (TodoProgressRing).
private struct TodoRing: View {
    let todos: [TodoItem]
    var body: some View {
        let done = todos.isEmpty ? 0 : Double(todos.filter { $0.status == "completed" }.count) / Double(todos.count)
        ZStack {
            Circle().stroke(XumColor.borderControl, lineWidth: 2)
            Circle().trim(from: 0, to: done).stroke(XumColor.success, style: StrokeStyle(lineWidth: 2, lineCap: .round)).rotationEffect(.degrees(-90))
        }
        .frame(width: 13, height: 13)
    }
}

// MARK: - Panel

/// The activity panel: the open chip's list, with a tab per chip of the line (the web's phone
/// sheet). Sub-agent rows open their chat; bash rows show their output or terminate; watcher
/// rows stop.
struct ActivityPanel: View {
    let state: ActivityLineState
    let lineStore: ActivityLineStore
    @Binding var open: ActivityChipKind?
    var onOpenWorkspace: (String) -> Void
    @State private var viewing: BackgroundProcess?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                // Chat Instructions stay editable from the menu while off or blank, when they have
                // no chip (the web's Instructions tab).
                let chips = state.chips + (open == .instructions && !state.chips.contains(.instructions) ? [.instructions] : [])
                if chips.count > 1 {
                    Picker("Activity", selection: Binding(get: { open ?? chips[0] }, set: { open = $0 })) {
                        ForEach(chips) { Text(tabTitle($0, state: state)).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
                }
                if let kind = open, chips.contains(kind) {
                    content(kind)
                } else {
                    ContentUnavailableView("Nothing running", systemImage: "checkmark.circle")
                }
            }
            .navigationTitle(open.map(title) ?? "Activity")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { open = nil } label: { Image(systemName: "xmark") }.accessibilityLabel("Close")
                }
            }
            .navigationDestination(item: $viewing) { p in BashOutputView(process: p, lineStore: lineStore) }
        }
        .background(XumColor.surfacePrimary)
    }

    private func title(_ kind: ActivityChipKind) -> String {
        switch kind {
        case .todo: "TODO"
        case .subAgents: state.tray.panelTitle
        case .bashes: "Background bashes"
        case .watchers: "Watchers"
        case .instructions: "Chat Instructions"
        }
    }

    @ViewBuilder private func content(_ kind: ActivityChipKind) -> some View {
        switch kind {
        case .todo: list(meta: TodoLine.meta(state.todos)) { TodoRows(todos: state.todos) }
        case .subAgents: list(meta: state.tray.panelMeta) { SubAgentRows(tray: state.tray, onOpen: { id in open = nil; onOpenWorkspace(id) }) }
        case .bashes:
            list(meta: BackgroundBashes.panelMeta(state.bashes)) {
                BashRows(processes: state.bashes, terminating: lineStore.terminating,
                         onOutput: { viewing = $0 }, onTerminate: { id in Task { await lineStore.terminate(id) } })
                if let error = lineStore.lastError {
                    Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
                        .onTapGesture { lineStore.dismissError() }
                }
            }
        case .watchers:
            list(meta: Watchers.panelMeta) {
                WatcherRows(lineStore: lineStore)
            }
        case .instructions: InstructionsEditor(lineStore: lineStore)
        }
    }

    private func list(meta: String, @ViewBuilder rows: () -> some View) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 4) {
                Text(meta).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).padding(.horizontal, 4).padding(.bottom, 4)
                rows()
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct TodoRows: View {
    let todos: [TodoItem]
    var body: some View {
        ForEach(Array(todos.enumerated()), id: \.offset) { _, todo in
            HStack(alignment: .top, spacing: 10) {
                icon(todo.status).frame(width: 16, height: 18)
                VStack(alignment: .leading, spacing: 2) {
                    Text(todo.content)
                        .textStyle(.callout)
                        .strikethrough(todo.status == "completed")
                        .foregroundStyle(todo.status == "completed" ? XumColor.contentSecondary : XumColor.contentPrimary)
                    if let reason = todo.waitingOn, todo.status != "completed" {
                        Text("Waiting on \(reason)").textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
                    }
                }
            }
            .padding(.vertical, 6)
            .padding(.horizontal, 4)
        }
    }

    @ViewBuilder private func icon(_ status: String) -> some View {
        switch status {
        case "completed": Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(XumColor.success)
        case "in_progress": WorkingSpinner(size: 14)
        default: Circle().strokeBorder(XumColor.borderControl, lineWidth: 1).frame(width: 14, height: 14)
        }
    }
}

private struct SubAgentRows: View {
    let tray: SubAgentTray
    var onOpen: (String) -> Void

    var body: some View {
        ForEach(tray.subAgents) { row($0, indent: $0.depth - 1) }
        ForEach(tray.workflowGroups) { group in
            Label(group.title, systemImage: "point.3.connected.trianglepath.dotted")
                .textStyle(.meta)
                .foregroundStyle(XumColor.contentSecondary)
                .lineLimit(1)
                .padding(.horizontal, 4)
                .padding(.top, 8)
            ForEach(group.workers) { row($0, indent: max(0, $0.depth - (group.workers.first?.depth ?? $0.depth)) + 1) }
        }
    }

    private func row(_ agent: SubAgentTray.Agent, indent: Int) -> some View {
        let status = tray.status(agent.workspace)
        return Button { onOpen(agent.workspace.id) } label: {
            HStack(spacing: 10) {
                StatusIcon(status: status).frame(width: 16)
                Text(agent.workspace.displayName).textStyle(.callout).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                Spacer(minLength: 8)
                Text(status.label).textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
                Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(XumColor.contentSecondary)
            }
            .padding(.leading, CGFloat(min(indent, 4)) * 12 + 4)
            .padding(.trailing, 4)
            .frame(minHeight: XumMetrics.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens this sub-agent's chat")
    }
}

private struct StatusIcon: View {
    let status: SubAgentStatus
    var body: some View {
        switch status {
        case .starting, .finishing: WorkingSpinner(color: XumColor.warning, size: 14)
        case .running: WorkingSpinner(color: XumColor.success, size: 14)
        case .queued: glyph("clock", XumColor.contentSecondary)
        case .completed: glyph("checkmark.circle", XumColor.success)
        case .inactive: glyph("checkmark.circle", XumColor.contentSecondary)
        case .interrupted: glyph("slash.circle", XumColor.contentSecondary)
        case .failed: glyph("xmark.circle", XumColor.destructive)
        case .monitoring: glyph("dot.radiowaves.left.and.right", XumColor.contentPrimary)
        case .waiting: glyph("hourglass", XumColor.backgrounded)
        }
    }

    private func glyph(_ name: String, _ color: Color) -> some View {
        Image(systemName: name).font(.system(size: 13, weight: .medium)).foregroundStyle(color)
    }
}

private struct BashRows: View {
    let processes: [BackgroundProcess]
    let terminating: Set<String>
    var onOutput: (BackgroundProcess) -> Void
    var onTerminate: (String) -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            VStack(alignment: .leading, spacing: 6) {
                ForEach(processes) { row($0, now: ctx.date) }
            }
        }
    }

    private func row(_ p: BackgroundProcess, now: Date) -> some View {
        let busy = terminating.contains(p.id)
        return HStack(alignment: .top, spacing: 10) {
            Group { if p.isRunning { LiveDot() } else { Color.clear } }.frame(width: 6, height: 6).padding(.top, 7)
            VStack(alignment: .leading, spacing: 2) {
                Text(p.title).textStyle(.code).foregroundStyle(XumColor.contentPrimary).lineLimit(1).truncationMode(.tail)
                let detail = p.detail
                if !detail.isEmpty { Text(detail).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).lineLimit(1) }
                if let wake = p.wakeText { Text(wake).textStyle(.meta).foregroundStyle(XumColor.contentPrimary) }
            }
            Spacer(minLength: 4)
            if p.isRunning {
                Text(BackgroundBashes.elapsed(ms: now.timeIntervalSince1970 * 1000 - p.startTime))
                    .textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary).padding(.top, 2)
            }
            if !p.synthesized {
                Button { onOutput(p) } label: { Image(systemName: "text.alignleft") }
                    .composerRoundButton()
                    .accessibilityLabel("View output")
            }
            if p.isRunning {
                Button { onTerminate(p.id) } label: {
                    if busy { ProgressView().controlSize(.small) } else { Image(systemName: "xmark") }
                }
                .composerRoundButton()
                .disabled(busy)
                .accessibilityLabel("Terminate")
            }
        }
        .opacity(busy ? 0.5 : 1)
        .padding(.vertical, 4)
        .padding(.horizontal, 4)
    }
}

private struct WatcherRows: View {
    let lineStore: ActivityLineStore

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            VStack(alignment: .leading, spacing: 6) {
                ForEach(lineStore.watchers) { row($0, now: ctx.date) }
            }
        }
    }

    private func row(_ w: Watcher, now: Date) -> some View {
        let busy = lineStore.stoppingWatchers.contains(w.name)
        func stop() { Task { await lineStore.stopWatcher(w.name) } }
        let badge = w.badge
        return HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(w.name).textStyle(.callout).foregroundStyle(XumColor.contentPrimary).fixedSize(horizontal: false, vertical: true)
                Text(w.detail(now: now)).textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary).fixedSize(horizontal: false, vertical: true)
                if let error = lineStore.watcherErrors[w.name] {
                    Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
                        .fixedSize(horizontal: false, vertical: true)
                        .onTapGesture { lineStore.dismissWatcherError(w.name) }
                }
            }
            Spacer(minLength: 4)
            Text(badge.label).textStyle(.meta).foregroundStyle(color(badge))
            Button(action: stop) {
                if busy { ProgressView().controlSize(.small) } else { Image(systemName: "xmark") }
            }
            .composerRoundButton()
            .disabled(busy)
            .accessibilityLabel("Stop watcher \(w.name)")
        }
        .opacity(busy ? 0.5 : 1)
        .padding(.vertical, 4)
        .padding(.horizontal, 4)
        // As in the web list, Delete stops the watcher whose row, or its Stop button, has focus.
        .focusable()
        .onKeyPress(keys: [.delete, .deleteForward]) { _ in
            guard !busy else { return .ignored }
            stop()
            return .handled
        }
    }

    private func color(_ badge: WatcherBadge) -> Color {
        switch badge {
        case .waiting: XumColor.contentSecondary
        case .backoff, .stopping: XumColor.warning
        case .running: XumColor.success
        }
    }
}

/// BackgroundBashOutputDialog: the last 64 KB, then new output every 500 ms while it runs.
struct BashOutputView: View {
    let process: BackgroundProcess
    let lineStore: ActivityLineStore
    @State private var buffer = BashOutputBuffer()
    @State private var error: String?

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    Text(process.script).textStyle(.code).foregroundStyle(XumColor.contentSecondary).textSelection(.enabled)
                    Text(statusLine).textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
                    if buffer.truncatedStart || buffer.capped {
                        Text(buffer.capped ? "Output truncated (showing the last ~1 MB)" : "Showing the last 64 KB")
                            .textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
                    }
                    if let error { Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive) }
                    Text(buffer.text.isEmpty && buffer.nextOffset != nil ? "No output yet" : buffer.text)
                        .textStyle(.codeBlock)
                        .foregroundStyle(XumColor.contentPrimary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .id("end")
                }
                .padding(16)
            }
            .onChange(of: buffer.text) { proxy.scrollTo("end", anchor: .bottom) }
        }
        .navigationTitle(process.displayName ?? "Output")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { UIPasteboard.general.string = buffer.text } label: { Image(systemName: "doc.on.doc") }
                    .accessibilityLabel("Copy output")
            }
        }
        .task { await poll() }
    }

    private var statusLine: String {
        var parts = ["status: \(buffer.status)"]
        // The live row, so matches and a stop show while the viewer is open.
        if let m = (lineStore.processes.first { $0.id == process.id } ?? process).monitor {
            // BackgroundBashOutputDialog names an exclusion; the row's detail does not.
            parts.append("watching \(m.exclude ? "not " : "")/\(m.filter)/")
            parts.append("\(m.totalMatches) match\(m.totalMatches == 1 ? "" : "es")")
            if m.stopped { parts.append("stopped") }
        }
        return parts.joined(separator: " · ")
    }

    private func poll() async {
        while !Task.isCancelled, !buffer.isDone {
            do {
                buffer.apply(try await lineStore.readOutput(process.id, after: buffer))
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
            if buffer.isDone { return }
            try? await Task.sleep(for: .milliseconds(500))
        }
    }
}

/// The Chat Instructions editor (the web's Instructions tab): appended to the system prompt on
/// every turn of this chat. Every edit is queued for saving as it is made.
private struct InstructionsEditor: View {
    let lineStore: ActivityLineStore
    @State private var draft = ChatInstructions(content: "", enabled: true)
    @State private var seeded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Chat-scoped instructions appended to the system prompt on every turn of this chat. Forks and side chats start with a copy. Turn them off to keep the text without sending it.")
                .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            TextEditor(text: $draft.content)
                .textStyle(.body)
                .scrollContentBackground(.hidden)
                .padding(8)
                .frame(minHeight: 120)
                .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: XumMetrics.tileRadius))
            Toggle(draft.enabled ? "Enabled" : "Disabled", isOn: $draft.enabled)
                .toggleStyle(.xumSwitch)
            let error = lineStore.instructionsSaveError
            let saving = lineStore.savingInstructions || lineStore.pendingInstructions != nil
            Text(error ?? (saving ? "Saving…" : draft.enabled ? "Saved · in effect every turn" : "Saved · not sent to the agent"))
                .textStyle(.meta).foregroundStyle(error == nil ? XumColor.contentSecondary : XumColor.destructive)
            Spacer(minLength: 0)
        }
        .disabled(!seeded)
        .padding(.horizontal, 16)
        .padding(.bottom, 16)
        // Read again on open, so an edit made on another client is not typed over (editing is off
        // while it loads, as on the web); a failed read falls back to the last one.
        .task {
            await lineStore.loadInstructions()
            seed()
        }
        .onChange(of: draft) {
            // Seeding sets the draft to the editor's value, which needs no write.
            guard seeded, draft != lineStore.editorInstructions else { return }
            Task { await lineStore.queueInstructions(draft) }
        }
    }

    private func seed() {
        guard !seeded, let current = lineStore.editorInstructions else { return }
        draft = current
        seeded = true
    }
}
