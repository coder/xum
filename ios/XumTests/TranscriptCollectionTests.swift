import SwiftUI
import Testing
import UIKit
@testable import Xum

/// The heights rows laid out at, by row ID.
@MainActor
private final class LaidOutHeights {
    var byID: [String: CGFloat] = [:]
}

/// The real transcript collection view in a window of the iPhone Duo cover display's size,
/// where the gap was reported.
@MainActor
private final class HostedTranscript {
    let controller = TranscriptViewController()
    let laidOut = LaidOutHeights()
    private let window: UIWindow

    init(texts: [String]) {
        // SwiftUI updates hosted cells only in a window of a connected scene.
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 466, height: 678)
        let laidOut = laidOut
        controller.content = { id in
            AnyView(AssistantTextView(text: texts[Int(id)!])
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { laidOut.byID[id] = $0 })
        }
        controller.bottomSafeArea = 105
        window.rootViewController = controller
        window.isHidden = false
        controller.apply(texts.indices.map { TranscriptRow(id: "\($0)", value: texts[$0]) })
    }

    func cellHeight(_ row: Int) -> CGFloat? {
        (controller.view as? UICollectionView)?.layoutAttributesForItem(at: IndexPath(item: row, section: 0))?.frame.height
    }

    func close() { window.isHidden = true }
}

@MainActor
struct TranscriptCollectionTests {
    /// Sized to its ideal height and then offered that height, this markdown laid out about 40 pt
    /// shorter: the band under a finished chat's last reply on the cover display.
    @Test func aRowFillsTheHeightItsCellIsSizedTo() async throws {
        let reply = """
        - `signingCertificate`: `Apple Distribution: JANE APPLESEED EXAMPLE (TEAM123456)`
        - `provisioningProfiles`: `{ "com.coder.xum.ios": "Xum iOS App Store" }`
        - `uploadSymbols`: `true`, `stripSwiftSymbols`: `true`

        Other than those, an **App Manager** key + your existing local certs/profiles is everything needed to publish new versions headlessly without signing into Xcode again.
        """
        let host = HostedTranscript(texts: [reply])
        defer { host.close() }
        try await Task.sleep(for: .seconds(0.6))
        let cell = try #require(host.cellHeight(0))
        let laidOut = try #require(host.laidOut.byID["0"])
        #expect(abs(cell - laidOut) < 0.5, "cell \(cell) pt, row laid out at \(laidOut) pt")
    }
}
