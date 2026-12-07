import SwiftUI
import Testing
import UIKit
@testable import Xum

/// Issue #8284: the checkmark took width from a picked row, so its description wrapped anew.
@MainActor
struct QuestionOptionLabelTests {
    private let detail = "Replace whatsNew on builds 6279 and 754 with a clean public beta welcome note explaining Demo Mode and connecting a server."

    private func height(selected: Bool, multi: Bool, width: CGFloat) -> CGFloat {
        let row = QuestionOptionLabel(title: "Replace with public welcome", detail: detail, recommended: false, selected: selected, multiSelect: multi)
        return UIHostingController(rootView: row).sizeThatFits(in: CGSize(width: width, height: .infinity)).height
    }

    @Test(arguments: [false, true])
    func pickingARowNeverRewrapsItsText(multi: Bool) {
        let changed = stride(from: CGFloat(260), through: 520, by: 2).filter {
            height(selected: false, multi: multi, width: $0) != height(selected: true, multi: multi, width: $0)
        }
        #expect(changed.isEmpty)
    }
}
