import SwiftUI

enum TimelineRevealOutcome: Equatable, Sendable {
    case revealed
    case cancelled
    case notLoaded
    case notFound
    case error
}

/// The Timeline tab of Workspace Info, matching `src/browser/features/RightSidebar/Timeline/TimelinePanel.tsx`:
/// category filter chips, live `workspace/timeline/subscribe` feed grouped by day (newest-first),
/// collapsed machinery/repeated runs, rule rows, pagination, and a bottom preview card with Reveal / Open child workspace.
struct TimelineTab: View {
    let store: WorkspaceInfoStore
    var onRevealAnchor: ((TimelineAnchor) async -> TimelineRevealOutcome)?
    var onOpenChildWorkspace: ((String) -> Void)?

    @Environment(AppModel.self) private var model
    @State private var filter: TimelineFilter = .all
    @State private var selectedEventId: String?
    @State private var expandedRuns: Set<String> = []
    @State private var subscriptionGeneration = 0

    private var filteredEvents: [TimelineEvent] {
        let matching = store.timelineEvents.filter { event in
            switch filter {
            case .all: true
            case .category(let cat): TimelinePresentation.categories(for: event).contains(cat)
            }
        }
        return TimelineFeed.dropSupersededTaskRows(matching)
    }

    private var selectedEvent: TimelineEvent? {
        guard let id = selectedEventId else { return nil }
        return filteredEvents.first { $0.id == id }
    }

    private var dayGroups: [TimelineDayGroup] {
        TimelineFeed.groupEventsByDay(filteredEvents)
    }

    var body: some View {
        VStack(spacing: 0) {
            filterBar
            Divider().overlay(XumColor.border)
            ScrollViewReader { proxy in
                ScrollView {
                    content
                        .padding(.horizontal, 16)
                        .padding(.bottom, 24)
                }
                .refreshable { subscriptionGeneration += 1 }
                .onChange(of: selectedEventId) { _, newId in
                    guard let newId else { return }
                    withAnimation(.easeInOut(duration: 0.2)) {
                        proxy.scrollTo(newId, anchor: .center)
                    }
                }
            }
            if let event = selectedEvent, event.anchor != nil {
                TimelinePreviewCard(
                    store: store,
                    event: event,
                    childWorkspaceExists: event.anchor?.childWorkspaceId.flatMap { model.list?.workspace($0) } != nil,
                    onRevealAnchor: onRevealAnchor,
                    onOpenChildWorkspace: onOpenChildWorkspace,
                    onDismiss: { selectedEventId = nil }
                )
                .id(event.id)
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 12)
            }
        }
        .task(id: subscriptionGeneration) {
            await store.followTimeline()
        }
        .onAppear {
            let key = Self.filterStorageKey(store.workspaceId)
            if let saved = UserDefaults.standard.string(forKey: key) {
                filter = TimelineFilter(storageValue: saved)
            }
        }
        .onChange(of: filter) { _, newValue in
            UserDefaults.standard.set(newValue.storageValue, forKey: Self.filterStorageKey(store.workspaceId))
        }
    }

    private static func filterStorageKey(_ workspaceId: String) -> String {
        "xum.timeline.filter.\(workspaceId)"
    }

    private var filterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(TimelineFilter.allCases, id: \.self) { item in
                    let active = filter == item
                    Button {
                        filter = item
                    } label: {
                        Text(item.label)
                            .textStyle(.caption, size: 12)
                            .fontWeight(.medium)
                            .foregroundStyle(active ? XumColor.contentPrimary : XumColor.contentSecondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                active ? XumColor.contentLink.opacity(0.16) : XumColor.surfaceSecondary,
                                in: Capsule()
                            )
                            .overlay(
                                Capsule().strokeBorder(active ? XumColor.contentLink.opacity(0.55) : XumColor.border)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(active ? .isSelected : [])
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
    }

    @ViewBuilder private var content: some View {
        if !store.timelineInitialized {
            VStack(spacing: 10) {
                ProgressView()
                Text("Loading timeline…")
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 44)
        } else if store.timelineEvents.isEmpty {
            if let error = store.timelineError {
                VStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.system(size: 26))
                        .foregroundStyle(XumColor.destructive)
                    Text("Timeline unavailable")
                        .textStyle(.rowTitle, size: 15)
                        .foregroundStyle(XumColor.contentPrimary)
                    Text(error)
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.destructive)
                        .multilineTextAlignment(.center)
                    Button("Retry") { subscriptionGeneration += 1 }
                        .buttonStyle(CardChipStyle(kind: .secondary))
                        .padding(.top, 4)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 40)
                .padding(.horizontal, 20)
            } else {
                VStack(spacing: 10) {
                    Image(systemName: "clock.arrow.circlepath")
                        .font(.system(size: 26))
                        .foregroundStyle(XumColor.contentSecondary)
                    Text("No timeline events yet")
                        .textStyle(.rowTitle, size: 15)
                        .foregroundStyle(XumColor.contentPrimary)
                    Text("Prompts, agent events, goals, heartbeats, sub-agents, and workflows land here.")
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentSecondary)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 40)
                .padding(.horizontal, 20)
            }
        } else {
            VStack(alignment: .leading, spacing: 0) {
                if filteredEvents.isEmpty {
                    Text("No events match this filter.")
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentSecondary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 28)
                }
                ForEach(dayGroups) { group in
                    VStack(alignment: .leading, spacing: 8) {
                        SectionLabel(group.label)
                            .padding(.horizontal, 4)
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(TimelineFeed.collapseConsecutiveEvents(group.events)) { item in
                                switch item {
                                case .collapsed(let run):
                                    TimelineCollapsedRunView(
                                        run: run,
                                        expanded: expandedRuns.contains(run.key),
                                        selectedEventId: selectedEventId,
                                        onToggle: { toggleRun(run.key) },
                                        onSelect: { selectEvent($0) }
                                    )
                                case .event(let event):
                                    if TimelinePresentation.isRuleKind(TimelinePresentation.effectiveKind(event)) {
                                        TimelineRuleRow(
                                            event: event,
                                            selected: selectedEventId == event.id,
                                            onSelect: { selectEvent($0) }
                                        )
                                        .id(event.id)
                                    } else {
                                        TimelineEventRow(
                                            event: event,
                                            selected: selectedEventId == event.id,
                                            onSelect: { selectEvent($0) }
                                        )
                                        .id(event.id)
                                    }
                                }
                            }
                        }
                    }
                    .padding(.top, 14)
                }

                footer
            }
        }
    }

    private var footer: some View {
        VStack(spacing: 8) {
            if let error = store.timelineError {
                Text(error)
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.destructive)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
            }
            if store.timelineErrorKind == .subscription {
                Button("Reconnect") { subscriptionGeneration += 1 }
                    .buttonStyle(CardChipStyle(kind: .secondary))
            }
            if store.timelineHasOlder {
                Button(store.timelineLoadingOlder ? "Loading older…" : "Load older") {
                    Task { await store.loadOlderTimeline() }
                }
                .buttonStyle(CardChipStyle(kind: .secondary))
                .disabled(store.timelineLoadingOlder)
            } else {
                Text("Beginning of timeline")
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 16)
        .padding(.bottom, 8)
    }

    private func toggleRun(_ key: String) {
        if expandedRuns.contains(key) {
            expandedRuns.remove(key)
        } else {
            expandedRuns.insert(key)
        }
    }

    private func selectEvent(_ id: String) {
        selectedEventId = selectedEventId == id ? nil : id
    }
}

// MARK: - Event rows

private struct TimelineRuleRow: View {
    let event: TimelineEvent
    let selected: Bool
    let onSelect: (String) -> Void

    private var kind: String { TimelinePresentation.effectiveKind(event) }
    private var isTurnEnd: Bool { kind == TimelinePresentation.turnEndKind }
    private var labelText: String {
        let presentation = TimelinePresentation.presentation(for: kind)
        if isTurnEnd {
            return TimelinePresentation.detail(for: event) ?? presentation.label
        }
        let epoch = event.epoch.map { "Epoch \($0)" } ?? "Context boundary"
        return "\(epoch) · \(presentation.label)"
    }

    var body: some View {
        let row = HStack(spacing: 8) {
            ruleLine
            Text(isTurnEnd ? labelText : labelText.uppercased())
                .textStyle(.meta, size: 11)
                .monospacedDigit()
                .foregroundStyle(selected ? XumColor.contentPrimary : XumColor.contentSecondary)
                .lineLimit(1)
                .truncationMode(.tail)
                .layoutPriority(1)
            if isTurnEnd {
                Text(TimelinePresentation.formatTime(event.ts))
                    .textStyle(.meta, size: 11)
                    .monospacedDigit()
                    .foregroundStyle(XumColor.contentSecondary)
                    .fixedSize()
                    .layoutPriority(2)
            } else {
                ruleLine
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 6)
        .background(selected ? XumColor.contentLink.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 8))
        .contentShape(Rectangle())

        if event.anchor?.hasTranscriptTarget == true {
            Button { onSelect(event.id) } label: { row }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
        } else {
            row
        }
    }

    private var ruleLine: some View {
        Rectangle()
            .fill(XumColor.border)
            .frame(height: 1)
            .frame(minWidth: 12, maxWidth: .infinity)
    }
}

private struct TimelineEventRow: View {
    let event: TimelineEvent
    let selected: Bool
    let onSelect: (String) -> Void

    private var kind: String { TimelinePresentation.effectiveKind(event) }
    private var presentation: TimelinePresentation.Entry { TimelinePresentation.presentation(for: kind) }
    private var title: String { TimelinePresentation.title(for: event) }
    private var detail: String? { TimelinePresentation.detail(for: event) }
    private var isAgentAuthored: Bool { event.source.system == "agent" }
    private var isFailed: Bool { event.status == "failed" }
    private var isInterrupted: Bool { event.status == "interrupted" }

    private var iconName: String {
        if isAgentAuthored, let categoryIcon = TimelinePresentation.agentCategoryIcon(event.data?.category) {
            return categoryIcon
        }
        return presentation.icon
    }

    private var agentTint: Color {
        switch event.data?.category {
        case "milestone": XumColor.success
        case "decision": XumColor.contentLink
        case "blocker": XumColor.destructive
        case "handoff": XumColor.warning
        default: XumColor.agentAsk
        }
    }

    private struct RowPalette {
        var accent: Color?
        var borderOpacity: Double
    }

    private var palette: RowPalette {
        if isFailed { return RowPalette(accent: XumColor.destructive, borderOpacity: 0.4) }
        if isInterrupted { return RowPalette(accent: XumColor.warning, borderOpacity: 0.4) }
        if isAgentAuthored { return RowPalette(accent: agentTint, borderOpacity: 0.28) }
        return RowPalette(accent: nil, borderOpacity: 0)
    }

    private var rowBackground: Color {
        if selected { return XumColor.contentLink.opacity(0.12) }
        return palette.accent?.opacity(0.10) ?? XumColor.surfaceSecondary
    }

    private var rowBorder: Color {
        if selected { return XumColor.contentLink.opacity(0.6) }
        return palette.accent?.opacity(palette.borderOpacity) ?? XumColor.border
    }

    private var iconColor: Color {
        palette.accent ?? XumColor.contentSecondary
    }

    private var iconBorderOpacity: Double {
        palette.accent == nil ? 0.3 : 0.45
    }

    private var badgeText: String {
        event.data?.category?.replacingOccurrences(of: "_", with: " ") ?? "Agent"
    }

    var body: some View {
        Button { onSelect(event.id) } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: iconName)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(iconColor)
                    .frame(width: 26, height: 26)
                    .background(XumColor.surfacePrimary, in: Circle())
                    .overlay(Circle().strokeBorder(iconColor.opacity(iconBorderOpacity)))
                    .padding(.top, 1)

                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .textStyle(.rowTitle, size: 14)
                        .foregroundStyle(XumColor.contentPrimary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    if isAgentAuthored || detail != nil {
                        HStack(spacing: 6) {
                            if isAgentAuthored {
                                Text(badgeText.uppercased())
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(agentTint)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 2)
                                    .background(agentTint.opacity(0.12), in: RoundedRectangle(cornerRadius: 4))
                                    .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(agentTint.opacity(0.3)))
                                    .fixedSize()
                            }
                            if let detail {
                                Text(detail)
                                    .textStyle(.caption, size: 12)
                                    .foregroundStyle(XumColor.contentSecondary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                        }
                    }

                    if let cacheBreak = TimelinePresentation.promptCacheBreakView(for: event) {
                        PromptCacheBreakDetailView(view: cacheBreak)
                            .padding(.top, 2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Text(TimelinePresentation.formatTime(event.ts))
                    .textStyle(.meta, size: 11)
                    .monospacedDigit()
                    .foregroundStyle(XumColor.contentSecondary)
                    .fixedSize()
                    .padding(.top, 2)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(rowBackground, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(rowBorder))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct PromptCacheBreakDetailView: View {
    let view: PromptCacheBreakViewModel

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(view.position)
                .textStyle(.meta, size: 11)
                .monospacedDigit()
                .foregroundStyle(XumColor.contentSecondary)
                .fixedSize(horizontal: false, vertical: true)
            row("Before", view.before)
            row("After", view.after)
            if let changed = view.changedOptions {
                row("Changed", changed)
            }
        }
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(label)
                .textStyle(.meta, size: 11)
                .foregroundStyle(XumColor.contentSecondary)
                .fixedSize()
            Text(value)
                .textStyle(.meta, size: 11)
                .monospacedDigit()
                .foregroundStyle(XumColor.contentPrimary.opacity(0.85))
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct TimelineCollapsedRunView: View {
    let run: TimelineCollapsedRun
    let expanded: Bool
    let selectedEventId: String?
    let onToggle: () -> Void
    let onSelect: (String) -> Void

    private var presentation: TimelinePresentation.Entry {
        TimelinePresentation.presentation(for: run.kind)
    }

    var body: some View {
        if expanded {
            VStack(alignment: .leading, spacing: 4) {
                Button(action: onToggle) {
                    HStack(spacing: 8) {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                        Text("\(run.countedCount)")
                            .monospacedDigit()
                        Text("\(run.label) events")
                            .lineLimit(1)
                        Spacer()
                    }
                    .textStyle(.caption, size: 12)
                    .foregroundStyle(XumColor.contentSecondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue("Expanded")

                ForEach(run.events) { event in
                    if TimelinePresentation.isRuleKind(TimelinePresentation.effectiveKind(event)) {
                        TimelineRuleRow(
                            event: event,
                            selected: selectedEventId == event.id,
                            onSelect: onSelect
                        )
                        .id(event.id)
                    } else {
                        TimelineEventRow(
                            event: event,
                            selected: selectedEventId == event.id,
                            onSelect: onSelect
                        )
                        .id(event.id)
                    }
                }
            }
        } else {
            Button(action: onToggle) {
                HStack(spacing: 10) {
                    Image(systemName: presentation.icon)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(XumColor.contentSecondary)
                        .frame(width: 26, height: 26)
                        .background(XumColor.surfacePrimary, in: Circle())
                        .overlay(Circle().strokeBorder(XumColor.border))
                    Text("\(run.countedCount) \(run.label) events")
                        .textStyle(.caption, size: 13)
                        .monospacedDigit()
                        .foregroundStyle(XumColor.contentSecondary)
                        .lineLimit(1)
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(XumColor.contentSecondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(XumColor.surfaceSecondary.opacity(0.6), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(XumColor.border))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue("Collapsed")
        }
    }
}

// MARK: - Preview card (TimelinePreviewCard in TimelinePanel.tsx)

private struct TimelinePreviewCard: View {
    let store: WorkspaceInfoStore
    let event: TimelineEvent
    let childWorkspaceExists: Bool
    var onRevealAnchor: ((TimelineAnchor) async -> TimelineRevealOutcome)?
    var onOpenChildWorkspace: ((String) -> Void)?
    var onDismiss: () -> Void

    private enum PreviewState: Equatable {
        case loading
        case ready(TimelinePreview)
        case unavailable
    }

    @State private var previewState: PreviewState = .loading
    @State private var revealing = false
    @State private var revealNote: String?
    @State private var revealTask: Task<Void, Never>?

    private var anchor: TimelineAnchor? { event.anchor }
    private var title: String { TimelinePresentation.title(for: event) }
    private var digest: String? { event.data?.description ?? event.data?.digest }

    private var loadedExcerpt: String {
        if case .ready(let p) = previewState { return p.textExcerpt }
        return ""
    }

    private var excerpt: String {
        if event.data?.description != nil && TimelinePresentation.excerptCovers(loadedExcerpt, title) {
            return ""
        }
        return loadedExcerpt
    }

    private var eventText: String? {
        guard let digest, digest != title, !TimelinePresentation.excerptCovers(loadedExcerpt, digest) else { return nil }
        return digest
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(title)
                    .textStyle(.rowTitle, size: 14)
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(2)
                Spacer(minLength: 4)
                Text(TimelinePresentation.formatTime(event.ts))
                    .textStyle(.meta, size: 11)
                    .monospacedDigit()
                    .foregroundStyle(XumColor.contentSecondary)
                    .fixedSize()
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(XumColor.contentSecondary)
                        .frame(width: 24, height: 24)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss preview")
            }

            if let eventText {
                Text(eventText)
                    .textStyle(.caption, size: 13)
                    .foregroundStyle(XumColor.contentSecondary)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if previewState == .loading {
                Text("Loading preview…")
                    .textStyle(.caption, size: 12)
                    .foregroundStyle(XumColor.contentSecondary)
            } else if !excerpt.isEmpty, case .ready(let preview) = previewState {
                Divider().overlay(XumColor.border)
                VStack(alignment: .leading, spacing: 3) {
                    Text(TimelinePresentation.capitalizeFirst(preview.role))
                        .textStyle(.meta, size: 10)
                        .foregroundStyle(XumColor.contentSecondary)
                    Text(excerpt)
                        .textStyle(.caption, size: 13)
                        .foregroundStyle(XumColor.contentSecondary)
                        .lineLimit(4)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else if digest == nil {
                Text("Preview unavailable")
                    .textStyle(.caption, size: 12)
                    .foregroundStyle(XumColor.contentSecondary)
            }

            if let anchor, anchor.hasTranscriptTarget || anchor.childWorkspaceId != nil {
                HStack(spacing: 8) {
                    if anchor.hasTranscriptTarget, let onRevealAnchor {
                        Button(revealing ? "Revealing…" : "Reveal in transcript") {
                            revealTask?.cancel()
                            revealTask = Task { await performReveal(anchor, using: onRevealAnchor) }
                        }
                        .buttonStyle(CardChipStyle(kind: .secondary))
                        .disabled(revealing)
                    }
                    if let childId = anchor.childWorkspaceId, let onOpenChildWorkspace {
                        Button("Open child workspace") {
                            onOpenChildWorkspace(childId)
                        }
                        .buttonStyle(CardChipStyle(kind: .secondary))
                        .disabled(!childWorkspaceExists)
                    }
                }
                .padding(.top, 2)

                if let revealNote {
                    Text(revealNote)
                        .textStyle(.meta, size: 11)
                        .foregroundStyle(XumColor.contentSecondary)
                }
            }
        }
        .padding(12)
        .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(XumColor.border))
        .task(id: anchor) {
            guard let anchor, anchor.hasTranscriptTarget else {
                previewState = .unavailable
                return
            }
            previewState = .loading
            do {
                if let preview = try await store.loadTimelinePreview(anchor: anchor) {
                    previewState = .ready(preview)
                } else {
                    previewState = .unavailable
                }
            } catch {
                previewState = .unavailable
            }
        }
        .onDisappear {
            revealTask?.cancel()
            revealTask = nil
        }
    }

    private func performReveal(_ anchor: TimelineAnchor, using action: (TimelineAnchor) async -> TimelineRevealOutcome) async {
        guard !revealing else { return }
        revealing = true
        revealNote = nil
        defer {
            revealing = false
            revealTask = nil
        }
        let outcome = await action(anchor)
        guard !Task.isCancelled else { return }
        switch outcome {
        case .revealed, .cancelled:
            revealNote = nil
        case .notLoaded:
            revealNote = "Too far back; showing preview only"
        case .notFound:
            revealNote = "Not in the transcript; showing preview only"
        case .error:
            revealNote = "Reveal unavailable"
        }
    }
}
