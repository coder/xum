import Foundation
import Testing
import WebKit
@testable import Xum

/// The ellipsis menu's Full Screen keeps one WKWebView per artifact page: the inline preview's
/// host and the full-screen cover's host are separate SwiftUI representables, but the holder
/// re-adopts the same view, so expanding and returning never reload the page (the page keeps
/// its state, scroll, sandbox rules and bridge across the move).
@MainActor
struct ArtifactFullScreenTests {
    private final class Delegate: NSObject, WKNavigationDelegate {}

    @Test func theHolderReadoptsTheSamePageWithoutRebuildingIt() {
        var builds = 0
        let box = ArtifactWebViewBox()
        let first = box.acquire {
            builds += 1
            return SandboxedWebView.load("<!doctype html><p>hi</p>", delegate: Delegate())
        }
        #expect(builds == 1)

        // The cover's host adopts the very view the inline host held.
        let second = box.acquire {
            builds += 1
            return SandboxedWebView.load("<!doctype html><p>hi</p>", delegate: Delegate())
        }
        #expect(second === first)
        #expect(builds == 1)

        // A third host (back inline) still gets the same view, detached from the cover.
        let third = box.acquire {
            builds += 1
            return SandboxedWebView.load("<!doctype html><p>hi</p>", delegate: Delegate())
        }
        #expect(third === first)
        #expect(builds == 1)
        #expect(third.superview == nil)
    }

    @Test func eachArtifactGetsItsOwnHolder() {
        let a = ArtifactWebViewBox()
        let b = ArtifactWebViewBox()
        let aView = a.acquire { SandboxedWebView.load("<!doctype html><p>a</p>", delegate: Delegate()) }
        let bView = b.acquire { SandboxedWebView.load("<!doctype html><p>b</p>", delegate: Delegate()) }
        #expect(aView !== bView)
    }
}
