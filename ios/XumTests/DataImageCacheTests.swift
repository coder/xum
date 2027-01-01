import Foundation
import Testing
import UIKit
@testable import Xum

@MainActor
struct DataImageCacheTests {
    /// A 16x16 24-bit BMP whose bottom row (the first pixels in the file) has `bottom` color.
    private func bmp(bottom: UInt8) -> FilePart {
        let w = 16, h = 16, row = w * 3
        var d = Data("BM".utf8)
        func le32(_ v: Int) { withUnsafeBytes(of: UInt32(v).littleEndian) { d.append(contentsOf: $0) } }
        func le16(_ v: Int) { withUnsafeBytes(of: UInt16(v).littleEndian) { d.append(contentsOf: $0) } }
        le32(54 + row * h); le32(0); le32(54)
        le32(40); le32(w); le32(h); le16(1); le16(24); le32(0); le32(row * h); le32(2835); le32(2835); le32(0); le32(0)
        for y in 0..<h { d.append(contentsOf: [UInt8](repeating: y == 0 ? bottom : 0x80, count: row)) }
        return FilePart(url: "data:image/bmp;base64," + d.base64EncodedString(), mediaType: "image/bmp", filename: nil)
    }

    /// Two images of the same length and the same tail are still two images.
    @Test func imagesThatShareLengthAndTailDecodeApart() async throws {
        let red = bmp(bottom: 0x00), white = bmp(bottom: 0xFF)
        #expect(red.url.count == white.url.count && red.url.suffix(64) == white.url.suffix(64) && red.url != white.url)
        let a = try #require(await DataImageCache.image(red.url, maxPixel: 16))
        let b = try #require(await DataImageCache.image(white.url, maxPixel: 16))
        #expect(a.pngData() != b.pngData())
    }
}
