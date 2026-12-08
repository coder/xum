import Foundation
import Testing
import UIKit
@testable import Xum

struct ToolHeadlineTests {
    private func call(_ name: String, _ input: JSONValue) -> ToolCall {
        ToolCall(id: UUID().uuidString, name: name, input: input, output: nil, state: .done,
                 startedAt: Date(timeIntervalSince1970: 0), endedAt: Date(timeIntervalSince1970: 5))
    }

    private let fallbackIcon = ToolMeta.icon("mcp_linear_search")

    @Test func memoryRowShowsTheCommandAndPathNotTheFirstArgument() {
        let edit = call("memory", ["command": "str_replace", "path": "/memories/project/a.md", "old_str": "x", "new_str": "y"])
        #expect(ToolMeta.summary(edit) == "str_replace /memories/project/a.md")
        let rename = call("memory", ["command": "rename", "old_path": "/memories/a.md", "new_path": "/memories/b.md"])
        #expect(ToolMeta.summary(rename) == "rename /memories/a.md → /memories/b.md")
        #expect(ToolMeta.accessibilityLabel(edit).contains("/memories/project/a.md"))
    }

    @Test func artifactRowShowsThePathAndATitleOnlyWhenItAddsSomething() {
        let titled = call("artifact", ["path": "out/report.html", "kind": "html", "title": "Weekly status"])
        #expect(ToolMeta.summary(titled) == "out/report.html · Weekly status")
        let sameName = call("artifact", ["path": "out/report.html", "kind": "html", "title": "report.html"])
        #expect(ToolMeta.summary(sameName) == "out/report.html")
        #expect(ToolMeta.accessibilityLabel(titled).contains("out/report.html"))
    }

    @Test func artifactListNamesTheShelfOnlyWhenItListsTheShelf() {
        let shelf = ToolMeta.summary(call("artifact_list", ["scope": "shelf"]))
        let workspace = ToolMeta.summary(call("artifact_list", [:]))
        #expect(shelf != workspace)
        #expect(workspace != "artifact_list")
        #expect(ToolMeta.summary(call("artifact_list", ["scope": "workspace"])) == workspace)
    }

    @Test func artifactAndMemoryRowsGetTheirOwnIcons() {
        let icons = ["memory", "artifact", "artifact_list", "artifact_read"].map(ToolMeta.icon)
        #expect(!icons.contains(fallbackIcon))
        #expect(!icons.contains(ToolMeta.icon("file_edit_replace_string")))
        #expect(ToolMeta.icon("memory") != ToolMeta.icon("artifact"))
    }

    @Test func unknownAndMcpToolsKeepTheFallback() {
        let mcp = call("mcp_linear_search", ["query": "flaky test", "limit": "5"])
        #expect(ToolMeta.summary(mcp) == "5")
        #expect(ToolMeta.accessibilityLabel(mcp).hasPrefix("mcp_linear_search, "))
        #expect(ToolMeta.icon("mcp_linear_search") == ToolMeta.icon("some_new_tool"))
    }

    @Test func everyMappedIconIsARealSymbol() {
        for (name, symbol) in ToolHeadline.icons {
            #expect(UIImage(systemName: symbol) != nil, "\(name): \(symbol)")
        }
    }
}
