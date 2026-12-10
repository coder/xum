import SwiftUI

/// The web's right-sidebar Goal tab (GoalTab.tsx): the current goal with its budget, turns and
/// controls, or a form to set one; then the board's other goals and the goal defaults.
struct GoalTab: View {
    let store: GoalStore
    /// From the activity stream, so cost and turns move while the goal runs.
    let goal: GoalSnapshot?
    /// Sub-agents show the goal's status actions only; the board, defaults and create are the parent's.
    let isChild: Bool
    @Binding var completeRequested: Bool

    private enum Editor: Identifiable {
        case objective, budget, turnCap, complete
        var id: Self { self }
    }

    @State private var editor: Editor?
    @State private var draft = ""
    @State private var localError: String?
    @State private var showDefaults = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let goal {
                card(goal)
            } else if isChild {
                note("No goal is set for this workspace.")
            } else {
                GoalCreateForm(store: store)
            }
            if let message = localError ?? store.error {
                Text(message).textStyle(.caption).foregroundStyle(XumColor.destructive).padding(.horizontal, 4)
            }
            if !isChild {
                board
                Button { showDefaults = true } label: { Label("Change defaults", systemImage: "slider.horizontal.3") }
                    .outlineActionStyle(minHeight: 36)
                    .textStyle(.callout)
            }
        }
        .padding(.top, 8)
        .task { if !isChild { await store.loadDefaults() } }
        // GoalTab refetches the board whenever the active goal or its status changes.
        .task(id: goal.map { "\($0.goalId):\($0.status.rawValue)" }) { if !isChild { await store.loadBoard() } }
        .alert(editorTitle, isPresented: Binding(get: { editor != nil }, set: { if !$0 { editor = nil } })) {
            TextField(editorPlaceholder, text: $draft)
                .keyboardType(editor == .turnCap ? .numberPad : editor == .budget ? .decimalPad : .default)
            Button("Cancel", role: .cancel) {}
            Button(editor == .complete ? "Complete" : "Save") {
                // The alert clears `editor` as it dismisses, before the task runs.
                let e = editor
                Task { await commit(e) }
            }
        }
        .sheet(isPresented: $showDefaults) { GoalDefaultsSheet(store: store) }
        .task(id: completeRequested) {
            guard completeRequested else { return }
            completeRequested = false
            if goal?.canComplete == true { open(.complete, "") }
        }
    }

    // MARK: - Current goal

    private func card(_ goal: GoalSnapshot) -> some View {
        let tone: Color = switch goal.status {
        case .active: XumColor.success
        case .paused, .budgetLimited: XumColor.warning
        case .complete: XumColor.contentSecondary
        }
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "target").foregroundStyle(tone)
                Text(goal.status.label).textStyle(.meta).foregroundStyle(tone)
                Spacer(minLength: 8)
                if goal.canEdit { editButton("Edit goal objective") { open(.objective, goal.objective) } }
            }
            Text(goal.objective).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
            if goal.pendingPersistence {
                Text("This goal is queued while the current stream finishes. It will become editable once it is saved.")
                    .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
            if goal.status == .complete, let summary = goal.completionSummary, !summary.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Completion summary").textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary)
                    Text(summary).textStyle(.callout).foregroundStyle(XumColor.contentSecondary).textSelection(.enabled)
                }
            }
            budgetTile(goal)
            HStack(alignment: .top, spacing: 10) {
                tile("Turns", goal.turnCap.map { "\(goal.turnsUsed) / \($0)" } ?? "\(goal.turnsUsed)",
                     goal.turnsRemaining.map { "\($0.count) \($0.over ? "over" : "left")" } ?? "no cap",
                     edit: goal.canEdit ? { open(.turnCap, goal.turnCap.map(String.init) ?? "") } : nil)
                TimelineView(.periodic(from: .now, by: 30)) { context in
                    tile("Elapsed", GoalFormat.elapsed(since: goal.startedAtMs, now: context.date), nil, edit: nil)
                }
            }
            actions(goal)
        }
        .padding(14)
        .card(radius: 24, stroke: tone.opacity(goal.status == .complete ? 0 : 0.4))
    }

    private func budgetTile(_ goal: GoalSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Budget").textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
                Spacer()
                if goal.canEdit {
                    editButton("Edit goal budget") { open(.budget, goal.budgetCents.map { String(format: "%.2f", Double($0) / 100) } ?? "") }
                }
            }
            HStack(alignment: .firstTextBaseline) {
                Text(GoalFormat.cents(goal.costCents) + (goal.budgetCents.map { " of " + GoalFormat.cents($0) } ?? ""))
                    .textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary)
                Spacer(minLength: 8)
                Text(goal.budgetRemaining.map { GoalFormat.cents($0.cents) + ($0.over ? " over" : " left") } ?? "no budget")
                    .textStyle(.meta).foregroundStyle(goal.budgetRemaining?.over == true ? XumColor.destructive : XumColor.contentSecondary)
            }
            .monospacedDigit()
            if let fraction = goal.budgetFraction {
                ProgressView(value: fraction).tint(fraction >= 1 ? XumColor.destructive : XumColor.contentLink)
                    .accessibilityLabel("Budget used")
            }
        }
        .padding(12)
        .card(radius: 16, fill: XumColor.surfacePrimary)
    }

    private func tile(_ title: String, _ value: String, _ detail: String?, edit: (() -> Void)?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title).textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
                Spacer()
                if let edit { editButton("Edit goal turn cap", action: edit) }
            }
            Text(value).textStyle(.callout, size: 15).monospacedDigit().foregroundStyle(XumColor.contentPrimary)
            if let detail { Text(detail).textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .card(radius: 16, fill: XumColor.surfacePrimary)
    }

    private func editButton(_ label: String, action: @escaping () -> Void) -> some View {
        Button("Edit", action: action).textStyle(.meta).foregroundStyle(XumColor.contentLink).accessibilityLabel(label)
    }

    private struct Action: Identifiable {
        var id: String { title }
        let title: String, icon: String, primary: Bool
        let run: () async -> Void
    }

    private func actionList(_ goal: GoalSnapshot) -> [Action] {
        var list: [Action] = []
        if goal.canPause { list.append(Action(title: "Pause", icon: "pause.fill", primary: false) { _ = await store.setStatus(.paused, shown: goal) }) }
        if goal.canResume { list.append(Action(title: "Resume", icon: "play.fill", primary: true) { _ = await store.setStatus(.active, shown: goal) }) }
        if goal.canComplete { list.append(Action(title: "Mark complete", icon: "checkmark", primary: false) { open(.complete, "") }) }
        if goal.canReopen { list.append(Action(title: "Reopen", icon: "arrow.uturn.backward", primary: false) { _ = await store.setStatus(.active, shown: goal) }) }
        if goal.canReopen, !isChild { list.append(Action(title: "Archive", icon: "archivebox", primary: true) { _ = await store.archive(goal.goalId) }) }
        if goal.canClear { list.append(Action(title: "Clear goal", icon: "xmark", primary: false) { _ = await store.clear() }) }
        return list
    }

    @ViewBuilder private func actions(_ goal: GoalSnapshot) -> some View {
        let list = actionList(goal)
        if !list.isEmpty {
            FlowLayout(spacing: 8) {
                ForEach(list) { action in
                    let b = Button { localError = nil; Task { await action.run() } } label: { Label(action.title, systemImage: action.icon).textStyle(.callout) }
                        .disabled(store.busy)
                    if action.primary { b.primaryActionStyle(controlSize: .regular) } else { b.outlineActionStyle(minHeight: 36) }
                }
            }
        }
    }

    // MARK: - Editing

    private var editorTitle: String {
        switch editor {
        case .objective: "Edit objective"
        case .budget: "Edit budget"
        case .turnCap: "Edit turn cap"
        case .complete: "Complete goal"
        case nil: ""
        }
    }

    private var editorPlaceholder: String {
        switch editor {
        case .budget: "$5 or 500c"
        case .turnCap: "no cap"
        case .complete: "Completion summary"
        default: "Objective"
        }
    }

    private func open(_ e: Editor, _ value: String) {
        localError = nil
        store.clearError()
        draft = value
        editor = e
    }

    private func commit(_ editor: Editor?) async {
        guard let goal else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        switch editor {
        case .objective:
            // No-op edits make no write; a goal needs an objective.
            guard !text.isEmpty else { localError = "Goal objective is required."; return }
            guard text != goal.objective else { return }
            await store.setGoal(["objective": .string(text), "editInPlace": true], shown: goal)
        case .budget:
            guard case .value(let cents) = GoalFormat.budget(text) else { localError = GoalFormat.budgetError; return }
            await store.setGoal(["budgetCents": cents.map { .number(Double($0)) } ?? .null], shown: goal)
        case .turnCap:
            guard case .value(let cap) = GoalFormat.turnCap(text) else { localError = GoalFormat.turnCapError; return }
            await store.setGoal(["turnCap": cap.map { .number(Double($0)) } ?? .null], shown: goal)
        case .complete:
            guard !text.isEmpty else { localError = "Completion summary is required."; return }
            _ = await store.setStatus(.complete, summary: text, shown: goal)
        case nil: break
        }
    }

    // MARK: - Board

    @ViewBuilder private var board: some View {
        let upcoming = store.entries(.upcoming), completed = store.entries(.complete), archived = store.entries(.archived)
        if !upcoming.isEmpty { boardSection("Upcoming", upcoming, action: nil) }
        if !completed.isEmpty { boardSection("Completed", completed, action: ("Archive", "archivebox", store.archive)) }
        if !archived.isEmpty { boardSection("Archived", archived, action: ("Revive", "arrow.uturn.backward", store.revive)) }
    }

    private func boardSection(_ title: String, _ entries: [GoalBoardEntry],
                              action: (String, String, (String) async -> Bool)?) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel("\(title) · \(entries.count)").padding(.horizontal, 4)
            VStack(spacing: 0) {
                ForEach(Array(entries.enumerated()), id: \.element.id) { i, entry in
                    if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(entry.goal.objective).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary).lineLimit(2)
                            Text(entry.goal.budgetCents.map { GoalFormat.cents(entry.goal.costCents) + " of " + GoalFormat.cents($0) }
                                 ?? GoalFormat.cents(entry.goal.costCents))
                                .textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
                        }
                        Spacer(minLength: 8)
                        if let action {
                            Button { Task { _ = await action.2(entry.goal.goalId) } } label: { Image(systemName: action.1) }
                                .buttonStyle(.plain).foregroundStyle(XumColor.contentLink)
                                .frame(width: 44, height: 44)
                                .disabled(store.busy)
                                .accessibilityLabel("\(action.0) \(entry.goal.objective)")
                        }
                    }
                    .padding(.horizontal, 14)
                    .frame(minHeight: 50)
                }
            }
            .padding(.vertical, 2)
            .card(radius: 24)
        }
    }

    private func note(_ text: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "target").font(.system(size: 26)).foregroundStyle(XumColor.contentSecondary)
            Text(text).textStyle(.callout).foregroundStyle(XumColor.contentSecondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }
}

/// GoalCreateForm: blank budget and turn cap take the effective defaults.
private struct GoalCreateForm: View {
    let store: GoalStore
    @State private var objective = ""
    @State private var budget = ""
    @State private var turnCap = ""
    @State private var error: String?

    var body: some View {
        let d = store.defaults
        VStack(alignment: .leading, spacing: 10) {
            Text("Set a goal").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
            TextField(GoalCopy.objectivePlaceholder, text: $objective, axis: .vertical)
                .lineLimit(3...8)
                .textStyle(.callout)
                .inputFieldChrome()
                .accessibilityLabel("Goal objective")
            HStack(spacing: 8) {
                field("Budget", d.alwaysRequireExplicitBudget ? GoalFormat.cents(d.defaultBudgetCents) + " (default)" : "no budget (default)",
                      $budget, .decimalPad)
                field("Turn cap", d.defaultTurnCap.map { "\($0) (default)" } ?? "no cap (default)", $turnCap, .numberPad)
            }
            Text(d.alwaysRequireExplicitBudget ? "Leave Budget / Turn cap blank to use the defaults shown above."
                 : "Leave Budget blank to create an unbudgeted goal; Turn cap blank uses the default shown above.")
                .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            if let error { Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive) }
            Button { Task { await submit() } } label: { Text(store.busy ? "Setting goal…" : "Set goal").frame(maxWidth: .infinity) }
                .primaryActionStyle(controlSize: .regular)
                .disabled(store.busy)
        }
        .padding(14)
        .card(radius: 24)
    }

    private func field(_ title: String, _ placeholder: String, _ text: Binding<String>, _ keyboard: UIKeyboardType) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
            TextField(placeholder, text: text).keyboardType(keyboard).textStyle(.callout).inputFieldChrome()
                .accessibilityLabel("Goal \(title.lowercased())")
        }
    }

    private func submit() async {
        error = nil
        let text = objective.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { error = "Goal objective is required."; return }
        let budgetRaw = budget.trimmingCharacters(in: .whitespaces), capRaw = turnCap.trimmingCharacters(in: .whitespaces)
        var b: Int?? = nil, c: Int?? = nil
        if !budgetRaw.isEmpty {
            guard case .value(let v) = GoalFormat.budget(budgetRaw) else { error = GoalFormat.budgetError; return }
            b = .some(v)
        }
        if !capRaw.isEmpty {
            guard case .value(let v) = GoalFormat.turnCap(capRaw) else { error = GoalFormat.turnCapError; return }
            c = .some(v)
        }
        if await store.create(objective: text, budget: b, turnCap: c) { objective = ""; budget = ""; turnCap = "" }
    }
}

enum GoalCopy {
    /// GOAL_OBJECTIVE_PLACEHOLDER (src/constants/goals.ts).
    static let objectivePlaceholder = "Good goals are concrete and measurable. Try \"Improve the performance of this function by 30% given X, Y constraints\" or \"Find one critical security vulnerability.\" Specific, quantitative targets help the agent know when it's done."
}

/// GoalDefaultsModal: this workspace's overrides, then the defaults of all workspaces.
private struct GoalDefaultsSheet: View {
    let store: GoalStore
    @Environment(\.dismiss) private var dismiss
    /// Override on with no cap typed yet: the sparse override cannot hold it (TurnCapOverrideRow).
    @State private var turnCapOverrideOn = false

    var body: some View {
        let g = store.globalDefaults, o = store.override
        NavigationStack {
            List {
                Section {
                    overrideSwitch("Default budget", on: o.defaultBudgetCents != nil,
                                   inherit: "Inherits \(GoalFormat.cents(g.defaultBudgetCents)) from All workspaces") { on in
                        var n = o; n.defaultBudgetCents = on ? g.defaultBudgetCents : nil; store.setOverride(n)
                    }
                    if let b = o.defaultBudgetCents {
                        SettingTextField(title: "Workspace default budget", value: String(format: "%.2f", Double(b) / 100), keyboard: .decimalPad) { v in
                            // An invalid entry reverts.
                            guard let cents = GoalFormat.defaultBudget(v) else { return }
                            var n = o; n.defaultBudgetCents = cents; store.setOverride(n)
                        }
                    }
                    overrideSwitch("Default turn cap", on: o.defaultTurnCap != nil || turnCapOverrideOn,
                                   inherit: g.defaultTurnCap.map { "Inherits \($0) turns from All workspaces" } ?? "Inherits no turn cap from All workspaces") { on in
                        turnCapOverrideOn = on
                        var n = o; n.defaultTurnCap = on ? g.defaultTurnCap : nil
                        if n != o { store.setOverride(n) }
                    }
                    if o.defaultTurnCap != nil || turnCapOverrideOn {
                        SettingTextField(title: "Workspace default turn cap", placeholder: "no cap", value: o.defaultTurnCap.map(String.init) ?? "",
                                         keyboard: .numberPad) { v in
                            // A blank or invalid cap turns the override off.
                            var n = o
                            if case .value(let c?) = GoalFormat.turnCap(v) { n.defaultTurnCap = c } else { n.defaultTurnCap = nil; turnCapOverrideOn = false }
                            store.setOverride(n)
                        }
                    }
                    overrideSwitch("Always require explicit budget", on: o.alwaysRequireExplicitBudget != nil,
                                   inherit: "Inherits \(g.alwaysRequireExplicitBudget ? "ON" : "OFF") from All workspaces") { on in
                        var n = o; n.alwaysRequireExplicitBudget = on ? g.alwaysRequireExplicitBudget : nil; store.setOverride(n)
                    }
                    if let v = o.alwaysRequireExplicitBudget {
                        SettingSwitch(title: "Require explicit budget here", isOn: v) { on in
                            var n = o; n.alwaysRequireExplicitBudget = on; store.setOverride(n)
                        }
                    }
                } header: { SettingsHeader("This workspace") }
                Section {
                    SettingTextField(title: "Default budget", detail: "Applied to new goals when no budget flag is provided. Use $0.00 for no dollar limit.",
                                     value: String(format: "%.2f", Double(g.defaultBudgetCents) / 100), keyboard: .decimalPad) { v in
                        // GoalsSection: an invalid budget saves the built-in default.
                        var n = g; n.defaultBudgetCents = GoalFormat.defaultBudget(v) ?? GoalDefaults.fallback.defaultBudgetCents
                        await store.setGlobalDefaults(n)
                    }
                    SettingTextField(title: "Default turn cap", detail: "Leave empty to disable the turn cap for new goals.",
                                     value: g.defaultTurnCap.map(String.init) ?? "", keyboard: .numberPad) { v in
                        var n = g
                        if case .value(let c) = GoalFormat.turnCap(v) { n.defaultTurnCap = c } else { n.defaultTurnCap = nil }
                        await store.setGlobalDefaults(n)
                    }
                    SettingSwitch(title: "Always require explicit budget",
                                  detail: "When enabled, omitted budgets use the default budget instead of creating unbudgeted goals.",
                                  isOn: g.alwaysRequireExplicitBudget) { on in
                        var n = g; n.alwaysRequireExplicitBudget = on; await store.setGlobalDefaults(n)
                    }
                } header: { SettingsHeader("All workspaces") }
                if let error = store.error { Section { SettingsFooter(error).foregroundStyle(XumColor.destructive) } }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(XumColor.surfacePrimary)
            .disabled(!store.defaultsLoaded)
            .navigationTitle("Goal defaults")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .task { await store.loadDefaults() }
    }

    private func overrideSwitch(_ title: String, on: Bool, inherit: String, set: @escaping (Bool) -> Void) -> some View {
        SettingSwitch(title: title, detail: on ? "Using a workspace-specific value." : inherit, isOn: on) { set($0) }
    }
}
