import SwiftUI

struct ChangesTab: View {
    let store: WorkspaceInfoStore
    let onOpen: (ChangedFile) -> Void

    var body: some View {
        if !store.changesLoaded {
            ProgressView().frame(maxWidth: .infinity).padding(40)
        } else {
            ReviewBaseBar(store: store)
            if let error = store.preferenceError {
                Label(error, systemImage: "exclamationmark.triangle")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.destructive)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.top, 6)
            }
            if let error = store.changesError {
                EmptyNote(icon: "exclamationmark.triangle", text: error)
            } else if store.changes.isEmpty {
                EmptyNote(icon: "checkmark.circle", text: "No changes against the base branch.")
            } else {
                let added = store.changes.reduce(0) { $0 + $1.added }
                let removed = store.changes.reduce(0) { $0 + $1.removed }
                InfoSection(title: "\(store.changes.count) \(store.changes.count == 1 ? "file" : "files") · +\(added) −\(removed)", trailing: store.changesBase.map { "vs \($0)" }) {
                    ForEach(Array(store.changes.enumerated()), id: \.element.id) { i, f in
                        if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                        Button { onOpen(f) } label: { ChangeRow(file: f, notes: store.reviewState.openNotes(for: f.path).count) }.buttonStyle(.plain)
                    }
                }
            }
        }
    }
}

/// The desktop Review panel's base picker and uncommitted filter (ReviewControls.tsx).
private struct ReviewBaseBar: View {
    let store: WorkspaceInfoStore
    @State private var customBase: String?

    var body: some View {
        let base = store.diffBase ?? WorkspaceInfoStore.fallbackBase
        HStack(spacing: 10) {
            Menu {
                ForEach(store.availableBases, id: \.self) { b in
                    Button { Task { await store.setDiffBase(b) } } label: {
                        if b == base { Label(b, systemImage: "checkmark") } else { Text(b) }
                    }
                }
                Button { customBase = base } label: { Label("Other base…", systemImage: "pencil") }
                if store.projectPath != nil, store.projectBase != base {
                    Divider()
                    Button { Task { await store.makeProjectDefault() } } label: { Label("Set as project default", systemImage: "star") }
                }
            } label: {
                HStack(spacing: 4) {
                    Text("Base").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    Text(base).textStyle(.code, size: 13).foregroundStyle(XumColor.contentPrimary).lineLimit(1).truncationMode(.middle)
                    if store.projectBase == base { Image(systemName: "star.fill").font(.system(size: 10)).foregroundStyle(XumColor.contentSecondary) }
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 10, weight: .semibold)).foregroundStyle(XumColor.contentSecondary)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 36)
                .background(XumColor.surfaceSecondary, in: Capsule())
            }
            .accessibilityLabel("Diff base \(base)")
            .task { await store.loadBaseSuggestions() }
            Spacer(minLength: 8)
            Toggle("Uncommitted", isOn: Binding(get: { store.includeUncommitted }, set: { on in Task { await store.setIncludeUncommitted(on) } }))
                .toggleStyle(.button)
                .textStyle(.caption)
                .tint(XumColor.highlightSky)
        }
        .padding(.top, 10)
        .alert("Diff base", isPresented: Binding(get: { customBase != nil }, set: { if !$0 { customBase = nil } })) {
            TextField("Branch, tag or commit", text: Binding(get: { customBase ?? "" }, set: { customBase = $0 }))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Cancel", role: .cancel) {}
            Button("Use") { if let b = customBase { Task { await store.setDiffBase(b) } } }
        }
    }
}

private struct ChangeRow: View {
    let file: ChangedFile
    var notes = 0

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(file.shownName).textStyle(.code, size: 14).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                let dir = file.shownFolder
                if !dir.isEmpty || file.untracked {
                    Text([dir.isEmpty ? nil : dir, file.untracked ? "new" : nil].compactMap { $0 }.joined(separator: " · "))
                        .textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.head)
                }
            }
            Spacer(minLength: 8)
            if notes > 0 {
                Label("\(notes)", systemImage: "text.bubble").labelStyle(.titleAndIcon).textStyle(.caption, size: 12)
                    .foregroundStyle(XumColor.highlightSky).accessibilityLabel("\(notes) review notes")
            }
            if file.binary {
                Text("binary").textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary)
            } else {
                DiffStatText(additions: file.added, deletions: file.removed)
            }
            Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(XumColor.contentSecondary)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 50)
        .contentShape(Rectangle())
    }
}

/// One file's hunks, as the desktop Review panel shows them: tap a line, then another in the same
/// hunk, to select a range and comment on it; a hunk's check marks it read and folds it.
struct FileDiffView: View {
    let store: WorkspaceInfoStore
    let file: ChangedFile

    @State private var hunks: [ReviewDiffHunk]?
    @State private var error: String?
    @State private var selection: (hunk: String, anchor: Int, end: Int)?
    @State private var draft: String?
    @State private var saveError: String?
    @State private var changeError: String?
    /// Read hunks opened again on this screen.
    @State private var unfolded: Set<String> = []

    private var reviews: ReviewStateStore { store.reviewState }

    var body: some View {
        Group {
            if let error {
                EmptyNote(icon: "exclamationmark.triangle", text: error)
            } else if let hunks {
                ScrollView([.vertical, .horizontal]) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if hunks.isEmpty { Text(file.binary ? "(binary file)" : "(no textual changes)").textStyle(.code, size: 12.5).padding(12) }
                        ForEach(hunks) { hunk in
                            // One lazy item per hunk: rows keyed by their offset alone repeat
                            // across hunks, and the lazy stack then dropped a later hunk's rows.
                            VStack(alignment: .leading, spacing: 0) {
                                let read = reviews.readHunks.contains(hunk.id)
                                header(hunk, read: read)
                                if !read || unfolded.contains(hunk.id) {
                                    let anchored = ReviewDiff.noteAnchors(hunk.lines, notes: reviews.notes(for: file.path))
                                    ForEach(Array(hunk.lines.enumerated()), id: \.offset) { i, line in
                                        row(line, selected: selected(hunk.id, i))
                                            .onTapGesture { tap(hunk.id, i) }
                                        ForEach(anchored[i] ?? []) { note in noteRow(note) }
                                    }
                                }
                            }
                        }
                    }
                    .padding(.vertical, 8)
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(XumColor.surfacePrimary)
        .safeAreaInset(edge: .bottom) { if let selection { selectionBar(selection) } }
        .alert("Comment", isPresented: Binding(get: { draft != nil }, set: { if !$0 { draft = nil; saveError = nil } })) {
            TextField("Note for the agent", text: Binding(get: { draft ?? "" }, set: { draft = $0 }), axis: .vertical)
            Button("Cancel", role: .cancel) {}
            Button("Add to message") { addNote() }
        } message: {
            Text(saveError.map { "The note was not saved: \($0)" } ?? "The note goes into your next message with the selected lines.")
        }
        .alert("Change not saved", isPresented: Binding(get: { changeError != nil }, set: { if !$0 { changeError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(changeError ?? "")
        }
        .task {
            do {
                hunks = ReviewDiff.parse(try await store.diff(file), path: file.path)
            } catch { self.error = error.localizedDescription }
        }
    }

    private func selected(_ hunk: String, _ i: Int) -> Bool {
        guard let s = selection, s.hunk == hunk else { return false }
        return (min(s.anchor, s.end)...max(s.anchor, s.end)).contains(i)
    }

    /// The first tap picks a line; a second in the same hunk extends to it; a tap on the only
    /// selected line clears it.
    private func tap(_ hunk: String, _ i: Int) {
        if let s = selection, s.hunk == hunk {
            selection = s.anchor == i && s.end == i ? nil : (hunk, s.anchor, i)
        } else {
            selection = (hunk, i, i)
        }
    }

    private func addNote() {
        guard let s = selection, let note = draft?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty,
              let hunk = hunks?.first(where: { $0.id == s.hunk }) else { return }
        let lines = Array(hunk.lines[min(s.anchor, s.end)...max(s.anchor, s.end)])
        Task {
            if await reviews.add(ReviewNote.data(filePath: file.path, lines: lines, note: note)) {
                saveError = nil
                if selection?.hunk == s.hunk { selection = nil }
            } else {
                // Reopen the form with the typed note, so a dropped connection loses nothing.
                saveError = reviews.error ?? "Unknown error"
                draft = note
            }
        }
    }

    private func header(_ hunk: ReviewDiffHunk, read: Bool) -> some View {
        HStack(spacing: 8) {
            Button { change { await reviews.setRead(hunk.id, !read) } } label: {
                Image(systemName: read ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 15))
                    .foregroundStyle(read ? XumColor.success : XumColor.contentSecondary)
                    .frame(width: 32, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(read ? "Mark hunk unread" : "Mark hunk read")
            Text(hunk.header).textStyle(.code, size: 12.5).foregroundStyle(XumColor.highlightSky).lineLimit(1)
            if read {
                Button(unfolded.contains(hunk.id) ? "Fold" : "Show") {
                    if unfolded.contains(hunk.id) { unfolded.remove(hunk.id) } else { unfolded.insert(hunk.id) }
                }
                .textStyle(.caption, size: 12)
            }
        }
        .padding(.horizontal, 6)
        .frame(minWidth: 600, minHeight: 32, alignment: .leading)
        .background(XumColor.surfaceSecondary)
    }

    private func row(_ line: ReviewDiffLine, selected: Bool) -> some View {
        let add = line.indicator == "+", del = line.indicator == "-"
        return HStack(spacing: 0) {
            Text(line.oldLine.map(String.init) ?? "").frame(width: 34, alignment: .trailing)
            Text(line.newLine.map(String.init) ?? "").frame(width: 34, alignment: .trailing)
            Text(Syntax.highlight(line.raw, path: file.path)).padding(.leading, 8)
        }
        .textStyle(.code, size: 12.5)
        .foregroundStyle(XumColor.contentPrimary)
        .padding(.trailing, 12)
        .frame(minWidth: 600, minHeight: 20, alignment: .leading)
        .background(selected ? XumColor.surfaceSky : add ? XumColor.surfaceGitAdded : del ? XumColor.surfaceGitDeleted : Color.clear)
        .contentShape(Rectangle())
    }

    private func change(_ write: @escaping () async -> Bool) {
        Task { if await !write() { changeError = reviews.error ?? "Unknown error" } }
    }

    private func noteRow(_ note: ReviewNote) -> some View {
        // Stacked so the status stays on screen: the rows are wider than the phone and scroll sideways.
        VStack(alignment: .leading, spacing: 0) {
            ReviewNoteChip(data: note.data, maxWidth: 300)
            Menu {
                switch note.status {
                case .attached:
                    Button { change { await reviews.setStatus([note.id], .pending) } } label: { Label("Detach from message", systemImage: "arrow.uturn.left") }
                    Button { change { await reviews.setStatus([note.id], .checked) } } label: { Label("Mark as done", systemImage: "checkmark") }
                case .pending:
                    Button { change { await reviews.setStatus([note.id], .attached) } } label: { Label("Attach to message", systemImage: "paperclip") }
                    Button { change { await reviews.setStatus([note.id], .checked) } } label: { Label("Mark as done", systemImage: "checkmark") }
                case .checked:
                    Button { change { await reviews.setStatus([note.id], .pending) } } label: { Label("Mark as not done", systemImage: "arrow.uturn.left") }
                }
                Button(role: .destructive) { change { await reviews.delete(note.id) } } label: { Label("Delete", systemImage: "trash") }
            } label: {
                Text(note.status == .attached ? "In message" : note.status == .checked ? "Done" : "Not attached")
                    .textStyle(.caption, size: 12)
                    .foregroundStyle(note.status == .attached ? XumColor.highlightSky : note.status == .checked ? XumColor.success : XumColor.contentSecondary)
                    .frame(minHeight: 32)
            }
        }
        .padding(.leading, 12)
        .padding(.vertical, 4)
    }

    private func selectionBar(_ s: (hunk: String, anchor: Int, end: Int)) -> some View {
        let count = abs(s.end - s.anchor) + 1
        return HStack(spacing: 10) {
            Text(count == 1 ? "1 line" : "\(count) lines").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
            Spacer()
            Button("Clear") { selection = nil }.buttonStyle(OutlineActionButtonStyle(border: XumColor.border, minHeight: 36))
            Button { draft = "" } label: { Label("Comment", systemImage: "text.bubble") }.buttonStyle(PrimaryActionButtonStyle())
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(XumColor.surfacePrimary)
    }
}
