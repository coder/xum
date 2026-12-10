import Foundation
import Testing
@testable import Xum

/// CSV and JSON-table artifacts as tables (the web's csv.test.ts and jsonData.test.ts cases).
struct ArtifactTableTests {
    @Test func csvKeepsQuotedDelimitersNewlinesAndEscapedQuotes() throws {
        let t = try #require(ArtifactTable.delimited("\u{FEFF}name,note\r\n\"Doe, J\",\"said \"\"hi\"\"\nthen left\"\r\nx\n", path: "a.csv"))
        #expect(t.columns == ["name", "note"])
        #expect(t.rows == [["Doe, J", "said \"hi\"\nthen left"], ["x"]])
        #expect(t.totalRows == 2)
        // A ragged row is padded to the table's width.
        #expect(t.markdown.rows[1] == ["x", ""])
    }

    @Test func tsvSplitsOnTabsAndAnEmptyFileHasNoTable() {
        #expect(ArtifactTable.delimited("a\tb\n1\t2", path: "x.TSV")?.rows == [["1", "2"]])
        #expect(ArtifactTable.delimited("", path: "x.csv") == nil)
    }

    @Test func csvCountsRowsAndColumnsPastTheCaps() throws {
        let wide = (0..<250).map(String.init).joined(separator: ",")
        let text = ([wide] + (0..<1200).map { "\($0)" }).joined(separator: "\n")
        let t = try #require(ArtifactTable.delimited(text, path: "a.csv"))
        #expect(t.rows.count == ArtifactTable.maxRows)
        #expect(t.totalRows == 1200)
        #expect(t.columns.count == ArtifactTable.maxColumns)
        #expect(t.totalColumns == 250)
    }

    @Test func jsonTableDerivesColumnsInTheFilesKeyOrder() throws {
        let t = try #require(ArtifactTable.json(#"{"$xum":"table","rows":[{"zeta":1,"alpha":true},{"alpha":null,"mid":{"a":[1]},"zeta":1.5}]}"#))
        #expect(t.columns == ["zeta", "alpha", "mid"])
        #expect(t.rows == [["1", "true", ""], ["1.5", "", #"{"a":[1]}"#]])
    }

    @Test func jsonTableTakesGivenColumnsAndArrayRows() throws {
        let t = try #require(ArtifactTable.json(#"{"$xum":"table","columns":["a","b"],"rows":[["x","y","z"]]}"#))
        #expect(t.columns == ["a", "b"])
        #expect(t.rows == [["x", "y", "z"]])
        #expect(t.totalColumns == 3)
        #expect(ArtifactTable.json(#"{"$xum":"table","rows":[[1,2]]}"#)?.columns == ["1", "2"])
        #expect(ArtifactTable.json(#"{"rows":[[1]]}"#) == nil)
        #expect(ArtifactTable.json(#"{"$xum":"table","rows":[1]}"#) == nil)
    }
}
