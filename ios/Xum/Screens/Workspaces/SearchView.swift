import SwiftUI

/// Search tab: filter the current server's workspaces by name or project.
struct SearchView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.inSidebar) private var sidebar
    @Environment(\.compactSidebar) private var compactSidebar
    @State private var query = ""

    private var results: [Workspace] {
        guard let list = model.list else { return [] }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let visible = list.workspaces.filter { !$0.isSideChat }
        guard !q.isEmpty else { return visible }
        return visible.filter {
            $0.displayName.lowercased().contains(q)
                || $0.name.lowercased().contains(q)
                || $0.projectName.lowercased().contains(q)
                || $0.projectPath.lowercased().contains(q)
        }
    }

    var body: some View {
        Group {
            if results.isEmpty {
                ContentUnavailableView.search(text: query)
            } else {
                List(results) { w in
                    Button {
                        model.open(w.id)
                    } label: {
                        HStack(spacing: XumMetrics.space12) {
                            Image(systemName: w.isScratch ? "message" : "arrow.triangle.branch")
                                .font(.system(size: 16))
                                .foregroundStyle(XumColor.contentSecondary)
                                .frame(width: 20)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(w.displayName)
                                    .textStyle(w.isScratch ? .rowTitle : .codeTitle, size: w.isScratch ? nil : 15)
                                    .foregroundStyle(XumColor.contentPrimary)
                                    .lineLimit(1)
                                Text(w.projectName)
                                    .textStyle(.caption)
                                    .foregroundStyle(XumColor.contentSecondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 0)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .surfaceListRow(minHeight: 60)
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
            }
        }
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Search")
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Workspaces and projects")
        .toolbar {
            if sidebar && !compactSidebar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { model.tab = .workspaces }
                }
            }
        }
    }
}
