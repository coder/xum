import SwiftUI

/// /debug-llm-request: the web's DebugLlmRequestModal, the payload last sent to the provider.
struct LlmRequestSheet: View {
    /// nil: nothing captured yet.
    let snapshot: JSONValue?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text("Captures the exact payload sent to the provider for this workspace.")
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                    if let snapshot {
                        summary(snapshot)
                        section("System message", snapshot["systemMessage"]?.string ?? "", expanded: true)
                        section("Messages", (snapshot["messages"] ?? []).prettyString)
                        section("Response", snapshot["response"].map(\.prettyString) ?? "No response captured yet (wait for the stream to finish).")
                        section("Full JSON", snapshot.prettyString)
                    } else {
                        Text("No request captured yet. Send a message, then open this again.")
                            .textStyle(.body)
                            .foregroundStyle(XumColor.contentSecondary)
                    }
                }
                .padding(16)
            }
            .background(XumColor.surfacePrimary)
            .navigationTitle("Last LLM request")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                if let snapshot {
                    ToolbarItem(placement: .topBarLeading) {
                        Button { UIPasteboard.general.string = snapshot.prettyString } label: { Label("Copy JSON", systemImage: "doc.on.doc") }
                    }
                }
            }
        }
    }

    private func summary(_ s: JSONValue) -> some View {
        var fields = [s["providerName"]?.string ?? "", s["model"]?.string ?? "", "thinking=\(s["thinkingLevel"]?.string ?? "")"]
        if let mode = s["mode"]?.string { fields.append("mode=\(mode)") }
        if let agent = s["agentId"]?.string { fields.append("agent=\(agent)") }
        if let max = s["maxOutputTokens"]?.int, max > 0 { fields.append("maxTokens=\(max)") }
        let captured = s["capturedAt"]?.double.map { Date(timeIntervalSince1970: $0 / 1000) }
        return VStack(alignment: .leading, spacing: 6) {
            Text(fields.joined(separator: " • "))
                .textStyle(.code)
                .foregroundStyle(XumColor.contentPrimary)
            if let captured {
                Text("Captured \(captured.formatted(date: .abbreviated, time: .standard))")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: 10))
    }

    private func section(_ title: String, _ text: String, expanded: Bool = false) -> some View {
        LlmRequestSection(title: title, text: text, expanded: expanded)
    }
}

private struct LlmRequestSection: View {
    let title: String
    let text: String
    @State private var expanded: Bool

    init(title: String, text: String, expanded: Bool) {
        self.title = title
        self.text = text
        _expanded = State(initialValue: expanded)
    }

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            Text(text)
                .textStyle(.code)
                .foregroundStyle(XumColor.contentPrimary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 8)
        } label: {
            Text(title)
                .textStyle(.rowTitle, size: 15)
                .foregroundStyle(XumColor.contentPrimary)
        }
        .padding(12)
        .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: 10))
    }
}
