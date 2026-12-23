import Foundation
import Testing
@testable import Xum

private let pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
private let mediaStub = "[base64 omitted: media is delivered to the model as an attachment on this code_execution result]"
private let displayStub = "[base64 omitted: file is shown to the user on this code_execution result; its bytes are never sent to the model]"
private let budgetStub = "[media omitted: aggregate attachment budget for this code_execution call was exceeded; attach fewer or smaller files in one call]"

private func media(_ data: JSONValue, _ mediaType: JSONValue, filename: JSONValue? = nil) -> JSONValue {
    var o: [String: JSONValue] = ["type": "media", "data": data, "mediaType": mediaType]
    if let filename { o["filename"] = filename }
    return .object(o)
}

private func displayFile(_ data: JSONValue, _ mediaType: JSONValue, filename: JSONValue? = nil, size: JSONValue? = nil) -> JSONValue {
    var o: [String: JSONValue] = ["type": "display_file", "data": data, "mediaType": mediaType]
    if let filename { o["filename"] = filename }
    if let size { o["providerOptions"] = ["mux": ["displayOnly": true, "size": size]] }
    return .object(o)
}

private func contentResult(_ value: [JSONValue]) -> JSONValue {
    ["type": "content", "value": .array(value)]
}

private func markdownBase64(_ text: String) -> String {
    Data(text.utf8).base64EncodedString()
}

@Suite("ToolAttachments parsing")
struct ToolAttachmentTests {

    // MARK: parts(output)

    @Test func contentResultSplitsMediaAndDisplayFileParts() {
        let output = contentResult([
            ["type": "text", "text": "[Attachment prepared: report.pdf]"],
            media(.string(pngBase64), "image/png", filename: "shot.png"),
            media(.string("JVBERi0="), "application/pdf", filename: "report.pdf"),
            displayFile(.string(markdownBase64("# Hello")), "text/markdown", filename: "notes.md", size: .number(7)),
        ])
        let parts = ToolAttachments.parts(output)
        #expect(parts == [
            ToolAttachmentPart(kind: .media, data: pngBase64, mediaType: "image/png", filename: "shot.png", sizeBytes: nil),
            ToolAttachmentPart(kind: .media, data: "JVBERi0=", mediaType: "application/pdf", filename: "report.pdf", sizeBytes: nil),
            ToolAttachmentPart(kind: .displayFile, data: markdownBase64("# Hello"), mediaType: "text/markdown", filename: "notes.md", sizeBytes: 7),
        ])
    }

    @Test func malformedAndMissingPartsAreDropped() {
        let output = contentResult([
            media(.null, "image/png"),
            media(.string(pngBase64), .number(3)),
            displayFile(.string(pngBase64), "text/html", filename: .number(7)),
            .string("not an attachment"),
            media(.string(pngBase64), "image/png", filename: .number(7)),
            media(.string(pngBase64), "image/png", filename: ""),
            media(.string(pngBase64), "image/png"),
        ])
        let parts = ToolAttachments.parts(output)
        // Junk filenames only nil out the name (web r24/r25); they never drop the part.
        #expect(parts.count == 4)
        #expect(parts.allSatisfy { $0.filename == nil })
    }

    @Test func nonContentResultsYieldNothing() {
        #expect(ToolAttachments.parts(["success": false, "error": "nope"]).isEmpty)
        #expect(ToolAttachments.parts(nil).isEmpty)
        #expect(ToolAttachments.parts(["type": "text", "text": "plain"]).isEmpty)
    }

    @Test func carriedStubsAreFilteredButBudgetStubStays() {
        let output = contentResult([
            media(.string(mediaStub), "image/png", filename: "a.png"),
            displayFile(.string(displayStub), "text/html", filename: "b.html"),
            media(.string(budgetStub), "image/png", filename: "c.png"),
        ])
        let parts = ToolAttachments.parts(output)
        #expect(parts.map({ $0.filename }) == ["c.png"])
    }

    @Test func codeExecutionCarrierAttachmentsParse() {
        let carrier = ["success": true, "result": "ran", "attachments": .array([
            media(.string(pngBase64), "image/png", filename: "shot.png"),
            displayFile(.string("<h1>hi</h1>"), "text/html", filename: "index.html", size: .number(11)),
        ])] as JSONValue
        let parts = ToolAttachments.parts(carrier)
        #expect(parts.count == 2)
        #expect(parts[0].kind == .media)
        #expect(parts[1].kind == .displayFile)
        #expect(parts[1].sizeBytes == 11)
    }

    @Test func outOfRangeSizeYieldsNoSizeWithoutCrashing() {
        // 1e30 parses as a JSON number but traps Int(Double); malformed persisted
        // metadata must drop the size, not brick the transcript.
        let huge = displayFile(.string("aGk="), "text/html", size: .number(1e30))
        #expect(ToolAttachments.parts(huge).first?.sizeBytes == nil)
    }

    @Test func unpaddedBase64DecodesAndRenders() {
        // MCP results can carry unpadded base64; the web decodes it, so both the
        // inline image and the share bytes must survive it.
        let png = pngBase64.trimmingCharacters(in: CharacterSet(charactersIn: "="))
        #expect(png.count % 4 != 0)
        let cards = ToolAttachments.cards(contentResult([
            media(.string(png), "image/png", filename: "shot.png"),
            media(.string("JVBERi0"), "application/pdf", filename: "report.pdf"),
        ]))
        #expect(cards == [
            .image(dataUrl: "data:image/png;base64,\(pngBase64)", mediaType: "image/png", filename: "shot.png"),
            .downloadOnly(mediaType: "application/pdf", filename: "report.pdf",
                          data: Data(base64Encoded: "JVBERi0=")),
        ])
    }

    @Test func nonArrayCarrierAttachmentsYieldNothing() {
        #expect(ToolAttachments.parts(["success": true, "attachments": "junk"]).isEmpty)
        #expect(ToolAttachments.parts(["success": true, "attachments": ["media": 1]]).isEmpty)
    }

    @Test func displayFileSizeNeedsDisplayOnlyTrueAndNumericSize() {
        let withoutMux = displayFile(.string("aGk="), "text/html") // no providerOptions
        let plain = ["type": "display_file", "data": "aGk=", "mediaType": "text/html", "providerOptions": ["mux": ["size": .number(5)]]] as JSONValue
        let stringSize = displayFile(.string("aGk="), "text/html", size: "5")
        #expect(ToolAttachments.parts(withoutMux).first?.sizeBytes == nil)
        #expect(ToolAttachments.parts(plain).first?.sizeBytes == nil)
        #expect(ToolAttachments.parts(stringSize).first?.sizeBytes == nil)
    }

    // MARK: cards

    @Test func allowedImageBecomesInlineImage() {
        let cards = ToolAttachments.cards(contentResult([media(.string(pngBase64), "image/png", filename: "shot.png")]))
        #expect(cards == [.image(dataUrl: "data:image/png;base64,\(pngBase64)", mediaType: "image/png", filename: "shot.png")])
    }

    @Test func rejectedImageTypesFallBackToDownloadOnly() {
        for mediaType in ["application/pdf", "image/svg+xml"] {
            let cards = ToolAttachments.cards(contentResult([media(.string("JVBERi0="), .string(mediaType))]))
            #expect(cards == [.downloadOnly(mediaType: mediaType, filename: nil, data: Data(base64Encoded: "JVBERi0="))])
        }
    }

    @Test func imageMediaTypeWithParametersIsNeverInline() {
        let cards = ToolAttachments.cards(contentResult([media(.string(pngBase64), "image/png;charset=utf-8")]))
        #expect(cards.first?.isImage != true)
    }

    @Test func invalidBase64MediaHasNoShareData() {
        let cards = ToolAttachments.cards(contentResult([media(.string("not base64!!"), "application/pdf", filename: "x.pdf")]))
        #expect(cards == [.downloadOnly(mediaType: "application/pdf", filename: "x.pdf", data: nil)])
    }

    @Test func base64WithWhitespaceIsInvalid() {
        let cards = ToolAttachments.cards(contentResult([media(.string(pngBase64 + "\n"), "image/png")]))
        #expect(cards.first?.isImage != true)
    }

    @Test func base64AlphabetAfterPaddingIsInvalid() {
        let cards = ToolAttachments.cards(contentResult([media(.string(pngBase64 + "A"), "image/png")]))
        #expect(cards.first?.isImage != true)
    }

    @Test func displayFileDecodesMarkdownPreviewAndCapsIt() {
        let long = String(repeating: "x", count: 50_001)
        let cards = ToolAttachments.cards(contentResult([displayFile(.string(markdownBase64(long)), "text/markdown", filename: "big.md", size: .number(50_001))]))
        guard cards.count == 1, case .displayFile(_, _, _, let preview, _) = cards[0] else { Issue.record("expected displayFile"); return }
        #expect(preview?.content.count == 50_000)
        #expect(preview?.truncated == true)
    }

    @Test func shortMarkdownPreviewIsNotTruncated() {
        let cards = ToolAttachments.cards(contentResult([displayFile(.string(markdownBase64("# Title")), "text/x-markdown")]))
        guard cards.count == 1, case .displayFile(let mediaType, let filename, _, let preview, _) = cards[0] else { Issue.record("expected displayFile"); return }
        #expect(mediaType == "text/x-markdown")
        #expect(filename == nil)
        #expect(preview?.content == "# Title")
        #expect(preview?.truncated == false)
    }

    @Test func nonMarkdownDisplayFileHasNoPreview() {
        let cards = ToolAttachments.cards(contentResult([displayFile(.string(markdownBase64("<h1>hi</h1>")), "text/html", filename: "index.html", size: .number(11))]))
        guard cards.count == 1, case .displayFile(let mediaType, let filename, let size, let preview, let data) = cards[0] else { Issue.record("expected displayFile"); return }
        #expect(filename == "index.html")
        #expect(mediaType == "text/html")
        #expect(size == 11)
        #expect(preview == nil)
        #expect(data == Data("<h1>hi</h1>".utf8))
    }

    @Test func invalidUtf8DisplayFileHasNoPreview() {
        let bad = Data([0xFF, 0xFE]).base64EncodedString()
        let cards = ToolAttachments.cards(contentResult([displayFile(.string(bad), "text/markdown")]))
        guard cards.count == 1, case .displayFile(_, _, _, let preview, _) = cards[0] else { Issue.record("expected displayFile"); return }
        #expect(preview == nil)
    }

    // MARK: helpers

    @Test func normalizeMediaTypeLowercasesTrimsAndDropsParameters() {
        #expect(ToolAttachments.normalizeMediaType(" Image/PNG;charset=utf-8 ") == "image/png")
    }

    // MARK: per-result budget

    @Test func partsPastTheCardCountBudgetCollapseIntoOneOmittedNote() {
        let parts = (0..<30).map { i in media(.string("aGVsbG8="), "image/png", filename: .string("p\(i).png")) }
        let cards = ToolAttachments.cards(contentResult(parts))
        // The list is bounded: exactly the budget's worth of real cards plus one note.
        #expect(cards.count == ToolAttachments.maxAttachmentCards + 1)
        #expect(cards[0] == .image(dataUrl: "data:image/png;base64,aGVsbG8=", mediaType: "image/png", filename: "p0.png"))
        #expect(cards[ToolAttachments.maxAttachmentCards - 1].isImage)
        guard case .omitted(let count) = cards.last else { Issue.record("expected omitted note"); return }
        #expect(count == 30 - ToolAttachments.maxAttachmentCards)
    }

    @Test func partsPastTheByteBudgetCollapseIntoOneOmittedNote() {
        // Each payload sits under the per-part limit but two plus a third exceed the
        // 32 MiB total budget; the third must not be scanned, decoded or copied.
        let big = String(repeating: "a", count: 15_000_000)
        let cards = ToolAttachments.cards(contentResult([
            media(.string(big), "application/octet-stream", filename: .string("first.bin")),
            media(.string(big), "application/octet-stream", filename: .string("second.bin")),
            media(.string(big), "application/octet-stream", filename: .string("third.bin")),
        ]))
        guard cards.count == 3 else { Issue.record("expected two cards plus the note"); return }
        for i in 0...1 {
            guard case .downloadOnly(_, let filename, let data) = cards[i] else { Issue.record("expected downloadOnly"); return }
            #expect(filename == ["first.bin", "second.bin"][i])
            #expect(data?.count == 15_000_000 / 4 * 3)
        }
        guard case .omitted(let count) = cards[2] else { Issue.record("expected omitted note"); return }
        #expect(count == 1)
    }

    @Test func aSinglePartOverTheWholeByteBudgetGetsNoCardWithBytes() {
        let tooBig = String(repeating: "a", count: ToolAttachments.maxTotalBase64Chars + 1)
        let cards = ToolAttachments.cards(contentResult([media(.string(tooBig), "application/octet-stream")]))
        #expect(cards.count == 1)
        guard case .omitted(let count) = cards[0] else { Issue.record("expected omitted note"); return }
        #expect(count == 1)
    }

    @Test func anOversizedMediaTypeDropsThePart() {
        let huge = String(repeating: "a", count: ToolAttachments.maxMediaTypeChars + 1)
        let cards = ToolAttachments.cards(contentResult([
            media(.string(pngBase64), .string(huge), filename: .string("ok.png")),
        ]))
        #expect(cards.isEmpty)
    }

    @Test func anOversizedFilenameIsIgnoredButTheCardStays() {
        let huge = String(repeating: "n", count: ToolAttachments.maxFilenameChars + 1)
        let cards = ToolAttachments.cards(contentResult([
            media(.string(pngBase64), "image/png", filename: .string(huge)),
        ]))
        #expect(cards == [.image(dataUrl: "data:image/png;base64,\(pngBase64)", mediaType: "image/png", filename: nil)])
    }

    @Test func metadataAtTheLimitStillRenders() {
        let maxType = String(repeating: "a", count: ToolAttachments.maxMediaTypeChars)
        let maxName = String(repeating: "n", count: ToolAttachments.maxFilenameChars)
        let cards = ToolAttachments.cards(contentResult([
            media(.string("aGVsbG8="), .string(maxType), filename: .string(maxName)),
        ]))
        #expect(cards == [.downloadOnly(mediaType: maxType, filename: maxName, data: Data("hello".utf8))])
    }

    @Test func tenThousandTinyPartsGiveTheBudgetPlusTheExactOmittedCount() {
        let parts = (0..<10_000).map { i in media(.string("aGVsbG8="), "image/png", filename: .string("p\(i).png")) }
        let cards = ToolAttachments.cards(contentResult(parts))
        #expect(cards.count == ToolAttachments.maxAttachmentCards + 1)
        guard case .omitted(let count) = cards.last else { Issue.record("expected omitted note"); return }
        #expect(count == 10_000 - ToolAttachments.maxAttachmentCards)
        #expect(cards[0] == .image(dataUrl: "data:image/png;base64,aGVsbG8=", mediaType: "image/png", filename: "p0.png"))
    }

    @Test func nonAttachmentRowsBeyondTheCapAreNotCounted() {
        var parts = (0..<ToolAttachments.maxAttachmentCards).map { i in media(.string("aGVsbG8="), "image/png", filename: .string("p\(i).png")) }
        parts.append(["type": "text", "text": "[Attachment prepared: tail.txt]"])
        let cards = ToolAttachments.cards(contentResult(parts))
        #expect(cards.count == ToolAttachments.maxAttachmentCards)
        #expect(cards.last?.isImage == true)
    }
}