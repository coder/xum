import Foundation

// Reinstalling the plugins a settings backup lists, one install review at a time
// (src/browser/features/Settings/Sections/pluginBackupQueue.tsx). The backup carries where each
// plugin came from and the commit it was pinned to, never consent: every plugin goes through the
// normal preview and the user installs each one (or skips it). Nothing here installs on its own.

/// One plugin of a backup's list (`BackupPluginEntrySchema`), as Settings > Backup hands it over.
struct PluginBackupEntry: Equatable {
    let name: String
    let source: PluginGitSource
    /// Full commit id: the review previews this exact commit, whatever `source.ref` tracks now.
    let lockedSha: String
    let importedComponents: PluginImports?

    init?(json: JSONValue) {
        guard let name = json["name"]?.string, let source = PluginGitSource(json: json["source"]),
              let sha = json["lockedSha"]?.string else { return nil }
        self.name = name
        self.source = source
        lockedSha = sha
        importedComponents = PluginImports(json: json["importedComponents"])
    }
}

/// What the Add plugin form sends to a preview.
struct PluginPreviewRequest: Equatable {
    let input: String
    let ref: String?
    let subpath: String?
    let method: PluginInstallMethod?

    var call: SettingsCall {
        SettingsCall("agentPlugins/preview", [
            "input": .string(input), "ref": .optional(ref), "subpath": .optional(subpath), "method": method?.json ?? .null,
        ])
    }
}

enum PluginBackupReview {
    /// The preview that rebuilds a backed-up install, or nil when the source has no https address.
    /// It asks for the pinned commit, not the branch the plugin tracks, and names no install method.
    ///
    /// SECURITY: this is the one place that turns a backed-up entry into a preview, so it holds the
    /// https-only rule itself instead of trusting the Backup page. An ssh source previews at its
    /// https address and any other non-https source is refused: a preview over ssh would make git
    /// sign in with the user's SSH agent to a host the repository-controlled list names.
    static func previewRequest(_ entry: PluginBackupEntry) -> PluginPreviewRequest? {
        guard let input = BackupSettings.reviewURL(of: entry.source.url) else { return nil }
        return PluginPreviewRequest(input: input, ref: entry.lockedSha, subpath: entry.source.subpath, method: nil)
    }

    /// What the panel says for an entry that is not previewed: it stays skippable, nothing is fetched.
    static func notPreviewedMessage(_ entry: PluginBackupEntry) -> String {
        "\(entry.name) comes from a source that is not https, so a review does not preview it. Skip it, then add its repository yourself in Settings → Plugins."
    }

    /// The form a backed-up plugin starts with: its https source and pinned commit, or nothing.
    static func seededForm(_ seed: PluginBackupEntry?) -> (input: String, ref: String, subpath: String) {
        guard let request = seed.flatMap(previewRequest) else { return ("", "", "") }
        return (request.input, request.ref ?? "", request.subpath ?? "")
    }

    /// The preview resolved the commit the backup pinned. Anything else (an edited ref, another
    /// repository) is a different checkout, so nothing the backup recorded applies to it.
    static func isBackedUpCommit(_ preview: PluginInstallPreview, _ seed: PluginBackupEntry?) -> Bool {
        guard let seed else { return false }
        return preview.source.refType == "commit" && preview.lockedSha == seed.lockedSha
    }

    /// The source an install records. The backup's pinned commit gets the branch or tag it tracked
    /// back, so the plugin sits at that commit and still offers updates from where it came from.
    static func installSource(_ preview: PluginInstallPreview, _ seed: PluginBackupEntry?) -> PluginGitSource {
        guard let seed, isBackedUpCommit(preview, seed), seed.source.refType != "commit" else { return preview.source }
        let s = preview.source
        return PluginGitSource(type: s.type, url: s.url, ref: seed.source.ref, refType: seed.source.refType, subpath: s.subpath)
    }

    /// The components a new preview starts with: everything it offers, or, for the backup's pinned
    /// commit with a recorded choice, only what that choice names and the preview still offers.
    static func selectedComponents(_ preview: PluginInstallPreview, _ seed: PluginBackupEntry?) -> PluginImports {
        let offered = preview.allComponents
        guard isBackedUpCommit(preview, seed), let backed = seed?.importedComponents else { return offered }
        return PluginImports(skills: offered.skills.filter(backed.skills.contains), mcpServers: offered.mcpServers.filter(backed.mcpServers.contains))
    }
}

/// `useSeedForPreview`: the backup describes only previews with the install method the first
/// preview resolved. Another method offers other components and tracks its source another way, so
/// it starts from its own defaults; switching back brings the backup's choices back.
struct PluginBackupSeed {
    let entry: PluginBackupEntry?
    private var firstMethod: String?

    init(_ entry: PluginBackupEntry?) { self.entry = entry }

    mutating func seed(for preview: PluginInstallPreview) -> PluginBackupEntry? {
        if firstMethod == nil { firstMethod = preview.method.key }
        return firstMethod == preview.method.key ? entry : nil
    }
}

/// `BackupInstallQueue`: one review per plugin in the backup's order. Skipping every plugin ends
/// as a close with no install notice; ending after some installs still reports them.
struct PluginBackupQueue: Equatable {
    enum Step: Equatable {
        case review(index: Int)
        case finished(installedAny: Bool)
    }

    let entries: [PluginBackupEntry]
    private(set) var index = 0
    private(set) var installedAny = false

    init(_ entries: [PluginBackupEntry]) { self.entries = entries }

    var current: PluginBackupEntry? { entries.indices.contains(index) ? entries[index] : nil }

    /// "From backup: 2 of 5 · name".
    var header: String { "From backup: \(index + 1) of \(entries.count) · " }

    /// Leaves this plugin (installed, or skipped) for the next one, or ends after the last.
    mutating func next(installed: Bool) -> Step {
        installedAny = installedAny || installed
        guard index + 1 < entries.count else { return .finished(installedAny: installedAny) }
        index += 1
        return .review(index: index)
    }

    /// Cancel: ends the queue, reporting the installs it made.
    var close: Step { .finished(installedAny: installedAny) }
}
