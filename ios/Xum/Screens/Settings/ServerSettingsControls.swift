import SwiftUI

/// A server settings page: loads `config.getConfig` for the current server, shows loading and
/// error states, and reports a failed write above the rows.
struct ServerSettingsPage<Content: View>: View {
    @Environment(AppModel.self) private var model
    let title: String
    /// Extra loads the page needs beside the config (agents, sessions...), rerun on Try Again.
    var load: (() async -> Void)?
    @ViewBuilder let content: (ServerSettingsStore) -> Content
    /// Try Again restarts the page's load task, so a server switch also cancels it.
    @State private var attempt = 0

    var body: some View {
        let store = model.serverSettings
        Group {
            if store.config != nil, store.loadedServerID == model.servers.currentID {
                List {
                    if let error = store.saveError {
                        Section {
                            ErrorAlertBox(message: "Couldn't save the setting", detail: error) {
                                Button("Dismiss") { store.saveError = nil }
                                    .buttonStyle(.plain)
                                    .textStyle(.callout)
                                    .foregroundStyle(XumColor.contentLink)
                            }
                            .listRowBackground(Color.clear)
                            .listRowInsets(EdgeInsets())
                        }
                    }
                    content(store)
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .refreshable { await reload() }
            } else if let error = store.loadError {
                ContentUnavailableView {
                    Label("Couldn't load \(title)", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(error)
                } actions: {
                    Button("Try Again") { attempt += 1 }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: "\(model.servers.currentID ?? "")|\(attempt)") { await reload() }
    }

    private func reload() async {
        await model.serverSettings.load(serverID: model.servers.currentID)
        await load?()
    }
}

/// Section header in the Settings style.
struct SettingsHeader: View {
    let title: String
    init(_ title: String) { self.title = title }
    var body: some View { SectionLabel(title).textCase(nil).padding(.horizontal, -16) }
}

/// Section footer in the Settings style.
struct SettingsFooter: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View { Text(text).textStyle(.caption).foregroundStyle(XumColor.contentSecondary) }
}

/// Title with an optional description line, as the web's setting rows show them.
struct SettingTitle: View {
    let title: String
    var detail: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
            if let detail {
                Text(detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
        }
    }
}

/// A switch bound to a value the store can read and write.
struct SettingSwitch: View {
    let title: String
    var detail: String?
    let isOn: Bool
    let set: (Bool) async -> Void

    var body: some View {
        Toggle(isOn: Binding(get: { isOn }, set: { v in Task { await set(v) } })) {
            SettingTitle(title: title, detail: detail)
        }
        .toggleStyle(.xumSwitch)
        .surfaceListRow(minHeight: detail == nil ? 50 : 64)
    }
}

/// A menu picker over string values.
struct SettingPicker: View {
    let title: String
    var detail: String?
    let options: [SettingOption]
    let selection: String
    let set: (String) async -> Void

    var body: some View {
        Picker(selection: Binding(get: { selection }, set: { v in Task { await set(v) } })) {
            ForEach(options, id: \.value) { Text($0.label).tag($0.value) }
        } label: {
            SettingTitle(title: title, detail: detail)
        }
        .pickerStyle(.menu)
        .tint(XumColor.contentSecondary)
        .surfaceListRow(minHeight: detail == nil ? 50 : 64)
    }
}

/// A text field that saves when editing ends (Return or leaving the field), not per keystroke.
struct SettingTextField: View {
    let title: String
    var detail: String?
    var placeholder: String = ""
    let value: String
    var keyboard: UIKeyboardType = .default
    var axis: Axis = .horizontal
    let commit: (String) async -> Void
    @State private var draft: String?
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            SettingTitle(title: title, detail: detail)
            TextField(placeholder, text: Binding(get: { draft ?? value }, set: { draft = $0 }), axis: axis)
                .textStyle(.code, size: 14)
                .keyboardType(keyboard)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($focused)
                .submitLabel(.done)
                .onSubmit(save)
                .lineLimit(axis == .vertical ? 3...12 : 1...1)
        }
        .padding(.vertical, 6)
        .surfaceListRow(minHeight: 64)
        .onChange(of: focused) { _, isFocused in if !isFocused { save() } }
    }

    private func save() {
        guard let d = draft else { return }
        draft = nil
        guard d != value else { return }
        Task { await commit(d) }
    }
}

/// A whole-number field with the web's clamp-on-commit rule (TaskLimitInput.tsx): a value
/// outside `range` saves clamped; anything that is not a number reverts.
struct SettingNumberField: View {
    let title: String
    var detail: String?
    let value: Int
    let range: ClosedRange<Int>
    let commit: (Int) async -> Void

    var body: some View {
        SettingTextField(title: title, detail: detail, placeholder: String(value), value: String(value), keyboard: .numberPad) { text in
            guard let n = SettingsNumbers.clamped(text, range) else { return }
            await commit(n)
        }
    }
}

enum SettingsNumbers {
    /// The web's commit rule for limit inputs: any finite number is floored and clamped; empty
    /// or non-numeric text gives nil (keep the saved value).
    nonisolated static func clamped(_ text: String, _ range: ClosedRange<Int>) -> Int? {
        guard let d = Double(text.trimmingCharacters(in: .whitespaces)), d.isFinite else { return nil }
        return min(max(Int(d.rounded(.down)), range.lowerBound), range.upperBound)
    }
}
