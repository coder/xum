import SwiftUI

/// The web's Timing and Models stats (TimingPanel and ModelBreakdownPanel in
/// src/browser/features/RightSidebar/StatsTab.tsx), from the `workspace.stats.subscribe`
/// snapshot the Stats tab follows. The view and split choices are the server's user preferences
/// (`ui.statsTabViewMode`, `ui.statsTabShowModeBreakdown`), shared with the web.
struct StatsPanels: View {
    let store: WorkspaceInfoStore

    @Environment(AppModel.self) private var app

    private var ui: JSONValue? { app.serverConfig?["userPreferences"]?["ui"] }
    private var mode: StatsViewMode { ui?["statsTabViewMode"]?.string.flatMap(StatsViewMode.init(rawValue:)) ?? .session }
    private var split: Bool { ui?["statsTabShowModeBreakdown"]?.bool ?? false }

    private func save(_ key: String, _ value: JSONValue) {
        Task { await app.serverSettings.setPreference(["ui", key], value, from: .chat(store.workspaceId)) }
    }

    var body: some View {
        let timing = TimingSummary(store.timing, mode: mode)
        InfoSection(title: "Timing", trailing: timing.map { ($0.isActive ? "● " : "") + StatsMath.duration($0.totalMs) }) {
            if let timing {
                TimingCard(timing: timing, mode: Binding(get: { mode }, set: { save("statsTabViewMode", .string($0.rawValue)) }), store: store)
            } else {
                StatsEmpty(lines: ["No timing data yet.", "Send a message to see timing statistics."])
            }
        }
        InfoSection(title: "By model") {
            if let stats = store.timing, stats.hasAnyData, let session = stats.session {
                ModelsCard(session: session, split: Binding(get: { split }, set: { save("statsTabShowModeBreakdown", .bool($0)) }))
            } else {
                StatsEmpty(lines: ["No model data yet.", "Send a message to see per-model breakdown."])
            }
        }
    }
}

private struct StatsEmpty: View {
    let lines: [String]

    var body: some View {
        VStack(spacing: 2) {
            ForEach(lines, id: \.self) { Text($0) }
        }
        .textStyle(.callout)
        .foregroundStyle(XumColor.contentSecondary)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
        .padding(.horizontal, 14)
    }
}

private struct TimingCard: View {
    let timing: TimingSummary
    @Binding var mode: StatsViewMode
    let store: WorkspaceInfoStore

    private static func color(_ kind: TimingSummary.Kind) -> Color {
        switch kind {
        case .ttft: XumColor.warning
        case .model: XumColor.contentLink
        case .tools: XumColor.success
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Picker("Timing", selection: $mode) {
                    ForEach(StatsViewMode.allCases, id: \.self) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented)
                .fixedSize()
                Spacer(minLength: 0)
                if mode == .session {
                    Button(store.clearingStats ? "Clearing..." : "Clear stats") { Task { await store.clearStats() } }
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                        .disabled(store.clearingStats)
                }
            }
            if mode == .session, let error = store.clearStatsError {
                Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
            }
            if let line = summaryLine {
                Text(line).textStyle(.caption).foregroundStyle(XumColor.contentSecondary).monospacedDigit()
            }
            if let anomalies = timing.anomalies {
                Text("Invalid timing data: \(anomalies.joined(separator: ", "))").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
            if let tps = timing.averageTPS {
                Text("Avg. TPS: \(StatsMath.rate(tps)) tok/s").textStyle(.caption).foregroundStyle(XumColor.contentSecondary).monospacedDigit()
            }
            bar
            VStack(spacing: 8) {
                ForEach(timing.parts, id: \.label) { part in
                    HStack(spacing: 8) {
                        Circle().fill(Self.color(part.kind)).frame(width: 8, height: 8)
                        Text(part.label).textStyle(.callout, size: 14).foregroundStyle(XumColor.contentPrimary)
                        Spacer(minLength: 8)
                        Text(part.waiting ? "waiting…" : part.durationMs.map(StatsMath.duration) ?? "—")
                            .textStyle(.code, size: 13).foregroundStyle(XumColor.contentSecondary).monospacedDigit()
                        if part.percent > 0 {
                            Text("\(part.percent)%").textStyle(.caption).foregroundStyle(XumColor.contentSecondary).monospacedDigit()
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .padding(14)
    }

    /// The session line: responses, then output and thinking tokens when there are any.
    private var summaryLine: String? {
        guard let responses = timing.responses else { return nil }
        var parts = ["\(responses) response\(responses == 1 ? "" : "s")"]
        if timing.outputTokens > 0 || timing.reasoningTokens > 0 {
            parts.append("\(StatsMath.tokens(timing.outputTokens)) output tokens")
            if timing.reasoningTokens > 0 { parts.append("\(StatsMath.tokens(timing.reasoningTokens)) thinking") }
        }
        return parts.joined(separator: " · ")
    }

    private var bar: some View {
        GeometryReader { geo in
            HStack(spacing: 0) {
                ForEach([(TimingSummary.Kind.ttft, timing.ttftPercent), (.model, timing.modelPercent), (.tools, timing.toolsPercent)], id: \.0) { kind, percent in
                    if percent > 0 { Self.color(kind).frame(width: geo.size.width * CGFloat(percent) / 100) }
                }
                Spacer(minLength: 0)
            }
        }
        .frame(height: 6)
        .background(XumColor.surfaceTertiary)
        .clipShape(RoundedRectangle(cornerRadius: 3))
        .accessibilityHidden(true)
    }
}

private struct ModelsCard: View {
    let session: WorkspaceStats.Session
    @Binding var split: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if ModelStats.hasSplit(session) {
                Toggle("Split by agent", isOn: $split)
                    .textStyle(.callout, size: 15)
                    .toggleStyle(.xumSwitch)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 46)
                Divider().overlay(XumColor.border).padding(.leading, 14)
            }
            let rows = ModelStats.rows(session, split: split)
            ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                ModelStatsRowView(row: row)
            }
        }
    }
}

private struct ModelStatsRowView: View {
    let row: ModelStatsRow

    private var detail: String {
        var parts = ["\(row.responses) req"]
        if let ttft = row.averageTtftMs { parts.append("TTFT \(StatsMath.duration(ttft))") }
        if let tps = row.tokensPerSecond { parts.append("\(StatsMath.rate(tps)) tok/s") }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline) {
                Text(row.label).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                Spacer(minLength: 12)
                Text(StatsMath.duration(row.totalMs)).textStyle(.code, size: 14).foregroundStyle(XumColor.contentPrimary).monospacedDigit()
            }
            Text(detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary).monospacedDigit()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .accessibilityElement(children: .combine)
    }
}
