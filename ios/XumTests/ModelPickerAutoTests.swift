import SwiftUI
import Testing
import UIKit
@testable import Xum

/// Issue #8410: with the auto model routing experiment on, the picker offered no Auto entry, so a
/// concrete model pick could never be undone. As the web (ModelSelector), Auto is pinned above the
/// models while the experiment is on and absent while it is off.
@MainActor
struct ModelPickerAutoTests {
    private let catalog = ["anthropic:claude-opus-5-5", "openai:gpt-6-luna"]

    private func views<T: UIView>(_ type: T.Type, in view: UIView) -> [T] {
        ((view as? T).map { [$0] } ?? []) + view.subviews.flatMap { views(type, in: $0) }
    }

    @discardableResult
    private func picker(autoRouting: Bool, autoActive: Bool = false, picked: (() -> Void)? = nil) throws -> UIWindow {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 340, height: 480)
        window.rootViewController = UIHostingController(
            rootView: ModelPicker(modelId: .constant("anthropic:claude-opus-5-5"), thinking: .constant(.medium),
                                  catalog: catalog, defaultModel: "anthropic:claude-opus-5-5",
                                  autoRouting: autoRouting, autoActive: autoActive,
                                  onPickAuto: picked))
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        return window
    }

    @Test func thePickerOffersAutoWhileTheExperimentIsOn() throws {
        let window = try picker(autoRouting: true)
        #expect(!views(UIView.self, in: window).filter { $0.accessibilityIdentifier == "model-picker-auto" }.isEmpty,
                "the Auto row is pinned above the models")
    }

    @Test func thePickerOffersNoAutoWhileTheExperimentIsOff() throws {
        let window = try picker(autoRouting: false)
        #expect(views(UIView.self, in: window).allSatisfy { $0.accessibilityIdentifier != "model-picker-auto" })
    }

    @Test func pickingAutoReportsItAndMarksTheRowSelected() throws {
        var picked = false
        let window = try picker(autoRouting: true, autoActive: true) { picked = true }
        let row = try #require(views(UIView.self, in: window).first { $0.accessibilityIdentifier == "model-picker-auto" })
        row.gestureRecognizers?.first { $0 is UITapGestureRecognizer }?.touchesBegan([], with: UIEvent())
        #expect(picked, "tapping the row reports the Auto pick")
        #expect(row.accessibilityTraits.contains(.selected), "the active row is marked selected")
    }
}