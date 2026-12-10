import Foundation

nonisolated extension DemoState {
    static let home = "/home/demo"
    /// A folder on the demo server that is not a project yet, and not a git repository.
    static let sketches = "/home/demo/src/sketches"

    static func expand(_ path: String) -> String {
        var p = path.trimmingCharacters(in: .whitespacesAndNewlines)
        if p == "~" || p.hasPrefix("~/") { p = home + p.dropFirst() }
        // As path.resolve: the picker asks for a parent as `<folder>/..`.
        if p.hasPrefix("/") { p = (p as NSString).standardizingPath }
        while p.count > 1, p.hasSuffix("/") { p.removeLast() }
        return p
    }

    /// `general.listDirectory`'s children: every folder below `path` and their parents.
    func subfolders(_ path: String) -> [String] {
        let prefix = path == "/" ? "/" : path + "/"
        return Set(folders.compactMap { f -> String? in
            guard f.hasPrefix(prefix) else { return nil }
            return f.dropFirst(prefix.count).split(separator: "/").first.map(String.init)
        }).sorted()
    }

    func isFolder(_ path: String) -> Bool { path == "/" || folders.contains { $0 == path || $0.hasPrefix(path + "/") } }

    func blockers(_ path: String) -> (active: Int, archived: Int) {
        let mine = workspaces.filter { $0["projectPath"]?.string == path && $0["kind"]?.string != "scratch" }
        let archived = mine.filter(Self.isArchived).count
        return (mine.count - archived, archived)
    }
}

/// Adding, cloning, git-initializing and removing projects, on a made-up folder tree.
extension DemoServer {
    func projectsReply(_ procedure: String, _ body: JSONValue?) -> Reply? {
        switch procedure {
        case "projects/create": return createProject(body)
        case "projects/remove": return removeProject(body)
        case "projects/getRemovalBlockers":
            guard let path = body?["projectPath"]?.string else { return .badRequest }
            let b = state.blockers(path)
            return .ok(["activeCount": .number(Double(b.active)), "archivedCount": .number(Double(b.archived))])
        case "projects/gitInit":
            guard let path = body?["projectPath"]?.string else { return .badRequest }
            guard state.nonGit.remove(path) != nil else { return .failure("Directory is already a git repository") }
            return .success()
        case "projects/listBranches":
            guard let path = body?["projectPath"]?.string, state.nonGit.contains(path) else { return nil }
            return .ok(["branches": [], "recommendedTrunk": .null])
        case "general/listDirectory":
            let path = DemoState.expand(body?["path"]?.string ?? "~")
            guard state.isFolder(path) else { return .failure(.string("ENOENT: no such file or directory, scandir '\(path)'")) }
            let children = state.subfolders(path).map { name -> JSONValue in
                ["name": .string(name), "path": .string(path == "/" ? "/\(name)" : "\(path)/\(name)"), "isDirectory": true]
            }
            return .success(["path": .string(path), "name": .string(path.split(separator: "/").last.map(String.init) ?? "/"),
                             "children": .array(children)])
        default: return nil
        }
    }

    /// projectService.create: a missing folder is made, and `initGit` makes it a repository.
    private func createProject(_ body: JSONValue?) -> Reply {
        guard let raw = body?["projectPath"]?.string else { return .badRequest }
        var path = DemoState.expand(raw)
        guard !path.isEmpty else { return .failure("Project path cannot be empty") }
        // A bare name goes in the default project folder, as on the server.
        if !path.hasPrefix("/") { path = DemoState.expand(state.reads["projects/getDefaultProjectDir"]?.string ?? "~/src") + "/" + path }
        let initGit = body?["initGit"]?.bool == true
        let exists = state.isFolder(path)
        if initGit && exists { return .failure("Directory already exists and is not empty") }
        if state.projects.contains(where: { $0.path == path }) { return .failure("Project already exists") }
        if !exists {
            state.folders.insert(path)
            if !initGit { state.nonGit.insert(path) }
        }
        state.projects.append(DemoProject(path: path, config: [:]))
        return .success(["normalizedPath": .string(path), "projectConfig": [:]])
    }

    /// projectService.remove: refused while workspaces remain unless forced, which deletes them.
    private func removeProject(_ body: JSONValue?) -> Reply {
        guard let path = body?["projectPath"]?.string else { return .badRequest }
        guard state.projects.contains(where: { $0.path == path }) else { return .failure(["type": "project_not_found"]) }
        let b = state.blockers(path)
        if b.active + b.archived > 0 {
            guard body?["force"]?.bool == true else {
                return .failure(["type": "workspace_blockers", "activeCount": .number(Double(b.active)), "archivedCount": .number(Double(b.archived))])
            }
            for w in state.workspaces where w["projectPath"]?.string == path { _ = remove(w["id"]?.string) }
        }
        state.projects.removeAll { $0.path == path }
        return .success(["removedCreationDrafts": []])
    }

    /// `projects.clone`: git's progress lines, then the new project, paced like a turn.
    func clone(_ body: JSONValue?) -> AsyncThrowingStream<Data, Error> {
        let name = ProjectManagement.repoName(body?["repoUrl"]?.string ?? "")
        let parent = DemoState.expand(body?["cloneParentDir"]?.string ?? state.reads["projects/getDefaultProjectDir"]?.string ?? "~/src")
        let path = ProjectManagement.destination(parentDir: parent, repoName: name)
        var events: [JSONValue] = []
        if name.isEmpty {
            events = [["type": "error", "code": "clone_failed", "error": "Could not determine the repository name"]]
        } else if state.isFolder(path) {
            events = [["type": "error", "code": "destination_exists", "error": .string("Destination already exists: \(path)"), "normalizedPath": .string(path)]]
        } else {
            state.folders.insert(path)
            state.projects.append(DemoProject(path: path, config: [:]))
            events = [["type": "progress", "line": .string("Cloning into '\(name)'...\n")]]
                + [12, 47, 100].map { ["type": "progress", "line": .string("Receiving objects: \(String(format: "%3d", $0))% (\($0 * 3)/300)\r")] }
                + [["type": "progress", "line": "\nResolving deltas: 100% (84/84), done.\n"],
                   ["type": "success", "normalizedPath": .string(path), "projectConfig": [:]]]
        }
        let (stream, c) = AsyncThrowingStream<Data, Error>.makeStream()
        let step = pace.step
        let task = Task {
            for event in events {
                try? await Task.sleep(for: step)
                if Task.isCancelled { break }
                c.yield(Self.frame(event))
            }
            c.finish()
        }
        c.onTermination = { _ in task.cancel() }
        return stream
    }
}
