import SwiftUI

/// Inbox tab (W3): Waiting on you, Stopped and Finished, over the same rows as the Workspaces tab.
/// The badge counts the first two.
struct InboxView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.inSidebar) private var sidebar

    var body: some View {
        Group {
            if let list = model.list {
                content(list)
            } else {
                EmptyStateView("No server", systemImage: "server.rack")
            }
        }
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Inbox")
        .navigationBarTitleDisplayMode(.large)
        .toolbar { ListToolbar(newChat: sidebar) }
    }

    private var offlineServer: String? {
        guard let s = model.servers.current, case .offline? = model.servers.reachability[s.id] else { return nil }
        return s.name
    }

    private var checking: Bool {
        guard let list = model.list else { return false }
        return !list.scanComplete || list.scanPending > 0 || !list.loaded
    }

    @ViewBuilder private func content(_ list: WorkspaceListStore) -> some View {
        let inbox = list.inbox
        List {
            if !inbox.waiting.isEmpty {
                Section {
                    ForEach(inbox.waiting) { w in waitingRow(w, list: list) }
                } header: {
                    SectionLabel("Waiting on you · \(inbox.waiting.count)")
                }
            }
            if !inbox.stopped.isEmpty {
                Section {
                    ForEach(inbox.stopped) { w in stoppedRow(w, list: list) }
                } header: {
                    SectionLabel("Stopped · \(inbox.stopped.count)")
                }
            }
            if !inbox.finished.isEmpty {
                Section {
                    ForEach(inbox.finished) { w in finishedRow(w, list: list) }
                } header: {
                    HStack {
                        SectionLabel("Finished · \(inbox.finished.count)")
                        Spacer(minLength: 8)
                        Button {
                            inbox.finished.forEach { list.markRead($0.id) }
                        } label: {
                            Text("Mark all read").textStyle(.label).foregroundStyle(XumColor.contentLink)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            if let server = offlineServer, !inbox.isEmpty {
                footer(Text("Can't check while \(server) is offline."), spinner: false)
            } else if checking, offlineServer == nil {
                footer(Text("Checking \(max(list.scanPending, 1)) more workspaces"), spinner: true)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .overlay {
            if inbox.isEmpty {
                if let server = offlineServer {
                    ContentUnavailableView("Can't check while \(server) is offline.", systemImage: "wifi.slash")
                } else if !checking {
                    ContentUnavailableView("Nothing needs you", systemImage: "tray")
                }
            }
        }
        .refreshable { await list.refresh() }
    }

    private func footer(_ text: Text, spinner: Bool) -> some View {
        HStack(spacing: 8) {
            if spinner { ProgressView().controlSize(.small) }
            text.textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
        }
        .listRowBackground(Color.clear)
        .accessibilityElement(children: .combine)
    }

    private func waitingRow(_ w: Workspace, list: WorkspaceListStore) -> some View {
        let attention = list.attention[w.id]
        let title: String
        let detail: String
        let mark: StatusAppearance
        switch attention {
        case .question(let q)?:
            title = q.isEmpty ? w.displayName : q
            detail = "Question · \(w.displayName)"
            mark = StatusAppearance(label: "Question", glyph: .symbol("questionmark.circle"), color: XumColor.warning)
        case .planReady(let t)?:
            let summary = list.planSummaries[w.id]
            title = summary?.title ?? (t == "Plan" ? w.displayName : t)
            let steps = summary.map { $0.steps > 0 ? " · \($0.steps) step\($0.steps == 1 ? "" : "s")" : "" } ?? ""
            detail = "Plan ready\(steps) · \(projectName(w))"
            mark = StatusAppearance(label: "Plan ready", glyph: .symbol("list.bullet"), color: XumColor.warning)
        case .approval(let script)?:
            title = script.isEmpty ? w.displayName : script
            detail = "Approval · \(w.displayName)"
            mark = StatusAppearance(label: "Approval", glyph: .symbol("terminal"), color: XumColor.warning)
        default:
            title = w.displayName
            detail = ""
            mark = .listMark(streaming: false, attention: attention, done: false, scratch: w.isScratch)
        }
        return row(w, list: list, mark: mark, title: title, detail: detail, detailColor: XumColor.contentSecondary)
    }

    private func stoppedRow(_ w: Workspace, list: WorkspaceListStore) -> some View {
        var error = ""
        if case .error(let m)? = list.attention[w.id] { error = Self.shorten(m) }
        return row(w, list: list, mark: .listMark(streaming: false, attention: list.attention[w.id], done: false, scratch: w.isScratch),
                   title: w.displayName, detail: [error, projectName(w)].filter { !$0.isEmpty }.joined(separator: " · "),
                   detailColor: XumColor.contentSecondary)
    }

    private func finishedRow(_ w: Workspace, list: WorkspaceListStore) -> some View {
        let message = list.activity[w.id]?.statusLine?.message ?? ""
        return row(w, list: list, mark: nil, title: w.displayName,
                   detail: [message, projectName(w)].filter { !$0.isEmpty }.joined(separator: " · "),
                   detailColor: XumColor.contentSecondary)
    }

    private func projectName(_ w: Workspace) -> String { w.isScratch ? "Chats" : w.projectName }

    /// The first line of an error, cut to fit one row.
    static func shorten(_ message: String) -> String {
        let first = message.split(whereSeparator: \.isNewline).first.map(String.init) ?? message
        return first.count > 80 ? String(first.prefix(79)) + "…" : first
    }

    /// `mark` nil draws the unread dot (Finished rows).
    private func row(_ w: Workspace, list: WorkspaceListStore, mark: StatusAppearance?, title: String, detail: String, detailColor: Color) -> some View {
        let time = RelativeTime.short(list.activity[w.id]?.recency ?? w.createdAt)
        return Button {
            model.open(w.id)
        } label: {
            HStack(spacing: XumMetrics.space12) {
                if let mark {
                    StatusGlyph(appearance: mark)
                } else {
                    StatusDot(color: XumColor.contentLink, size: 9)
                        .frame(width: XumMetrics.statusGlyph, height: XumMetrics.statusGlyph)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .textStyle(.rowTitle)
                        .foregroundStyle(XumColor.contentPrimary)
                        .lineLimit(1)
                    if !detail.isEmpty {
                        Text(detail).textStyle(.caption).foregroundStyle(detailColor).lineLimit(1)
                    }
                }
                Spacer(minLength: 8)
                Text(time)
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
                    .monospacedDigit()
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel([title, mark?.label ?? "Unread", detail, time].filter { !$0.isEmpty }.joined(separator: ", "))
        .surfaceListRow(minHeight: 62)
        .workspaceSwipeActions(w, unread: list.isUnread(w.id))
        .contextMenu { WorkspaceActionItems(workspace: w, surface: .list, unread: list.isUnread(w.id)) }
    }
}
