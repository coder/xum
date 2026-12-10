import Foundation
import Observation

/// Adding, cloning, git-initializing and removing a server's projects with the web's requests
/// and messages (ProjectCreateModal.tsx, GitInitBanner.tsx, ProjectSidebar's removal).
enum ProjectManagement {
    struct Added: Equatable, Sendable {
        var path: String
        var config: JSONValue

        /// A folder inside another project comes back as its sub-project, which New Chat does not
        /// start in (creatableProjects): it is listed, not opened.
        var startsChats: Bool { (config["parentProjectPath"]?.string ?? "").isEmpty }
    }

    /// A refusal to show as it is.
    struct Failure: Error, LocalizedError, Equatable {
        var message: String
        var errorDescription: String? { message }
    }

    /// ProjectCreateForm.handleSelect: `projects.create`; a path the list already had (the
    /// server may normalize the input to one) is refused. `initGit` is the New project mode.
    static func create(_ client: APIClient, path: String, initGit: Bool = false) async throws -> Added {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw Failure(message: "Please enter a project name or path") }
        do {
            let existing = Set((try await client.call("projects/list").array ?? []).compactMap { $0[0]?.string })
            var body: [String: JSONValue] = ["projectPath": .string(trimmed)]
            if initGit { body["initGit"] = true }
            let res = try await client.call("projects/create", .object(body))
            guard let normalized = res["data"]?["normalizedPath"]?.string else { throw APIError.decoding }
            guard !existing.contains(normalized) else { throw Failure(message: "This project has already been added.") }
            return Added(path: normalized, config: res["data"]?["projectConfig"] ?? [:])
        } catch let e as Failure {
            throw e
        } catch APIError.rejected(let message) {
            throw Failure(message: message)
        } catch {
            throw Failure(message: "Failed to add project: \(error.localizedDescription)")
        }
    }

    enum CloneOutcome: Equatable {
        case added(Added)
        /// `existingPath`: the destination already exists and can be added instead.
        case failed(String, existingPath: String?)
        case cancelled
    }

    /// ProjectCloneForm.handleClone over the `projects.clone` event stream. Cancelling the
    /// calling task closes the stream, which aborts the clone on the server.
    static func clone(_ client: APIClient, repoUrl: String, parentDir: String,
                      onProgress: @MainActor (String) -> Void) async -> CloneOutcome {
        let url = repoUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !url.isEmpty else { return .failed("Please enter a repository URL", existingPath: nil) }
        var body: [String: JSONValue] = ["repoUrl": .string(url)]
        let parent = parentDir.trimmingCharacters(in: .whitespacesAndNewlines)
        if !parent.isEmpty { body["cloneParentDir"] = .string(parent) }
        do {
            // A server streaming progress faster than the phone draws it drops the oldest
            // progress, never the final event: it is the newest when the stream ends.
            for try await event in client.subscribe("projects/clone", .object(body), buffering: .bufferingNewest(cloneBuffer)) {
                if Task.isCancelled { return .cancelled }
                switch event["type"]?.string {
                case "progress":
                    onProgress(event["line"]?.string ?? "")
                case "success":
                    guard let path = event["normalizedPath"]?.string else { continue }
                    return .added(Added(path: path, config: event["projectConfig"] ?? [:]))
                case "error":
                    let code = event["code"]?.string ?? ""
                    return .failed(cloneError(code: code, error: event["error"]?.string ?? ""),
                                   existingPath: code == "destination_exists" ? event["normalizedPath"]?.string : nil)
                default:
                    continue
                }
            }
            return Task.isCancelled ? .cancelled : .failed("Clone did not return a completion event", existingPath: nil)
        } catch {
            if Task.isCancelled || APIClient.isCancellation(error) { return .cancelled }
            return .failed("Failed to clone project: \(error.localizedDescription)", existingPath: nil)
        }
    }

    static let cloneBuffer = 64

    /// formatCloneError.
    static func cloneError(code: String, error: String) -> String {
        switch code {
        case "ssh_host_key_rejected": "SSH host key was rejected. The clone was cancelled."
        case "ssh_credential_cancelled": "SSH authentication was cancelled."
        case "ssh_prompt_timeout": "SSH authentication timed out."
        case "destination_exists": error.isEmpty ? "Destination already exists" : error
        default: error.isEmpty ? "Failed to clone project" : error
        }
    }

    /// processTerminalOutput: on each line only the text after its last carriage return shows,
    /// or the last non-empty part while a progress line is still being rewritten.
    /// Splits scalars, not Characters: Swift reads "\r\n" as one Character.
    static func terminalOutput(_ raw: String) -> String {
        raw.unicodeScalars.split(separator: "\n", omittingEmptySubsequences: false).map { line in
            line.split(separator: "\r", omittingEmptySubsequences: false).last { !$0.isEmpty }.map { String(String.UnicodeScalarView($0)) } ?? ""
        }.joined(separator: "\n")
    }

    /// The clone's progress output, bounded: the server streams git's output as is, so one huge
    /// event or a long clone must not grow the phone's memory or the per-event redraw cost.
    struct CloneLog {
        static let maxEvent = 8 * 1024
        static let maxRaw = 64 * 1024
        private(set) var raw = ""

        mutating func append(_ line: String) {
            raw += line.utf8.count > Self.maxEvent ? Self.tail(line, Self.maxEvent) : line
            guard raw.utf8.count > Self.maxRaw else { return }
            raw = Self.tail(raw, Self.maxRaw)
            // Start on a whole line, not the middle of one the cut went through.
            if let nl = raw.firstIndex(of: "\n") { raw = String(raw[raw.index(after: nl)...]) }
        }

        var text: String { ProjectManagement.terminalOutput(raw) }

        /// The last `bytes` UTF-8 bytes at most, cut on a scalar boundary.
        private static func tail(_ s: String, _ bytes: Int) -> String {
            var count = 0
            var start = s.unicodeScalars.endIndex
            for i in s.unicodeScalars.indices.reversed() {
                let n = s.unicodeScalars[i].utf8.count
                if count + n > bytes { break }
                count += n
                start = i
            }
            return String(s.unicodeScalars[start...])
        }
    }

    /// getRepoNameFromUrl: the last path segment without a query, fragment or `.git`.
    nonisolated static func repoName(_ repoUrl: String) -> String {
        var s = repoUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        if let i = s.firstIndex(where: { $0 == "?" || $0 == "#" }) { s = String(s[..<i]) }
        while s.hasSuffix("/") { s.removeLast() }
        if s.hasSuffix(".git") { s.removeLast(4) }
        return s.split(whereSeparator: { $0 == "/" || $0 == ":" }).last.map(String.init) ?? ""
    }

    /// buildCloneDestinationPreview.
    nonisolated static func destination(parentDir: String, repoName: String) -> String {
        var parent = parentDir.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !repoName.isEmpty, !parent.isEmpty else { return "" }
        while parent.hasSuffix("/") || parent.hasSuffix("\\") { parent.removeLast() }
        let separator = parent.contains("\\") && !parent.contains("/") ? "\\" : "/"
        return parent + separator + repoName
    }

    /// GitInitBanner: `projects.gitInit`, its refusal shown as the server words it.
    static func gitInit(_ client: APIClient, path: String) async throws {
        do {
            try await client.call("projects/gitInit", ["projectPath": .string(path)])
        } catch APIError.rejected(let message) {
            throw Failure(message: message)
        }
    }

    struct Blockers: Equatable {
        var active = 0
        var archived = 0
        var total: Int { active + archived }
    }

    /// The read-only preflight the web asks before a removal (`projects.getRemovalBlockers`).
    static func blockers(_ client: APIClient, path: String) async throws -> Blockers {
        let res = try await client.call("projects/getRemovalBlockers", ["projectPath": .string(path)])
        return Blockers(active: res["activeCount"]?.int ?? 0, archived: res["archivedCount"]?.int ?? 0)
    }

    /// `projects.remove`; `force` deletes the project's workspaces too, as the web's confirmed
    /// Delete does. Throws the web's toast text for a refusal.
    static func remove(_ client: APIClient, path: String, force: Bool) async throws {
        var body: [String: JSONValue] = ["projectPath": .string(path)]
        if force { body["force"] = true }
        let res = try await WorkspaceActions(client: client).callResult("projects/remove", .object(body))
        if res["success"]?.bool == false { throw Failure(message: removeError(res["error"])) }
    }

    /// showProjectRemoveError.
    static func removeError(_ error: JSONValue?) -> String {
        switch error?["type"]?.string {
        case "workspace_blockers":
            let parts = [(error?["activeCount"]?.int ?? 0, "active"), (error?["archivedCount"]?.int ?? 0, "archived")]
                .filter { $0.0 > 0 }.map { "\($0.0) \($0.1)" }
            return "Has \(parts.joined(separator: " and ")) workspace(s)"
        case "project_not_found": return "Project not found"
        default: return error?["message"]?.string ?? error?.string ?? "Failed to remove project"
        }
    }

    /// ProjectDeleteConfirmationModal's warning.
    static func deleteWarning(_ b: Blockers) -> String {
        let split = b.active > 0 && b.archived > 0 ? " (\(b.active) active, \(b.archived) archived)" : ""
        return "This will permanently delete \(b.total) workspace\(b.total == 1 ? "" : "s")\(split). All chat transcripts and worktrees will be lost."
    }

    struct Folder: Equatable {
        var path: String
        var children: [Child]

        /// The server's own path for each child: a Windows server joins with backslashes.
        struct Child: Equatable, Hashable {
            var name: String
            var path: String
        }

        /// DirectoryPickerModal's `..`: the server resolves it with its own path rules.
        var parentRequest: String { path + "/.." }

        /// `/`, a Windows drive root (`C:\`) or a share root (`\\host\share`): no `..` above it.
        var isRoot: Bool {
            let parts = path.split(whereSeparator: { $0 == "/" || $0 == "\\" })
            if path.hasPrefix("\\\\") { return parts.count == 2 }
            if path.hasPrefix("/") { return parts.isEmpty }
            guard parts.count == 1, let drive = parts.first else { return false }
            return drive.count == 2 && drive.last == ":" && drive.first?.isLetter == true
        }
    }

    /// The web's directory picker (`general.listDirectory`): the folder's resolved path and its
    /// visible subfolders.
    static func listDirectory(_ client: APIClient, path: String) async throws -> Folder {
        let res: JSONValue
        do {
            res = try await client.call("general/listDirectory", ["path": .string(path)])
        } catch APIError.rejected(let message) {
            let missing = message.contains("ENOENT") || message.contains("no such file or directory")
            throw Failure(message: missing ? "Folder doesn't exist." : "Failed to load directory: \(message)")
        }
        guard let data = res["data"], let resolved = data["path"]?.string else { throw APIError.decoding }
        let children = (data["children"]?.array ?? []).compactMap { c -> Folder.Child? in
            guard c["isDirectory"]?.bool == true, let name = c["name"]?.string, !name.hasPrefix("."),
                  let path = c["path"]?.string else { return nil }
            return Folder.Child(name: name, path: path)
        }
        return Folder(path: resolved, children: children.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending })
    }
}

/// The folder picker's state for one server: a folder listed by another server, or a reply that
/// arrives after a newer request or a server switch, never becomes selectable.
@MainActor @Observable final class FolderBrowser {
    private(set) var folder: ProjectManagement.Folder?
    private(set) var loading = false
    private(set) var error: String?
    private var server: String?
    private var ticket = 0

    /// The folder Select may pick: none while a listing loads or after it failed.
    var selectable: String? { loading ? nil : folder?.path }

    /// A different server forgets the previous one's folders and drops its pending reply.
    func use(server: String?) {
        guard server != self.server else { return }
        self.server = server
        ticket += 1
        folder = nil
        error = nil
        loading = false
    }

    func load(_ path: String, client: APIClient?, server: String?) async {
        use(server: server)
        ticket += 1
        let mine = ticket
        guard let client else { folder = nil; error = "Not connected to server"; return }
        loading = true
        do {
            let listed = try await ProjectManagement.listDirectory(client, path: path)
            guard mine == ticket else { return }
            folder = listed
            error = nil
        } catch {
            guard mine == ticket else { return }
            folder = nil
            self.error = error.localizedDescription
        }
        loading = false
    }
}

/// The Add Project clone as it shows, for one clone at a time: a reset (a server switch) forgets
/// the shown clone, and events of a clone that ended or was forgotten never show again.
@MainActor @Observable final class CloneProgress {
    enum Ending: Equatable {
        case failed(String, existingPath: String?)
        /// The user stopped it, or leaving the server did.
        case stopped
    }

    /// Which clone shows: the SSH prompts of an older one are dropped too.
    private(set) var run = 0
    /// The clone's output; `nil` when no clone shows.
    private(set) var output: String?
    private(set) var ending: Ending?
    private var log = ProjectManagement.CloneLog()

    /// The destination that already exists and can be added instead.
    var existingPath: String? {
        if case .failed(_, let path) = ending { path } else { nil }
    }

    func start() -> Int {
        reset()
        output = ""
        return run
    }

    func progress(_ line: String, run: Int) {
        guard run == self.run else { return }
        log.append(line)
        output = log.text
    }

    /// A failed or stopped ending; an added project is the caller's to finish.
    func end(_ outcome: ProjectManagement.CloneOutcome, run: Int) {
        guard run == self.run else { return }
        switch outcome {
        case .added: break
        case .failed(let message, let existing): ending = .failed(message, existingPath: existing)
        case .cancelled: ending = .stopped
        }
    }

    func reset() {
        run += 1
        output = nil
        ending = nil
        log = ProjectManagement.CloneLog()
    }
}
