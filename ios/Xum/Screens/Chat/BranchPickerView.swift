import SwiftUI

/// The web BranchSelector as a pushed page: a search field, expandable remotes and a tap-to-checkout
/// list running the same git commands through `workspace/executeBash`. Outside a git repo it shows
/// plain text only. A failed checkout keeps the page open with git's own error; a success closes it
/// (the web closes the popover) with the branch row already showing the new branch.
struct BranchPickerView: View {
    let store: WorkspaceInfoStore
    let workspaceName: String
    var onDone: () -> Void

    @State private var search = ""
    @State private var expanded: Set<String> = []

    private var needle: String { search.lowercased() }
    /// One match rule for headers and rows: an empty search matches every branch.
    private var branchMatches: (String) -> Bool { WorkspaceInfoStore.matchesBranchFilter(needle) }
    private var filteredLocals: [String] { store.localBranches.filter(branchMatches) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            searchField
            if store.branchIsGit == false {
                EmptyNote(icon: "arrow.triangle.branch", text: "\(workspaceName) is not a git repository.")
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        remotesSection
                        localSection
                        if let error = store.checkoutError {
                            Text(error)
                                .textStyle(.caption)
                                .foregroundStyle(XumColor.destructive)
                        }
                    }
                    .padding(.bottom, 24)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(XumColor.surfacePrimary)
        .task { await store.openBranchPicker() }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 14))
                .foregroundStyle(XumColor.contentSecondary)
            TextField("Search branches", text: $search)
                .font(XumTextStyle.code.font(size: 14))
                .foregroundStyle(XumColor.contentPrimary)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
            if store.branchesLoading || store.isSwitchingBranch {
                ProgressView().controlSize(.small)
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 44)
        .card(radius: 12)
    }

    /// Remotes as expandable groups, their branch lists lazy-loaded the web's way; fetched remotes
    /// with no match for the search hide themselves.
    @ViewBuilder private var remotesSection: some View {
        ForEach(store.remotes, id: \.self) { remote in
            let branches = store.remoteBranches[remote]
            let matches = (branches ?? []).filter(branchMatches)
            if branches == nil || !matches.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    Button {
                        toggle(remote)
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .rotationEffect(.degrees(expanded.contains(remote) ? 90 : 0))
                            Image(systemName: "globe").font(.system(size: 13))
                            Text(remote).font(XumTextStyle.code.font(size: 13))
                            Spacer(minLength: 0)
                        }
                        .foregroundStyle(XumColor.contentPrimary)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 40)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if expanded.contains(remote) {
                        Group {
                            if branches == nil {
                                HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }.padding(.vertical, 8)
                            } else {
                                ForEach(matches, id: \.self) { ref in
                                    branchRow(shortName(ref, in: remote), checked: WorkspaceInfoStore.shortRemoteBranch(ref) == store.branch) {
                                        checkout(ref, isRemote: true)
                                    }
                                }
                                if store.remoteTruncated[remote] == true && needle.isEmpty {
                                    moreNote
                                }
                            }
                        }
                        .padding(.leading, 16)
                    }
                }
            }
        }
    }

    @ViewBuilder private var localSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            if store.branchesLoading && store.localBranches.count <= 1 {
                HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }.padding(.vertical, 12)
            } else if let error = store.branchError, store.localBranches.isEmpty {
                // A probe that cannot tell is not an empty repository: say why instead.
                Text(error)
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.destructive)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
            } else if filteredLocals.isEmpty {
                Text("No matching branches")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
            } else {
                ForEach(filteredLocals, id: \.self) { name in
                    branchRow(name, checked: name == store.branch) { checkout(name, isRemote: false) }
                }
                if store.localBranchesTruncated && needle.isEmpty { moreNote }
            }
        }
    }

    private var moreNote: some View {
        Text("+more branches (use search)")
            .textStyle(.caption)
            .italic()
            .foregroundStyle(XumColor.contentSecondary)
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
    }

    private func branchRow(_ name: String, checked: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: "checkmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(XumColor.contentPrimary)
                    .opacity(checked ? 1 : 0)
                    .frame(width: 14)
                Text(name)
                    .font(XumTextStyle.code.font(size: 13))
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(store.isSwitchingBranch)
        .accessibilityLabel(checked ? "\(name), current branch" : name)
    }

    /// A remote row shows the web's display name (`<branch>` for `origin/<branch>`).
    private func shortName(_ ref: String, in remote: String) -> String {
        ref.hasPrefix("\(remote)/") ? String(ref.dropFirst(remote.count + 1)) : ref
    }

    private func toggle(_ remote: String) {
        if expanded.contains(remote) {
            expanded.remove(remote)
        } else {
            expanded.insert(remote)
            Task { await store.loadRemoteBranches(remote) }
        }
    }

    private func checkout(_ row: String, isRemote: Bool) {
        Task {
            await store.checkoutBranch(row, isRemote: isRemote)
            if store.checkoutError == nil { onDone() }
        }
    }
}
