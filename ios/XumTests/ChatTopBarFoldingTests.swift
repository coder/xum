import Testing
@testable import Xum

/// The room the system leaves the chat bar decides what fits (issue #8568): on the folded Duo
/// cover each Live Activity widens the status cluster, and the measured rooms are about 266 pt
/// with none, 213 pt with one, and about 190 pt with two plus location.
struct ChatTopBarFoldingTests {
    @Test func fullRoomKeepsEveryControl() {
        let fold = ChatTopBarFolding.fold(forRoom: 266)
        #expect(fold.showsBell)
        #expect(fold.showsInfo)
        #expect(fold.showsTitle)
    }

    @Test func oneLiveActivityCollapsesTheBellFirst() {
        let fold = ChatTopBarFolding.fold(forRoom: 213)
        #expect(!fold.showsBell)
        #expect(fold.showsInfo)
        #expect(fold.showsTitle)
    }

    @Test func twoLiveActivitiesCollapseTheInfoToo() {
        let fold = ChatTopBarFolding.fold(forRoom: 190)
        #expect(!fold.showsBell)
        #expect(!fold.showsInfo)
        #expect(fold.showsTitle)
    }

    @Test func aBarTooNarrowForTheMenuAloneHidesTheTitle() {
        let fold = ChatTopBarFolding.fold(forRoom: 120)
        #expect(!fold.showsBell)
        #expect(!fold.showsInfo)
        #expect(!fold.showsTitle)
    }

    @Test func anUnmeasuredBarShowsEverything() {
        let fold = ChatTopBarFolding.fold(forRoom: nil)
        #expect(fold.showsBell)
        #expect(fold.showsInfo)
        #expect(fold.showsTitle)
    }
}