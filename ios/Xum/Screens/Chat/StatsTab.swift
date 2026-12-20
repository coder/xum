import SwiftUI

struct StatsTab: View {
    let store: WorkspaceInfoStore
    let chat: ChatStore?
    let workspace: Workspace?
    let serverName: String?
    let onCompact: (() -> Void)?
    let composerModel: String?
    let onOpenSideChat: ((Workspace) -> Void)?
    /// Opens the branch picker (the web BranchSelector's surface in Workspace Info).
    var onBranches: (() -> Void)?

    @Environment(AppModel.self) private var model
    @State private var closeSideChatError: String?

    private var contextModel: String? { store.contextModel ?? chat?.lastModel }
    /// The web's context display model: the streaming one, else the composer's.
    /// The model whose tokenizer counts the breakdown: the last request's, else the composer's.
    private var breakdownModel: String? { contextModel ?? composerModel }
    private var thresholdModel: String? { (chat?.isStreaming == true ? chat?.lastModel : nil) ?? composerModel ?? contextModel }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            summary
            sideChats
            // The last step's context (message contextUsage, the web's lastContextUsage). The usage
            // file's lastRequest sums every step of the last turn, so it overshoots the window.
            if let tokens = chat?.contextTokens {
                InfoSection(title: "Context") {
                    contextCard(ContextUse(tokens: tokens, window: ModelName.knownContextWindow(contextModel)))
                }
            }
            InfoSection(title: "Compaction") {
                CompactionSettingsCard(model: thresholdModel, projectPath: workspace?.projectPath, workspaceId: store.workspaceId)
            }
            if let state = store.postCompaction, !state.isEmpty {
                InfoSection(title: "Kept after compaction") {
                    PostCompactionCard(store: store, state: state)
                }
            }
            if let b = store.contextBreakdown, !b.files.isEmpty {
                InfoSection(title: "Files in context") {
                    ForEach(Array(b.files.enumerated()), id: \.element.path) { i, f in
                        if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                        ShareRow(label: f.path.hasPrefix("./") ? String(f.path.dropFirst(2)) : f.path, tokens: f.tokens,
                                 share: b.totalTokens > 0 ? Double(f.tokens) / Double(b.totalTokens) : 0, mono: true)
                    }
                }
            }
            if store.contextBreakdownLoading && store.contextBreakdown == nil || store.contextBreakdown?.consumers.isEmpty == false {
                InfoSection(title: "Consumers") {
                    if let b = store.contextBreakdown, !b.consumers.isEmpty {
                        ForEach(Array(b.consumers.enumerated()), id: \.element.name) { i, c in
                            if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                            ShareRow(label: c.name, tokens: c.tokens, share: c.percentage / 100,
                                     fixedShare: c.fixedTokens.flatMap { f in c.variableTokens.map { _ in b.totalTokens > 0 ? Double(f) / Double(b.totalTokens) : 0 } })
                        }
                    } else {
                        ProgressView().frame(maxWidth: .infinity).padding(20)
                    }
                }
            }
            InfoSection(title: "Cost this session", trailing: store.usage.isEmpty ? nil : InfoFormat.cost(store.totalCost),
                        trailingColor: XumColor.contentPrimary) {
                if !store.usageLoaded {
                    ProgressView().frame(maxWidth: .infinity).padding(20)
                } else if store.usage.isEmpty {
                    InfoRow(label: "No usage yet", value: "")
                } else {
                    ForEach(Array(store.usage.enumerated()), id: \.element.id) { i, u in
                        if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                        ModelUsageRow(usage: u)
                    }
                    if store.hasUnknownCosts {
                        Divider().overlay(XumColor.border).padding(.leading, 14)
                        Text("Some prices are unknown.").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                            .padding(.horizontal, 14).frame(minHeight: 40)
                    }
                    if let note = store.subagentNote {
                        Divider().overlay(XumColor.border).padding(.leading, 14)
                        Text(note)
                            .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                            .padding(.horizontal, 14).frame(minHeight: 40)
                    }
                }
            }
            if let health = store.cacheHealth(live: chat?.liveUsage) {
                InfoSection(title: "Prompt cache", trailing: health.readRatio.map { "\(Int(($0 * 100).rounded()))% read" } ?? "– read") {
                    InfoRow(label: "Writes", value: InfoFormat.tokens(health.writeTokens))
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                    InfoRow(label: "Rewrite cost", value: health.rewriteCost.map(InfoFormat.cost) ?? "–")
                }
            }
            StatsPanels(store: store)
        }
        .task { await store.followTiming() }
        .alert("Could not close side chat", isPresented: Binding(get: { closeSideChatError != nil }, set: { if !$0 { closeSideChatError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(closeSideChatError ?? "")
        }
        .task(id: breakdownModel) { if let breakdownModel { await store.loadContextBreakdown(model: breakdownModel) } }
        // A finished turn changes the totals and what fills the context.
        .onChange(of: chat?.isStreaming) { _, streaming in
            guard streaming == false else { return }
            Task {
                await store.loadUsage()
                await store.loadPostCompaction()
                if let breakdownModel { await store.loadContextBreakdown(model: breakdownModel) }
            }
        }
    }

    @ViewBuilder private var summary: some View {
        if let workspace {
            VStack(spacing: 0) {
                if !workspace.isScratch {
                    branchRow(workspace)
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                }
                InfoRow(label: "Runs on", value: RunsOn.label(workspace.runtime), secondaryLabel: true, mono: false)
                if let serverName {
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                    InfoRow(label: "Server", value: serverName, secondaryLabel: true, mono: false)
                }
            }
            .padding(.vertical, 2)
            .card(radius: 24)
            .padding(.top, 8)
        }
    }

    /// The web BranchSelector is offered for every repository workspace; outside a git repo the
    /// picker says so when opened. The row never probes on its own: opening Workspace Info must
    /// not wake a stopped container runtime (executeBash calls ensureReady), so until the user
    /// opens the picker the row shows the workspace's metadata name, like the web's overview row
    /// before its gated passive git status answers.
    @ViewBuilder private func branchRow(_ workspace: Workspace) -> some View {
        if store.branchIsGit == false {
            InfoRow(label: "Branch", value: workspace.name, secondaryLabel: true)
        } else {
            Button {
                onBranches?()
            } label: {
                HStack(spacing: 0) {
                    InfoRow(label: "Branch", value: store.branch ?? workspace.name, secondaryLabel: true)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(XumColor.contentSecondary)
                        .padding(.trailing, 14)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(store.isSwitchingBranch)
            .accessibilityLabel("Branch \(store.branch ?? workspace.name)")
        }
    }

    /// RightSidebarOverview's Side chats: the only way back to a side chat whose sheet the app
    /// lost (every other list hides side chats).
    @ViewBuilder private var sideChats: some View {
        let rows = onOpenSideChat == nil ? [] : SideChats.rows(of: store.workspaceId, in: model.list?.workspaces ?? [])
        if let onOpenSideChat, !rows.isEmpty {
            InfoSection(title: "Side chats") {
                ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                    // Row dividers sit on the card's raised fill, where the plain border token all but
                    // vanishes in dark theme; the secondary border keeps them visible.
                    if i > 0 { Divider().overlay(XumColor.borderSecondary).padding(.leading, 44) }
                    SideChatRow(row: row, onOpen: { onOpenSideChat(row.workspace) }) {
                        Task {
                            do { try await model.closeSideChat(row.workspace) } catch {
                                closeSideChatError = error.localizedDescription
                            }
                        }
                    }
                }
            }
        }
    }

    private func contextCard(_ use: ContextUse) -> some View {
        HStack(spacing: 14) {
            if let fraction = use.fraction {
                ContextUseRing(fraction: fraction)
                    .accessibilityLabel("\(Int((fraction * 100).rounded())) percent")
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(use.percentLabel ?? "\(InfoFormat.tokens(use.tokens)) tokens")
                    .textStyle(.rowTitle, size: 17)
                    .foregroundStyle(XumColor.contentPrimary)
                Text(contextDetail(use))
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if let onCompact {
                Button("Compact", action: onCompact)
                    .buttonStyle(CardChipStyle(kind: .secondary))
                    .disabled(chat?.isStreaming == true)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func contextDetail(_ use: ContextUse) -> String {
        var parts: [String] = []
        if let window = use.window { parts.append("\(InfoFormat.tokens(use.tokens)) of \(InfoFormat.tokens(window)) tokens") }
        if let contextModel { parts.append(ModelName.display(contextModel)) }
        return parts.joined(separator: " · ")
    }
}

private struct SideChatRow: View {
    let row: SideChats.Row
    let onOpen: () -> Void
    let onClose: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Button(action: onOpen) {
                HStack(spacing: 12) {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: 14))
                        .foregroundStyle(XumColor.contentSecondary)
                        .frame(width: 18)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(row.label).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                        if let ordinal = row.ordinal {
                            Text(ordinal).textStyle(.caption).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
                        }
                    }
                    Spacer(minLength: 8)
                }
                .padding(.leading, 14)
                .frame(minHeight: 46)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(row.ordinal.map { "\(row.label) \($0)" } ?? row.label)
            .accessibilityHint("Opens the side chat")
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(XumColor.contentSecondary)
                    .frame(width: 44, height: 46)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close side chat")
        }
    }
}

/// One token consumer or file: its share of the context as a bar, with tool definitions
/// (`fixedShare`) shaded apart from the calls when the server splits them.
private struct ShareRow: View {
    let label: String
    let tokens: Int
    let share: Double
    var fixedShare: Double?
    var mono = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(label)
                    .font(mono ? XumTextStyle.code.font(size: 13) : XumTextStyle.callout.font(size: 15))
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                    .truncationMode(.head)
                Spacer(minLength: 12)
                Text("\(InfoFormat.tokens(tokens)) · \(String(format: "%.1f", share * 100))%")
                    .textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
                    .fixedSize()
            }
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(XumColor.surfaceQuaternary)
                    Capsule().fill(XumColor.contentPrimary).frame(width: g.size.width * min(max(share, 0), 1))
                    if let fixedShare {
                        Capsule().fill(XumColor.contentSecondary).frame(width: g.size.width * min(max(fixedShare, 0), 1))
                    }
                }
            }
            .frame(height: 4)
            .accessibilityHidden(true)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .accessibilityElement(children: .combine)
    }
}

/// The plan and file diffs compaction attaches to the next message (web PostCompactionSection).
/// Each row includes or excludes its item; the file header toggles every file.
private struct PostCompactionCard: View {
    let store: WorkspaceInfoStore
    let state: PostCompactionState
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let plan = state.planPath {
                item(PostCompactionState.planItem, title: "Plan file", detail: (plan as NSString).lastPathComponent)
            }
            if !state.trackedFilePaths.isEmpty {
                if state.planPath != nil { Divider().overlay(XumColor.border).padding(.leading, 14) }
                let items = state.trackedFilePaths.map(PostCompactionState.fileItem)
                let included = items.filter { !state.excluded.contains($0) }.count
                HStack {
                    Text("\(included) of \(items.count) file diff\(items.count == 1 ? "" : "s")").textStyle(.callout, size: 15).foregroundStyle(XumColor.contentSecondary)
                    Spacer(minLength: 12)
                    Button(included == 0 ? "Include all" : "Exclude all") { toggle(items, included > 0) }
                        .buttonStyle(CardChipStyle(kind: .secondary))
                        .disabled(busy)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 50)
                ForEach(Array(zip(state.trackedFilePaths, names)), id: \.0) { path, name in
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                    item(PostCompactionState.fileItem(path), title: name, mono: true)
                }
            }
            if let error = store.postCompactionError {
                Divider().overlay(XumColor.border).padding(.leading, 14)
                Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
                    .padding(.horizontal, 14).padding(.vertical, 10)
            }
        }
    }

    /// File names, with the parent folder when two tracked files share a name (as the web does).
    private var names: [String] {
        let last = state.trackedFilePaths.map { ($0 as NSString).lastPathComponent }
        return zip(state.trackedFilePaths, last).map { path, name in
            let parts = path.split(separator: "/")
            return last.filter { $0 == name }.count > 1 && parts.count > 1 ? parts.suffix(2).joined(separator: "/") : name
        }
    }

    private func item(_ id: String, title: String, detail: String? = nil, mono: Bool = false) -> some View {
        let excluded = state.excluded.contains(id)
        return Button { toggle([id], !excluded) } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(mono ? XumTextStyle.code.font(size: 13) : XumTextStyle.callout.font(size: 15))
                        .foregroundStyle(XumColor.contentPrimary)
                        .lineLimit(1).truncationMode(.middle)
                    if let detail { Text(detail).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.middle) }
                }
                .opacity(excluded ? 0.5 : 1)
                Spacer(minLength: 12)
                Image(systemName: excluded ? "eye.slash" : "eye")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(excluded ? XumColor.contentSecondary : XumColor.contentPrimary)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityLabel(title)
        .accessibilityValue(excluded ? "Excluded" : "Included")
        .accessibilityHint(excluded ? "Include in context" : "Exclude from context")
    }

    private func toggle(_ items: [String], _ excluded: Bool) {
        busy = true
        Task {
            await store.setExcluded(items, excluded)
            busy = false
        }
    }
}

/// The context card's ring: the composer ring's colors at the card's size.
private struct ContextUseRing: View {
    let fraction: Double

    var body: some View {
        ZStack {
            Circle().stroke(XumColor.surfaceQuaternary, lineWidth: 7)
            Circle()
                .trim(from: 0, to: min(max(fraction, 0), 1))
                .stroke(fraction > 0.6 ? ContextRing.color(fraction) : XumColor.contentPrimary, style: StrokeStyle(lineWidth: 7, lineCap: .butt))
                .rotationEffect(.degrees(-90))
        }
        .frame(width: 40, height: 40)
        .padding(3)
    }
}

private struct ModelUsageRow: View {
    let usage: ModelUsage

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(ModelName.display(usage.model)).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Text(breakdown).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.tail)
            }
            Spacer(minLength: 12)
            Text(usage.hasUnknownCosts && usage.cost == 0 ? "–" : InfoFormat.cost(usage.cost))
                .textStyle(.callout, size: 15).monospacedDigit().foregroundStyle(XumColor.contentPrimary)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 60)
        .accessibilityElement(children: .combine)
    }

    /// `in 1.2M · cached 9.4M · out 86k`, plus cache writes and reasoning when there are any.
    private var breakdown: String {
        let parts: [(String, ModelUsage.Bucket)] = [("in", usage.input), ("cached", usage.cached), ("write", usage.cacheCreate),
                                                     ("out", usage.output), ("reasoning", usage.reasoning)]
        return parts.filter { $0.1.tokens > 0 }.map { "\($0.0) \(InfoFormat.tokens($0.1.tokens))" }.joined(separator: " · ")
    }
}

private struct InfoRow: View {
    let label: String
    let value: String
    var detail: String?
    var secondaryLabel = false
    var mono = true

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).textStyle(.callout, size: 15).foregroundStyle(secondaryLabel ? XumColor.contentSecondary : XumColor.contentPrimary)
            Spacer(minLength: 12)
            if let detail { Text(detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary) }
            Text(value)
                .font(mono ? XumTextStyle.code.font(size: 14) : XumTextStyle.callout.font(size: 15))
                .foregroundStyle(XumColor.contentPrimary)
                .monospacedDigit()
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 46)
    }
}
