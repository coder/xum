import SwiftUI

/// The web's right-sidebar Workflows tab (WorkflowsTab.tsx): the focused run (the newest active
/// one unless the user opened another) with its controls and phases, then the other runs.
struct WorkflowsTab: View {
    let store: WorkflowRunsStore
    @State private var openedRunId: String?

    var body: some View {
        let runs = store.runs
        let opened = openedRunId.flatMap { id in runs.first { $0.id == id } }
        let focused = opened ?? WorkflowRun.primary(runs)
        VStack(alignment: .leading, spacing: 14) {
            if let error = store.error, !store.loaded {
                note("exclamationmark.triangle", "Failed to load workflows: \(error)")
            } else if !store.loaded {
                ProgressView().frame(maxWidth: .infinity).padding(.vertical, 40)
            } else if let focused {
                if opened != nil {
                    Button { openedRunId = nil } label: { Label("Back to current run", systemImage: "chevron.left") }
                        .outlineActionStyle(minHeight: 36)
                        .textStyle(.callout)
                }
                WorkflowRunCard(store: store, run: focused) { openedRunId = nil }
                    .id(focused.id)
                let others = runs.filter { $0.id != focused.id }
                if !others.isEmpty { history(others) }
            } else {
                note("point.3.connected.trianglepath.dotted", "No workflow runs in this workspace yet.")
            }
        }
        .padding(.top, 8)
        .task { await store.follow() }
    }

    private func history(_ runs: [WorkflowRun]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel("Run history").padding(.horizontal, 4)
            VStack(spacing: 0) {
                ForEach(Array(runs.enumerated()), id: \.element.id) { i, run in
                    if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                    Button { openedRunId = run.id } label: {
                        HStack(spacing: 10) {
                            WorkflowStatusPill(status: run.status)
                            Text(run.name).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                            Spacer(minLength: 8)
                            Text(RelativeTime.ago(Date(timeIntervalSince1970: Workspace.ms(run.updatedAt) / 1000)))
                                .textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
                        }
                        .padding(.horizontal, 14)
                        .frame(minHeight: 46)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 2)
            .card(radius: 24)
        }
    }

    private func note(_ icon: String, _ text: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: icon).font(.system(size: 26)).foregroundStyle(XumColor.contentSecondary)
            Text(text).textStyle(.callout).foregroundStyle(XumColor.contentSecondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }
}

/// WorkflowRunHeader + WorkflowTimeline for one run.
private struct WorkflowRunCard: View {
    let store: WorkflowRunsStore
    let run: WorkflowRun
    /// After a control the tab focuses the current run again, as the web does.
    var onAfterAction: () -> Void

    var body: some View {
        let view = WorkflowRunView(run)
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Image(systemName: "point.3.connected.trianglepath.dotted").foregroundStyle(XumColor.contentLink)
                    Text(run.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                    Spacer(minLength: 8)
                    WorkflowStatusPill(status: run.status)
                }
                HStack(spacing: 12) {
                    Label(ChatFormat.duration(view.elapsedMs / 1000) + (run.isLive ? " elapsed" : ""), systemImage: "clock")
                    Label("\(view.done)/\(view.total) steps", systemImage: "checkmark")
                    Spacer(minLength: 0)
                    Text(run.id).textStyle(.code, size: 11).lineLimit(1).truncationMode(.middle)
                }
                .textStyle(.meta)
                .monospacedDigit()
                .foregroundStyle(XumColor.contentSecondary)
                if !run.actions.isEmpty { controls }
                if let failure = store.actionError, failure.runId == run.id {
                    Text(failure.message).textStyle(.caption).foregroundStyle(XumColor.destructive)
                }
            }
            .padding(14)
            .card(radius: 24)

            if let error = view.errorMessage, run.status == .failed {
                Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
                    .padding(.horizontal, 4)
            }
            ForEach(view.phases) { PhaseSection(phase: $0) }
            if let result = view.resultMarkdown, !result.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    SectionLabel("Result").padding(.horizontal, 4)
                    Text(result).textStyle(.callout).foregroundStyle(XumColor.contentPrimary)
                        .lineLimit(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                        .card(radius: 24)
                        .textSelection(.enabled)
                }
            }
        }
    }

    private var controls: some View {
        HStack(spacing: 8) {
            ForEach(run.actions, id: \.self) { action in
                let button = Button {
                    Task { if await store.perform(action, on: run) { onAfterAction() } }
                } label: {
                    Label(action.title, systemImage: action.icon).textStyle(.callout)
                }
                .disabled(store.busy)
                if action.isPrimary { button.primaryActionStyle(controlSize: .regular) } else { button.outlineActionStyle(minHeight: 36) }
            }
        }
    }
}

private struct PhaseSection: View {
    let phase: WorkflowRunView.Phase

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                glyph(phase.lifecycle)
                Text(phase.label).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                Spacer(minLength: 8)
                Text(phase.steps.isEmpty ? phase.lifecycle.label : "\(phase.done)/\(phase.steps.count) · \(phase.lifecycle.label)")
                    .textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
            }
            .padding(.horizontal, 4)
            .accessibilityElement(children: .combine)
            if let detail = phase.detail {
                Text(detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary).padding(.horizontal, 4)
            }
            if !phase.steps.isEmpty {
                VStack(spacing: 0) {
                    ForEach(Array(phase.steps.enumerated()), id: \.element.id) { i, step in
                        if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 40) }
                        StepRow(step: step)
                    }
                }
                .padding(.vertical, 2)
                .card(radius: 20)
            }
        }
    }

    @ViewBuilder private func glyph(_ l: WorkflowRunView.Lifecycle) -> some View {
        switch l {
        case .running: WorkingSpinner(size: 14)
        case .completed: Image(systemName: "checkmark.circle.fill").foregroundStyle(XumColor.success)
        case .failed: Image(systemName: "xmark.circle.fill").foregroundStyle(XumColor.destructive)
        case .interrupted: Image(systemName: "pause.circle.fill").foregroundStyle(XumColor.warning)
        case .pending, .skipped, .notReached, .notVisited: Image(systemName: "circle.dashed").foregroundStyle(XumColor.contentSecondary)
        }
    }
}

private struct StepRow: View {
    let step: WorkflowRunView.Step

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                Group {
                    switch step.status {
                    case .running: WorkingSpinner(size: 14)
                    case .completed: Image(systemName: "checkmark").foregroundStyle(XumColor.success)
                    case .failed: Image(systemName: "xmark").foregroundStyle(XumColor.destructive)
                    case .interrupted: Image(systemName: "pause.fill").foregroundStyle(XumColor.warning)
                    }
                }
                .frame(width: 16)
                Text(step.title).textStyle(.callout).foregroundStyle(XumColor.contentPrimary).lineLimit(2)
                Spacer(minLength: 8)
                if let ms = step.durationMs {
                    Text(ChatFormat.duration(ms / 1000)).textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
                }
            }
            if let error = step.error {
                Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive).lineLimit(4).padding(.leading, 26)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(minHeight: 44)
    }
}

/// WorkflowStatusPill: the status in its tone.
struct WorkflowStatusPill: View {
    let status: WorkflowRun.Status

    var body: some View {
        let color: Color = switch status {
        case .pending: XumColor.contentSecondary
        case .running: XumColor.contentLink
        case .backgrounded, .interrupted: XumColor.warning
        case .completed: XumColor.success
        case .failed: XumColor.destructive
        }
        Text(status.label)
            .textStyle(.meta)
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Capsule().fill(color.opacity(0.15)))
    }
}
