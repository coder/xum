import SwiftUI

/// The web's DirectoryPickerModal: the server's folders, one level at a time.
struct ServerFolderPicker: View {
    var start: String
    var onPick: (String) -> Void

    @Environment(AppModel.self) private var model
    @State private var path: String?
    @State private var browser = FolderBrowser()

    var body: some View {
        List {
            if let error = browser.error {
                ErrorAlertBox(message: error)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                if browser.folder == nil {
                    // The start folder (often the default project folder) may not exist yet.
                    Section { row("Home Folder", systemImage: "house") { open("~") } }
                }
            }
            if let folder = browser.folder {
                Section {
                    if !folder.isRoot {
                        row("..", systemImage: "arrow.turn.left.up") { open(folder.parentRequest) }
                    }
                    ForEach(folder.children, id: \.self) { child in
                        row(child.name, systemImage: "folder") { open(child.path) }
                    }
                } header: {
                    Text(folder.path).textStyle(.caption).font(.system(.caption, design: .monospaced)).textCase(nil)
                }
            } else if browser.error == nil {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Select Folder")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Select") { if let p = browser.selectable { onPick(p) } }
                    // As DirectoryPickerModal: no pick while a folder loads or after it failed.
                    .disabled(browser.selectable == nil)
            }
        }
        // As DirectoryPickerModal reloads for a new live API: another server lists from the start.
        .onChange(of: model.servers.currentID) { path = nil }
        .task(id: [model.servers.currentID ?? "", path ?? start]) {
            await browser.load(path ?? start, client: model.servers.currentClient, server: model.servers.currentID)
        }
    }

    private func row(_ title: String, systemImage: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Label(title, systemImage: systemImage).foregroundStyle(XumColor.contentPrimary)
                Spacer(minLength: 8)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(XumColor.contentSecondary)
            }
            .contentShape(Rectangle())
        }
        .surfaceListRow()
    }

    private func open(_ next: String) { path = next }
}
