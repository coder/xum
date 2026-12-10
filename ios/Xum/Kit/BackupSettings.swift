import Foundation

/// Settings > Backup (BackupSection.tsx, BackupPluginsCard.tsx, pluginBackupQueue.tsx) and the
/// `backup.*` routes (src/common/orpc/schemas/backup.ts).
enum BackupSettings {
    /// BackupContentFlagsSchema, in its key order.
    enum Flag: String, CaseIterable, Sendable {
        case includeInstructions, includeAgents, includeSkills, includeGlobalMemory, includeMcp, includeMcpHeaders
        case includeMcpCommands, includePreferences, includeProjects, includeGlobalArtifacts, includePlugins
    }

    /// BACKUP_CONTENT_DEFAULTS.
    static let defaults: [Flag: Bool] = Dictionary(uniqueKeysWithValues: Flag.allCases.map {
        ($0, $0 != .includeProjects && $0 != .includeGlobalArtifacts)
    })

    /// The form: repository fields plus every content flag resolved (BackupDraft).
    struct Draft: Equatable {
        var repoUrl = ""
        var branch = "main"
        var path = "xum/"
        var contents = BackupSettings.defaults

        init() {}

        /// toDraft with resolveBackupContents: a flag missing from the settings takes its default.
        init(json: JSONValue) {
            repoUrl = json["repoUrl"]?.string ?? ""
            branch = json["branch"]?.string ?? ""
            path = json["path"]?.string ?? ""
            for flag in Flag.allCases {
                if let b = json[flag.rawValue]?.bool { contents[flag] = b }
            }
        }

        subscript(_ flag: Flag) -> Bool {
            get { contents[flag] ?? BackupSettings.defaults[flag] ?? false }
            set { contents[flag] = newValue }
        }

        /// SettingsBackupInput; `trimmed` for a save, which trims the typed fields.
        func json(trimmed: Bool = false) -> JSONValue {
            func t(_ s: String) -> String { trimmed ? s.trimmingCharacters(in: .whitespacesAndNewlines) : s }
            var o: [String: JSONValue] = ["repoUrl": .string(t(repoUrl)), "branch": .string(t(branch)), "path": .string(t(path))]
            for flag in Flag.allCases { o[flag.rawValue] = .bool(self[flag]) }
            return .object(o)
        }

        /// What the repository operations act on: with the Artifacts experiment off the global
        /// shelf is left out, since its row is hidden and the user could not see or change it.
        func request(artifactsEnabled: Bool) -> Draft {
            var d = self
            if !artifactsEnabled { d[.includeGlobalArtifacts] = false }
            return d
        }

        var configured: Bool { !repoUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    /// A settings re-read: an untouched form follows the server, an edited one keeps its edits.
    /// `changed` means the saved settings moved, so everything shown about the old repository goes.
    static func refreshed(draft: Draft, saved: Draft, next: Draft) -> (draft: Draft, changed: Bool) {
        (draft == saved ? next : draft, saved != next)
    }

    /// getMissingFieldError.
    static func missingFieldError(_ d: Draft) -> String? {
        if d.repoUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "Repository URL is required." }
        if d.branch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "Branch is required." }
        if d.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "Subdirectory is required." }
        return nil
    }

    struct ContentOption: Equatable {
        let flag: Flag
        let label: String
        var detail: String?
        /// Shown indented under this flag and disabled while it is off.
        var parent: Flag?
    }

    /// BACKUP_CONTENT_OPTIONS, with the Artifacts experiment's projects copy, or without the
    /// global shelf row while it is off.
    static func contentOptions(artifactsEnabled: Bool) -> [ContentOption] {
        let options = [
            ContentOption(flag: .includeInstructions, label: "Global instructions"),
            ContentOption(flag: .includeAgents, label: "Agent definitions"),
            ContentOption(flag: .includeSkills, label: "Agent skills"),
            ContentOption(flag: .includeGlobalMemory, label: "Global memory"),
            ContentOption(flag: .includePreferences, label: "Portable preferences"),
            ContentOption(flag: .includePlugins, label: "Agent plugins",
                          detail: "The list of installed plugins: each one's repository, tracked branch or tag, and pinned commit. A restore never installs them; it offers each one for review on this machine."),
            ContentOption(flag: .includeMcp, label: "MCP server configuration",
                          detail: "URLs are copied as written; one that looks like it carries a credential waits for your review before publishing."),
            ContentOption(flag: .includeMcpHeaders, label: "HTTP header values",
                          detail: "Copied as written, so a token in a header travels with the backup. Leave off to keep header values on this device.",
                          parent: .includeMcp),
            ContentOption(flag: .includeMcpCommands, label: "stdio commands",
                          detail: "Copied as written, so a token in a command line travels with the backup. Leave off to keep commands on this device.",
                          parent: .includeMcp),
            artifactsEnabled
                ? ContentOption(flag: .includeProjects, label: "Project list, project memories & pinned project artifacts",
                                detail: "Adds your project list, per-project memories and each project's pinned artifacts to the backup, and lets a restore reimport them on another machine.")
                : ContentOption(flag: .includeProjects, label: "Project list & project memories",
                                detail: "Adds your project list and per-project memories to the backup, and lets a restore reimport them on another machine."),
            ContentOption(flag: .includeGlobalArtifacts, label: "Pinned global artifacts",
                          detail: "Artifacts are not settings. Include pinned global artifacts in the backup? Project shelves travel with the project bundle. Files over 8 MiB are skipped and listed."),
        ]
        return artifactsEnabled ? options : options.filter { $0.flag != .includeGlobalArtifacts }
    }

    /// BACKUP_CREDENTIAL_LABELS (src/constants/backup.ts).
    static func credentialLabel(_ kind: String) -> String {
        switch kind {
        case "ssh": "SSH key or agent"
        case "gh": "GitHub CLI"
        case "ambient": "system git credentials"
        default: kind
        }
    }

    // MARK: Route payloads

    struct CommandApproval: Equatable {
        let path: String
        let command: String
        let token: String

        init(path: String, command: String, token: String) {
            self.path = path
            self.command = command
            self.token = token
        }

        init?(_ v: JSONValue) {
            guard let token = v["token"]?.string else { return nil }
            self.init(path: v["path"]?.string ?? "", command: v["command"]?.string ?? "", token: token)
        }
    }

    struct ProjectImport: Equatable {
        let sourcePath: String
        let name: String
        /// Display-only: never a link and never run.
        let gitRemote: String?
        let memoryFileCount: Int
        let token: String

        init?(_ v: JSONValue) {
            guard let token = v["token"]?.string else { return nil }
            sourcePath = v["sourcePath"]?.string ?? ""
            name = v["name"]?.string ?? ""
            gitRemote = v["gitRemote"]?.string
            memoryFileCount = v["memoryFileCount"]?.int ?? 0
            self.token = token
        }

        var memoryFilesLabel: String { "(\(memoryFileCount) memory \(memoryFileCount == 1 ? "file" : "files"))" }
    }

    struct ImportSelection: Equatable {
        var approved = false
        var targetPath = ""
    }

    enum Tone: Equatable { case success, warning, error }

    struct ProjectImportResult: Equatable {
        let sourcePath: String
        let targetPath: String
        let name: String
        let failed: Bool
        let message: String?
        var writtenFiles: [String]
        let skippedFiles: [String]
        var registered: Bool

        init(sourcePath: String, targetPath: String, name: String, failed: Bool = false, message: String? = nil,
             writtenFiles: [String] = [], skippedFiles: [String] = [], registered: Bool = false) {
            self.sourcePath = sourcePath
            self.targetPath = targetPath
            self.name = name
            self.failed = failed
            self.message = message
            self.writtenFiles = writtenFiles
            self.skippedFiles = skippedFiles
            self.registered = registered
        }

        init(_ v: JSONValue) {
            self.init(sourcePath: v["sourcePath"]?.string ?? "", targetPath: v["targetPath"]?.string ?? "", name: v["name"]?.string ?? "",
                      failed: v["status"]?.string == "failed", message: v["message"]?.string,
                      writtenFiles: strings(v["writtenFiles"]), skippedFiles: strings(v["skippedFiles"]),
                      registered: v["registered"]?.bool == true)
        }

        /// An import that kept conflicting files is not a success: it is offered again.
        var label: String { failed ? "Failed" : skippedFiles.isEmpty ? "Imported" : "Partially imported" }
        var tone: Tone { failed ? .error : skippedFiles.isEmpty ? .success : .warning }
    }

    /// mergeImportResults: a later run replaces an earlier one per import, but the files the
    /// earlier one added and its registration stay listed, since undoing the import means
    /// removing them and the safety snapshot covers neither.
    static func mergeImportResults(_ previous: [ProjectImportResult], _ next: [ProjectImportResult]) -> [ProjectImportResult] {
        var merged = previous
        for result in next {
            guard let i = merged.firstIndex(where: { $0.sourcePath == result.sourcePath && $0.targetPath == result.targetPath }) else {
                merged.append(result)
                continue
            }
            var r = result
            var seen = Set<String>()
            r.writtenFiles = (merged[i].writtenFiles + result.writtenFiles).filter { seen.insert($0).inserted }
            r.registered = merged[i].registered || result.registered
            merged[i] = r
        }
        return merged
    }

    struct FileChange: Equatable {
        let path: String
        let status: String
    }

    struct Validation: Equatable {
        let credential: String
        let empty: Bool
    }

    struct Preview: Equatable {
        var pushChanges: [FileChange] = []
        var restoreChanges: [FileChange] = []
        var localOnlyFiles: [String] = []
        var redactions: [String] = []
        var commandApprovals: [CommandApproval] = []
        var projectImports: [ProjectImport] = []
        var projectBundleSkipped = false
        var shelfSkipped: [String] = []
        var plugins = PluginReport.empty
        var symlinkSkipped: [String]?
        /// Why the push half could not be computed; the restore half still shows.
        var pushError: String?

        init() {}

        init(_ v: JSONValue) {
            pushChanges = changes(v["pushChanges"])
            restoreChanges = changes(v["restoreChanges"])
            localOnlyFiles = strings(v["localOnlyFiles"])
            redactions = strings(v["redactions"])
            commandApprovals = (v["commandApprovals"]?.array ?? []).compactMap(CommandApproval.init)
            projectImports = (v["projectImports"]?.array ?? []).compactMap(ProjectImport.init)
            projectBundleSkipped = v["projectBundleSkipped"]?.bool == true
            shelfSkipped = strings(v["shelfSkipped"])
            plugins = PluginReport(v["plugins"])
            symlinkSkipped = v["symlinkSkipped"]?.array?.compactMap(\.string)
            pushError = v["pushError"]?.string
        }
    }

    struct PushResult: Equatable {
        let commit: String
        let credential: String
        let shelfSkipped: [String]

        init(_ v: JSONValue) {
            commit = v["commit"]?.string ?? ""
            credential = v["credential"]?.string ?? ""
            shelfSkipped = strings(v["shelfSkipped"])
        }
    }

    struct RestoreResult: Equatable {
        let snapshotPath: String
        let changedFiles: [String]
        let projectImportResults: [ProjectImportResult]
        let projectBundleSkipped: Bool
        let shelfSkipped: [String]
        let plugins: PluginReport
        let symlinkSkipped: [String]?
        /// Candidates left unimported for lack of approval, with fresh tokens.
        let unapprovedProjectImports: [ProjectImport]

        init(_ v: JSONValue) {
            snapshotPath = v["snapshotPath"]?.string ?? ""
            changedFiles = strings(v["changedFiles"])
            projectImportResults = (v["projectImportResults"]?.array ?? []).map(ProjectImportResult.init)
            projectBundleSkipped = v["projectBundleSkipped"]?.bool == true
            shelfSkipped = strings(v["shelfSkipped"])
            plugins = PluginReport(v["plugins"])
            symlinkSkipped = v["symlinkSkipped"]?.array?.compactMap(\.string)
            unapprovedProjectImports = (v["unapprovedProjectImports"]?.array ?? []).compactMap(ProjectImport.init)
        }
    }

    /// BackupOperationErrorSchema.
    struct OperationError: Equatable {
        var code = ""
        var message = ""
        var files: [String] = []
        var secretApproval: String?
        var commandApprovals: [CommandApproval]?
        var projectImports: [ProjectImport]?
        var pluginRemoval: PluginRemoval?
        var snapshotPath: String?

        init(code: String, message: String) {
            self.code = code
            self.message = message
        }

        init(_ v: JSONValue?) {
            if let s = v?.string {
                message = s
                return
            }
            code = v?["code"]?.string ?? ""
            message = v?["message"]?.string ?? APIClient.resultError(v)
            files = strings(v?["files"])
            secretApproval = v?["secretApproval"]?.string
            commandApprovals = v?["commandApprovals"]?.array?.compactMap(CommandApproval.init)
            projectImports = v?["projectImports"]?.array?.compactMap(ProjectImport.init)
            pluginRemoval = v?["pluginRemoval"].flatMap(PluginRemoval.init)
            snapshotPath = v?["snapshotPath"]?.string
        }

        /// getOperationErrorMessage.
        var text: String { files.isEmpty ? message : "\(message): \(files.joined(separator: ", "))" }
    }

    enum Outcome: Equatable {
        case success(JSONValue)
        case failure(OperationError)
    }

    /// A `{success, data | error}` route result.
    static func result(_ v: JSONValue) -> Outcome {
        v["success"]?.bool == true ? .success(v["data"] ?? .null) : .failure(OperationError(v["error"]))
    }

    /// describeRestoredFiles: preferences restore through config, so zero files is not a no-op.
    static func describeRestoredFiles(_ count: Int) -> String {
        count == 0 ? "settings; no files changed" : "\(count) file\(count == 1 ? "" : "s")"
    }

    // MARK: Plugins

    enum PluginStatus: String, Equatable { case missing, installed, folderMissing, conflict }

    struct PluginRow: Equatable {
        let name: String
        let url: String
        let ref: String
        let subpath: String?
        let lockedSha: String
        let status: PluginStatus
        /// The whole BackupPluginEntry, status removed: what a review queue is handed.
        let entry: JSONValue

        init?(_ v: JSONValue) {
            guard let name = v["name"]?.string, let url = v["source"]?["url"]?.string,
                  let status = v["status"]?.string.flatMap({ PluginStatus(rawValue: $0) }) else { return nil }
            self.name = name
            self.url = url
            ref = v["source"]?["ref"]?.string ?? ""
            subpath = v["source"]?["subpath"]?.string
            lockedSha = v["lockedSha"]?.string ?? ""
            self.status = status
            var o = v.object ?? [:]
            o.removeValue(forKey: "status")
            entry = .object(o)
        }

        /// A missing plugin whose source has no https address a review can preview.
        var addedByHand: Bool { status == .missing && BackupSettings.reviewURL(of: url) == nil }

        /// A missing plugin from an ssh source, previewed at the https address of its host.
        var previewedOverHttps: Bool { status == .missing && !url.hasPrefix("https://") && BackupSettings.reviewURL(of: url) != nil }

        var badge: (label: String, tone: Tone?) {
            if addedByHand { return ("Add it yourself", .warning) }
            switch status {
            case .missing: return ("Not installed", nil)
            case .installed: return ("Installed", .success)
            case .folderMissing: return ("Folder missing", .warning)
            case .conflict: return ("Name in use", .warning)
            }
        }

        var location: String { BackupSettings.displayRepoURL(url) + (subpath.map { "/\($0)" } ?? "") }
        var pin: String { "\(ref) · \(lockedSha.prefix(12))" }
    }

    struct PluginReport: Equatable {
        var rows: [PluginRow] = []
        /// The backup has a plugin list but plugin backup is off here.
        var skipped = false
        var warnings: [String] = []

        static let empty = PluginReport()

        init() {}

        init(_ v: JSONValue?) {
            rows = (v?["rows"]?.array ?? []).compactMap(PluginRow.init)
            skipped = v?["skipped"]?.bool == true
            warnings = strings(v?["warnings"])
        }
    }

    /// savedPluginReport: the list describes the saved repository, so an unsaved edit hides it.
    static func shownPlugins(_ report: PluginReport, dirty: Bool) -> PluginReport { dirty ? .empty : report }

    /// reviewablePlugins: the missing plugins a review can preview, as the BackupPluginEntry JSON
    /// the Plugins page's install-from-backup queue takes. Nothing installs from this list itself.
    static func pluginsToReview(_ report: PluginReport) -> [JSONValue] {
        report.rows.filter { $0.status == .missing && !$0.addedByHand }.map(\.entry)
    }

    /// BackupPluginRemovalSchema: what a push would remove from the backup's plugin list.
    struct PluginRemoval: Equatable {
        let names: [String]
        let wholeList: Bool
        let unreadable: Bool
        let approval: String

        init(names: [String], wholeList: Bool, unreadable: Bool, approval: String) {
            self.names = names
            self.wholeList = wholeList
            self.unreadable = unreadable
            self.approval = approval
        }

        init?(_ v: JSONValue) {
            guard let approval = v["approval"]?.string else { return nil }
            self.init(names: strings(v["names"]), wholeList: v["wholeList"]?.bool == true, unreadable: v["unreadable"]?.bool == true, approval: approval)
        }

        /// PluginRemovalCard's text above the names.
        var intro: String? {
            if wholeList { return "The backup has a plugin list, and backing up now writes none (plugin backup is off here, or this machine has no plugin it can back up). The whole list is removed from the backup." }
            if !names.isEmpty { return "Backing up now writes the plugins installed on this machine. These plugins are in the backup, and this machine would not back them up from the same source, so they are removed from it:" }
            return nil
        }

        /// PluginRemovalCard's text below the names.
        var unreadableNote: String? {
            guard unreadable, !wholeList else { return nil }
            return names.isEmpty
                ? "The list in the backup has entries this version of Xum cannot read, for example from a newer Xum. Backing up now removes them."
                : "The list in the backup also has entries this version of Xum cannot read, for example from a newer Xum. Backing up now removes them too."
        }
    }

    /// displayRepoUrl (src/common/utils/agentPluginSource.ts).
    static func displayRepoURL(_ url: String) -> String {
        var s = url
        if s.hasPrefix("https://") { s.removeFirst(8) }
        s = replacing(sshDisplay, in: s, with: "$1/")
        if s.hasSuffix(".git") { s.removeLast(4) }
        return s
    }

    private static let sshDisplay = regex("^git@([^:]+):")
    private static let sshURL = regex("^ssh://(?:[^@/?#\\s]+@)?(\\[[^\\]\\s]+\\]|[^:/?#\\s@\\[\\]]+)(?::\\d+)?(/[^?#\\s]+)$", caseInsensitive: true)
    private static let scpURL = regex("^(?:[^@/\\s:]+@)?(\\[[^\\]\\s]+\\]|[A-Za-z0-9._-]{2,}):(?!:|//)/?([^\\s/]\\S*)$")
    private static let plainHTTPS = regex("^https://([A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*)(?::([0-9]{1,5}))?/[A-Za-z0-9._~/-]+$")

    /// reviewUrlOf: the https source itself, or the https form of an ssh source, when it is a
    /// plain https URL that does not point at this machine. The list is repository-controlled,
    /// and previewing an ssh source would sign in with the user's SSH agent to a host it names.
    static func reviewURL(of url: String) -> String? {
        let candidate: String
        if url.hasPrefix("https://") {
            candidate = url
        } else if matches(sshURL, url) {
            candidate = replacing(sshURL, in: url, with: "https://$1$2")
        } else if matches(scpURL, url) {
            candidate = replacing(scpURL, in: url, with: "https://$1/$2")
        } else {
            return nil
        }
        let range = NSRange(candidate.startIndex..., in: candidate)
        guard let m = plainHTTPS.firstMatch(in: candidate, range: range),
              let hostRange = Range(m.range(at: 1), in: candidate) else { return nil }
        // A port out of range or a host that does not parse fails WHATWG's URL parse, and
        // pointsAtThisMachine counts a host it cannot read as this machine.
        if let portRange = Range(m.range(at: 2), in: candidate), (Int(candidate[portRange]) ?? .max) > 65535 { return nil }
        guard let host = whatwgHost(candidate[hostRange].lowercased()) else { return nil }
        return isLoopback(host) ? nil : candidate
    }

    /// isLoopbackHost for a host already in WHATWG form (lowercased, IPv4 serialized).
    private static func isLoopback(_ host: String) -> Bool {
        host == "localhost" || host.hasSuffix(".localhost") || host.hasPrefix("127.") || host == "0.0.0.0"
    }

    /// The WHATWG hostname of a plain host: an IPv4 spelling (`127.1`, `0x7f000001`) is
    /// serialized, any other name is kept; nil where the URL parser would fail.
    private static func whatwgHost(_ host: String) -> String? {
        var parts = host.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        if parts.count > 1, parts.last == "" { parts.removeLast() }
        guard let last = parts.last, !last.isEmpty, last.allSatisfy(\.isASCII) && last.allSatisfy(\.isNumber) || ipv4Number(last) != nil else {
            return host
        }
        guard parts.count <= 4 else { return nil }
        var numbers: [UInt64] = []
        for p in parts {
            guard let n = ipv4Number(p) else { return nil }
            numbers.append(n)
        }
        if numbers.dropLast().contains(where: { $0 > 255 }) { return nil }
        let limit = UInt64(1) << (8 * UInt64(5 - numbers.count))
        guard numbers[numbers.count - 1] < limit else { return nil }
        var value = numbers[numbers.count - 1]
        for (i, n) in numbers.dropLast().enumerated() { value += n << (8 * UInt64(3 - i)) }
        return (0..<4).map { String((value >> (8 * UInt64(3 - $0))) & 255) }.joined(separator: ".")
    }

    /// WHATWG's IPv4 number parser: decimal, `0x` hex or leading-zero octal.
    private static func ipv4Number(_ s: String) -> UInt64? {
        guard !s.isEmpty else { return nil }
        var digits = Substring(s)
        var radix = 10
        if s.count >= 2, s.hasPrefix("0x") || s.hasPrefix("0X") {
            digits = digits.dropFirst(2)
            radix = 16
        } else if s.count >= 2, s.hasPrefix("0") {
            digits = digits.dropFirst()
            radix = 8
        }
        if digits.isEmpty { return 0 }
        return UInt64(digits, radix: radix)
    }

    private static func regex(_ pattern: String, caseInsensitive: Bool = false) -> NSRegularExpression {
        // The patterns are literals, so a failure is a programming error caught by the tests.
        try! NSRegularExpression(pattern: pattern, options: caseInsensitive ? [.caseInsensitive] : [])
    }

    private static func matches(_ r: NSRegularExpression, _ s: String) -> Bool {
        r.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    private static func replacing(_ r: NSRegularExpression, in s: String, with template: String) -> String {
        r.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: template)
    }
}

private func strings(_ v: JSONValue?) -> [String] { v?.array?.compactMap(\.string) ?? [] }

private func changes(_ v: JSONValue?) -> [BackupSettings.FileChange] {
    (v?.array ?? []).compactMap { c in c["path"]?.string.map { BackupSettings.FileChange(path: $0, status: c["status"]?.string ?? "") } }
}

/// What the page shows about the saved repository after each action, and what the next push or
/// restore sends: the same transitions as BackupSection.tsx's handlers, so approvals reset exactly
/// where the web resets them.
struct BackupFlow: Equatable {
    var validation: BackupSettings.Validation?
    var preview: BackupSettings.Preview?
    var overrideSecretScan = false
    var secretScanBlocked = false
    var secretScanApproval: String?
    var commandApprovals: [BackupSettings.CommandApproval] = []
    var approveCommands = false
    var projectImports: [BackupSettings.ProjectImport] = []
    var selections: [String: BackupSettings.ImportSelection] = [:]
    /// Not part of any preview: the record of what undoing an import means removing.
    var importResults: [BackupSettings.ProjectImportResult] = []
    var projectBundleSkipped = false
    var shelfSkipped: [String] = []
    var symlinkSkipped: [String]?
    var plugins = BackupSettings.PluginReport.empty
    var pluginRemoval: BackupSettings.PluginRemoval?
    /// The removal digest the user confirmed; it rides along until a push succeeds.
    var approvedRemovalDigest: String?
    var actionError: String?
    var statusMessage: String?

    func selection(_ token: String) -> BackupSettings.ImportSelection { selections[token] ?? .init() }

    private mutating func offerImports(_ imports: [BackupSettings.ProjectImport]) {
        projectImports = imports
        selections = Dictionary(imports.map { ($0.token, BackupSettings.ImportSelection()) }, uniquingKeysWith: { a, _ in a })
    }

    private mutating func clearRepository() {
        commandApprovals = []
        approveCommands = false
        offerImports([])
        projectBundleSkipped = false
        shelfSkipped = []
        symlinkSkipped = nil
        plugins = .empty
        pluginRemoval = nil
        approvedRemovalDigest = nil
    }

    /// The saved settings changed under the page: nothing it shows still describes them.
    mutating func settingsChanged() {
        let results = importResults
        self = BackupFlow()
        importResults = results
    }

    mutating func saved() {
        validation = nil
        preview = nil
        clearRepository()
        overrideSecretScan = false
        secretScanBlocked = false
        statusMessage = "Backup settings saved."
    }

    mutating func begin() {
        actionError = nil
        statusMessage = nil
    }

    mutating func beginValidate() {
        begin()
        validation = nil
    }

    mutating func validated(_ v: JSONValue) {
        let result = BackupSettings.Validation(credential: v["credential"]?.string ?? "", empty: v["empty"]?.bool == true)
        validation = result
        statusMessage = result.empty ? "Repository is reachable and empty." : "Repository is reachable."
    }

    /// A failed preview must not leave the old project half offering a plan the repository no
    /// longer describes; selections stay, keyed by content-bound tokens.
    mutating func beginPreview() {
        begin()
        preview = nil
        overrideSecretScan = false
        projectImports = []
        projectBundleSkipped = false
        shelfSkipped = []
        symlinkSkipped = nil
        plugins = .empty
    }

    mutating func previewed(_ p: BackupSettings.Preview) {
        preview = p
        secretScanBlocked = false
        // An approval covers only the exact command text the user read.
        if p.commandApprovals.map(\.token) != commandApprovals.map(\.token) { approveCommands = false }
        commandApprovals = p.commandApprovals
        projectImports = p.projectImports
        selections = Dictionary(p.projectImports.map { ($0.token, selections[$0.token] ?? .init()) }, uniquingKeysWith: { a, _ in a })
        projectBundleSkipped = p.projectBundleSkipped
        shelfSkipped = p.shelfSkipped
        symlinkSkipped = p.symlinkSkipped
        plugins = p.plugins
        statusMessage = "Preview refreshed."
    }

    /// `backup.push`: the secret digest only while its override is on and visible, so an approval
    /// cannot carry over to a payload another window changed.
    func pushCall(_ request: BackupSettings.Draft) -> SettingsCall {
        var body = request.json().object ?? [:]
        if overrideSecretScan, secretScanBlocked, let secretScanApproval { body["approvedSecretDigest"] = .string(secretScanApproval) }
        if let approvedRemovalDigest { body["approvedPluginRemovalDigest"] = .string(approvedRemovalDigest) }
        return SettingsCall("backup/push", .object(body))
    }

    mutating func pushFailed(_ e: BackupSettings.OperationError) {
        actionError = e.text
        if e.code == "PLUGIN_REMOVAL_APPROVAL_REQUIRED" { pluginRemoval = e.pluginRemoval }
        let blocked = e.code == "SECRET_DETECTED"
        secretScanBlocked = blocked
        // A new digest means new bytes, which an earlier approval does not describe.
        let next = blocked ? e.secretApproval : nil
        if next != secretScanApproval || !blocked { overrideSecretScan = false }
        secretScanApproval = next
    }

    mutating func pushed(_ r: BackupSettings.PushResult) {
        preview = nil
        overrideSecretScan = false
        secretScanBlocked = false
        secretScanApproval = nil
        pluginRemoval = nil
        approvedRemovalDigest = nil
        // The push replaced the bundle the candidates described; their tokens match nothing now.
        offerImports([])
        projectBundleSkipped = false
        shelfSkipped = r.shelfSkipped
        symlinkSkipped = nil
        plugins = .empty
        statusMessage = "Backed up settings at \(r.commit) using \(BackupSettings.credentialLabel(r.credential))."
    }

    /// Back up and remove: push with the digest of the removal on screen.
    mutating func confirmPluginRemoval() -> Bool {
        guard let pluginRemoval else { return false }
        approvedRemovalDigest = pluginRemoval.approval
        return true
    }

    /// `backup.restore`: command tokens only once approved, and only the imports the user checked.
    func restoreCall(_ request: BackupSettings.Draft) -> SettingsCall {
        var body = request.json().object ?? [:]
        body["approvedCommandTokens"] = .array(approveCommands ? commandApprovals.map { .string($0.token) } : [])
        body["projectImports"] = .array(projectImports.filter { selection($0.token).approved }.map {
            ["token": .string($0.token), "targetPath": .string(selection($0.token).targetPath.trimmingCharacters(in: .whitespacesAndNewlines))]
        })
        return SettingsCall("backup/restore", .object(body))
    }

    mutating func restoreFailed(_ e: BackupSettings.OperationError) {
        // A failure after the snapshot may have overwritten files; the snapshot is the way back.
        actionError = e.snapshotPath.map { "\(e.text) Your settings from before the restore are saved at: \($0)" } ?? e.text
        if e.code == "COMMAND_APPROVAL_REQUIRED" {
            commandApprovals = e.commandApprovals ?? []
            approveCommands = false
        }
        if e.code == "PROJECT_IMPORT_APPROVAL_REQUIRED" { offerImports(e.projectImports ?? []) }
    }

    mutating func restored(_ r: BackupSettings.RestoreResult) {
        preview = nil
        overrideSecretScan = false
        secretScanBlocked = false
        commandApprovals = []
        approveCommands = false
        offerImports(r.unapprovedProjectImports)
        importResults = BackupSettings.mergeImportResults(importResults, r.projectImportResults)
        projectBundleSkipped = r.projectBundleSkipped
        shelfSkipped = r.shelfSkipped
        symlinkSkipped = r.symlinkSkipped
        plugins = r.plugins
        let n = r.unapprovedProjectImports.count
        let unapproved = n == 0 ? "" : " \(n) backed-up \(n == 1 ? "project was" : "projects were") not imported; approve them below to import."
        statusMessage = "Restored \(BackupSettings.describeRestoredFiles(r.changedFiles.count)). Safety snapshot: \(r.snapshotPath)\(unapproved)"
    }
}

enum BackupCalls {
    static let getSettings = SettingsCall("backup/getSettings")
    static func save(_ d: BackupSettings.Draft) -> SettingsCall { SettingsCall("backup/saveSettings", d.json(trimmed: true)) }
    static func validate(_ d: BackupSettings.Draft) -> SettingsCall { SettingsCall("backup/validate", d.json()) }
    static func preview(_ d: BackupSettings.Draft) -> SettingsCall { SettingsCall("backup/preview", d.json()) }
}
