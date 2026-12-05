import ImageIO
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import Xum

private let image = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).image { ctx in
    UIColor.red.setFill()
    ctx.fill(CGRect(x: 0, y: 0, width: 4, height: 4))
}

private func provider(_ items: [(UTType, Data)]) -> NSItemProvider {
    let p = NSItemProvider()
    for (type, data) in items {
        p.registerDataRepresentation(for: type) { done in done(data, nil); return nil }
    }
    return p
}

/// What a paste of the item hands the composer: the item's image, imported as the field does.
private func load(_ provider: NSItemProvider) async -> PastedImage? {
    await withCheckedContinuation { done in
        _ = provider.loadTransferable(type: PastedImage.self) { done.resume(returning: try? $0.get()) }
    }
}

private func tiff() -> Data {
    let out = NSMutableData()
    let dest = CGImageDestinationCreateWithData(out, UTType.tiff.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, image.cgImage!, nil)
    CGImageDestinationFinalize(dest)
    return out as Data
}

struct PastedImageTests {
    @Test func aScreenshotPastesAsItsLosslessCopy() async {
        let png = image.pngData()!, jpeg = image.jpegData(compressionQuality: 0.8)!
        #expect(await load(provider([(.jpeg, jpeg), (.png, png)])) == PastedImage(data: png, type: .png))
        #expect(await load(provider([(.jpeg, jpeg)])) == PastedImage(data: jpeg, type: .jpeg))
    }

    @Test func anImageOfAnotherFormatKeepsItsFormat() async {
        let data = tiff()
        #expect(await load(provider([(.tiff, data)])) == PastedImage(data: data, type: .tiff))
    }

    @Test func textIsNoImage() async {
        #expect(await load(provider([(.utf8PlainText, Data("hello".utf8))])) == nil)
    }

    @Test func eachPastedImageBecomesAFileOfItsType() {
        let one = PastedImage.files([PastedImage(data: Data([1]), type: .png)])
        #expect(one.map(\.filename) == ["image.png"])
        let two = PastedImage.files([PastedImage(data: Data([1]), type: .png), PastedImage(data: Data([2]), type: .jpeg)])
        #expect(two.map(\.filename) == ["image-1.png", "image-2.jpeg"])
        #expect(two.map(\.mediaType) == ["image/png", "image/jpeg"])
        #expect(two.map(\.data) == [Data([1]), Data([2])])
    }
}
