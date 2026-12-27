import SwiftUI

/// The workspace PR chip (PRLinkBadge.tsx): a tappable chip with the state glyph, `PR #n` and
/// an external-link mark, opening the PR in the browser. Colors and glyphs come from
/// `PRBadge.appearance`, the port of the web's getStatusColorClass / StatusIcon.
struct PRBadgeView: View {
    @Environment(\.openURL) private var openURL
    let entry: PRBadgeEntry

    var body: some View {
        let look = PRBadge.appearance(for: entry)
        Button {
            if let url = URL(string: entry.url) { openURL(url) }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: look.glyph)
                    .font(.system(size: 13))
                Text(verbatim: "PR #\(entry.number)")
                    .textStyle(.meta, size: 12)
                    .fontWeight(.medium)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 10))
                    .opacity(0.5)
            }
            .foregroundStyle(PRBadgeViews.color(look.color))
            .composerChip(floating: true)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: "PR #\(entry.number)"))
        .accessibilityValue(look.description)
    }
}

/// A chat's pull requests when it has more than one (PRListBadge.tsx).
struct PRListBadgeView: View {
    let entries: [PRBadgeEntry]

    var body: some View {
        Menu {
            PRListMenuRows(entries: entries)
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "arrow.triangle.pull")
                    .font(.system(size: 13))
                Text("\(entries.count) PRs")
                    .textStyle(.meta, size: 12)
                    .fontWeight(.medium)
                    .monospacedDigit()
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 9))
                    .opacity(0.5)
            }
            .foregroundStyle(XumColor.contentSecondary)
            .composerChip(floating: true)
        }
        // The menu opens upward, which would otherwise reverse the rows.
        .menuOrder(.fixed)
        .buttonStyle(.plain)
        .accessibilityLabel("View \(entries.count) pull requests")
    }
}

/// One row per pull request, shared by the badge's menu and the ⋯ menu.
struct PRListMenuRows: View {
    @Environment(\.openURL) private var openURL
    let entries: [PRBadgeEntry]

    var body: some View {
        ForEach(entries, id: \.url) { entry in
            let look = PRBadge.appearance(for: entry)
            let state = entry.error == nil ? entry.status.map(PRBadge.statusLabel) : look.description
            let title = entry.status?.title ?? ""
            Button {
                if let url = URL(string: entry.url) { openURL(url) }
            } label: {
                Text(verbatim: title.isEmpty ? "PR #\(entry.number)" : title)
                Text(verbatim: ["\(entry.repo) #\(entry.number)", state].compactMap(\.self).joined(separator: " · "))
                Image(systemName: look.glyph)
            }
            .tint(PRBadgeViews.color(look.color))
        }
    }
}

/// The stack badge (PRStackBadge.tsx): layers, the branch count and a chevron opening the stack
/// menu with one row per branch (the web shows them trunk-last, so reversed here) and the trunk.
struct PRStackBadgeView: View {
    @Environment(\.openURL) private var openURL
    let stack: PRStackInfo

    var body: some View {
        Menu {
            ForEach(Array(stack.branches.reversed().enumerated()), id: \.element.branch) { pair in
                stackRow(pair.element, offset: pair.offset)
            }
            Button {
                // The trunk is information, not an action.
            } label: {
                Label(stack.trunk, systemImage: "arrow.triangle.branch")
            }
            .disabled(true)
        } label: {
            HStack(spacing: 3) {
                Image(systemName: "square.stack.3d.up")
                    .font(.system(size: 13))
                Text(verbatim: "\(stack.branches.count)")
                    .textStyle(.meta, size: 12)
                    .fontWeight(.medium)
                    .monospacedDigit()
                Image(systemName: "chevron.down")
                    .font(.system(size: 9))
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .contentShape(Rectangle())
        }
        .foregroundStyle(XumColor.contentSecondary)
        .accessibilityLabel(String("View stack with \(stack.branches.count) branches"))
    }

    @ViewBuilder private func stackRow(_ branch: PRStackBranch, offset: Int) -> some View {
        let row = PRBadge.stackRow(for: branch)
        let title = branch.pr?.title ?? branch.branch
        let detail = branch.pr.map { "#\($0.number) · \(branch.branch)" } ?? branch.branch
        if let url = branch.pr?.url.flatMap(URL.init(string:)) {
            Button {
                openURL(url)
            } label: {
                Label("\(title) (\(detail))", systemImage: row.symbol)
                    .foregroundStyle(PRBadgeViews.color(row.color))
            }
        } else {
            // A branch without a PR (or the trunk) is information, not an action.
            Button {
            } label: {
                Label("\(title) (\(detail))", systemImage: row.symbol)
            }
            .disabled(true)
        }
    }
}

/// The stack menu's rows, shared by the stack badge's own menu and the ⋯ menu's collapsed
/// "Pull request" section: one row per branch, trunk-last like the web.
struct PRStackMenuRows: View {
    @Environment(\.openURL) private var openURL
    let stack: PRStackInfo

    var body: some View {
        ForEach(Array(stack.branches.reversed().enumerated()), id: \.element.branch) { pair in
            let branch = pair.element
            let row = PRBadge.stackRow(for: branch)
            let title = branch.pr?.title ?? branch.branch
            let detail = branch.pr.map { "#\($0.number) · \(branch.branch)" } ?? branch.branch
            Button {
                if let url = branch.pr?.url.flatMap(URL.init(string:)) { openURL(url) }
            } label: {
                Label("\(title) (\(detail))", systemImage: row.symbol)
                    .foregroundStyle(PRBadgeViews.color(row.color))
            }
            .disabled(branch.pr?.url == nil)
        }
        Button {} label: { Label(stack.trunk, systemImage: "arrow.triangle.branch") }
            .disabled(true)
    }
}

/// Maps the web badge palette (PRLinkBadge's color classes) onto the app's theme tokens.
private enum PRBadgeViews {
    static func color(_ color: PRBadge.Color) -> Color {
        switch color {
        case .merged: XumColor.gitMergedBright
        case .danger: XumColor.destructive
        case .muted: XumColor.contentSecondary
        case .success: XumColor.success
        case .warning: XumColor.warning
        }
    }
}