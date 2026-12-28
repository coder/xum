import SwiftUI

extension AppModel {
    /// The current server is Offline: new chats wait (docs/01 §7.7).
    var currentOffline: Bool { servers.currentStatus?.isOffline == true }
}

struct OfflineCard: View {
    @Environment(AppModel.self) private var model
    let server: ServerRecord
    let since: Date
    let plainHTTPOnly: URL?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                StatusMark(status: .offline(since: since, plainHTTPOnly: plainHTTPOnly), size: 10)
                Text("\(server.name) is offline").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
            }
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text(detail(now: context.date)).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
            if let plainHTTPOnly { PlainHTTPOnlyRow(url: plainHTTPOnly, serverID: server.id) }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) { actions }
                VStack(alignment: .leading, spacing: 10) { actions }
            }
            Text("You can still read these chats. Sending waits until \(server.name) answers.")
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary)
        }
        .noticeCard()
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder private var actions: some View {
        DockButton(title: "Try Now", primary: true) { model.probeCurrentNow() }
        DockButton(title: "Switch Server") { model.openServers() }
    }

    private func detail(now: Date) -> String {
        let tried = ListFormatter.localizedString(byJoining: server.addresses.map(\.label))
        var text = "Last answered \(RelativeTime.ago(server.lastConnectedAt ?? since, now: now)). Tried \(tried)."
        if let next = model.nextProbeAt {
            let n = max(Int(next.timeIntervalSince(now).rounded(.up)), 0)
            text += n > 0 ? " Trying again in \(n) s." : " Trying again…"
        }
        return text
    }
}
