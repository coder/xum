import SwiftUI

/// One saved panel (SavedQueryPanel.tsx): label renamed in place, SQL edited on its own screen,
/// refresh, delete with confirmation, a persisted chart type, and the result re-run with the
/// dashboard's date-range predicate substituted for the panel's time-filter placeholder.
struct AnalyticsSavedPanelView: View {
    let store: AnalyticsSqlStore
    let query: SavedQuery

    @State private var renaming = false
    @State private var draftLabel = ""
    @State private var confirmingDelete = false
    /// A failed rename/chart-type/delete (SavedQueryPanel.tsx actionError); cleared at the
    /// start of every action so a new attempt never shows a stale failure.
    @State private var actionError: String?
    @Environment(\.dismiss) private var dismiss

    /// The panel's effective chart: the persisted override, else the loaded result's inferred one
    /// (SavedQueryPanel.tsx: explicitChartType ?? inferredChartType).
    private var effectiveChartType: AnalyticsChartType {
        if let explicit = AnalyticsChartHeuristics.normalizeChartType(query.chartType) { return explicit }
        if case .loaded(let result) = store.panelResults[query.id] {
            return AnalyticsChartHeuristics.inferChartType(result.columns, result.rows)
        }
        return .table
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            controls
            if let failed = store.panelResults[query.id]?.failedMessage {
                ErrorAlertBox(message: failed, radius: XumMetrics.tileRadius)
            }
            // A rerun that kept the older result still tells the user it failed, above what is
            // retained (SavedQueryPanel.tsx renders the per-panel run error the same way).
            if let runError = store.panelRunErrors[query.id], store.panelResults[query.id]?.value != nil {
                ErrorAlertBox(message: runError, radius: XumMetrics.tileRadius)
            }
            if let actionError {
                ErrorAlertBox(message: actionError, radius: XumMetrics.tileRadius)
            }
            resultArea
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .card()
        .task(id: "\(query.id)|\(store.resolvedSql(query))") {
            await store.runPanel(query, resolvedSql: store.resolvedSql(query))
        }
        .confirmationDialog("Delete “\(query.label)”?", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("Delete saved query", role: .destructive) {
                Task {
                    actionError = nil
                    do {
                        try await store.remove(query.id)
                    } catch {
                        actionError = Self.message(error)
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        }
    }

    @ViewBuilder
    private var header: some View {
        if renaming {
            HStack(spacing: 8) {
                TextField("Panel title", text: $draftLabel)
                    .textFieldStyle(.roundedBorder)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .submitLabel(.done)
                    .onSubmit { Task { await commitRename() } }
                Button { Task { await commitRename() } } label: { Image(systemName: "checkmark") }
                Button { renaming = false } label: { Image(systemName: "xmark") }
            }
        } else {
            HStack {
                Button(query.label) {
                    draftLabel = query.label
                    renaming = true
                }
                .textStyle(.rowTitle, size: 14)
                .foregroundStyle(XumColor.contentPrimary)
                Spacer()
                Button {
                    Task { await store.runPanel(query, resolvedSql: store.resolvedSql(query)) }
                } label: { Image(systemName: "arrow.clockwise") }
                    .disabled(store.panelResults[query.id]?.isLoading == true)
                NavigationLink {
                    AnalyticsSavedQueryEditView(store: store, query: query)
                } label: { Image(systemName: "chevron.left.forwardslash.chevron.right") }
                    .accessibilityLabel("Edit SQL")
                Button(role: .destructive) { confirmingDelete = true } label: { Image(systemName: "trash") }
                    .foregroundStyle(XumColor.destructive)
                    .accessibilityLabel("Delete panel \(query.label)")
            }
        }
    }

    /// The persisted chart type: the web picker writes every choice straight to the query.
    private var controls: some View {
        HStack {
            Menu {
                ForEach(AnalyticsChartType.allCases, id: \.self) { type in
                    Button(effectiveChartType == type ? "✓ \(type.label)" : type.label) {
                        Task {
                            actionError = nil
                            do {
                                try await store.update(query.id, chartType: type.rawValue)
                            } catch {
                                actionError = Self.message(error)
                            }
                        }
                    }
                }
            } label: {
                Label(effectiveChartType.label, systemImage: "chart.bar.doc.horizontal")
                    .textStyle(.label)
            }
            .accessibilityLabel("Chart type \(effectiveChartType.label) for \(query.label)")
            Spacer()
            if case .loaded(let result) = store.panelResults[query.id] {
                Text(AnalyticsRawResultView.rowLine(result))
                    .textStyle(.meta)
                    .monospacedDigit()
                    .foregroundStyle(XumColor.contentSecondary)
            }
        }
    }

    @ViewBuilder
    private var resultArea: some View {
        switch store.panelResults[query.id] {
        case .none, .some(.loading):
            ProgressView()
                .frame(maxWidth: .infinity)
                .padding(.vertical, 36)
        case .some(.loaded(let result)):
            let axes = AnalyticsChartHeuristics.inferAxes(result.columns)
            AnalyticsRawResultView(result: result, chartType: effectiveChartType, axes: axes)
        case .some(.failed):
            EmptyView()
        }
    }

    private func commitRename() async {
        let trimmed = draftLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        renaming = false
        guard !trimmed.isEmpty, trimmed != query.label else { return }
        actionError = nil
        do {
            try await store.update(query.id, label: trimmed)
        } catch {
            actionError = Self.message(error)
        }
    }

    private static func message(_ error: Error) -> String {
        (error as? APIError)?.errorDescription ?? error.localizedDescription
    }
}

/// A saved panel's SQL editor (SavedQuerySqlDialog.tsx as a screen): saving writes the edited SQL
/// and the panel re-runs it with the edited query.
struct AnalyticsSavedQueryEditView: View {
    let store: AnalyticsSqlStore
    let query: SavedQuery

    @State private var sql: String
    @State private var saving = false
    @State private var errorMessage: String?
    @Environment(\.dismiss) private var dismiss

    init(store: AnalyticsSqlStore, query: SavedQuery) {
        self.store = store
        self.query = query
        _sql = State(initialValue: query.sql)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                SqlEditor(sql: $sql)
                    .frame(minHeight: 200)
                    .padding(8)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(XumColor.surfaceSecondary))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(XumColor.border))
                    .accessibilityLabel("Saved query SQL")
                Text("Use \(AnalyticsTimeFilter.placeholder) in a WHERE clause to filter by the dashboard's selected date range.")
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
                if let errorMessage {
                    ErrorAlertBox(message: errorMessage)
                }
                HStack {
                    Spacer()
                    Button("Cancel") { dismiss() }
                        .buttonStyle(.bordered)
                        .disabled(saving)
                    Button("Save") { Task { await save() } }
                        .buttonStyle(.borderedProminent)
                        .disabled(saving || normalizedSql.isEmpty || normalizedSql == query.sql.trimmingCharacters(in: .whitespacesAndNewlines))
                }
            }
            .padding(16)
        }
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Edit SQL — \(query.label)")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var normalizedSql: String {
        sql.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func save() async {
        saving = true
        errorMessage = nil
        defer { saving = false }
        do {
            try await store.update(query.id, sql: normalizedSql)
            dismiss()
        } catch {
            errorMessage = (error as? APIError)?.errorDescription ?? error.localizedDescription
        }
    }
}
