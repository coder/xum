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
        let fold = ChatTopBarFolding.fold(forRoom: nil, hasMenu: true, hasBell: true)
        #expect(fold.showsBell)
        #expect(fold.showsInfo)
        #expect(fold.showsTitle)
    }

    /// A side chat has neither the bell nor the ⋯ menu, so the info button is the bar's trailing
    /// anchor: it never collapses, and only the title gives way.
    @Test func aSideChatKeepsItsInfoButtonWhenTheRoomShrinks() {
        let fold = ChatTopBarFolding.fold(forRoom: 213, hasMenu: false, hasBell: false)
        #expect(fold.showsInfo)
        #expect(fold.showsTitle)
        // The info button is the bar's last control: the title gives way first.
        let narrow = ChatTopBarFolding.fold(forRoom: 190, hasMenu: false, hasBell: false)
        #expect(narrow.showsInfo)
        #expect(!narrow.showsTitle)
        let tightest = ChatTopBarFolding.fold(forRoom: 120, hasMenu: false, hasBell: false)
        #expect(tightest.showsInfo)
        #expect(!tightest.showsTitle)
    }

    /// A sub-agent child chat has the ⋯ menu but no bell: the info collapses first, before the menu.
    @Test func aChildChatCollapsesItsInfoBeforeItsMenu() {
        let fold = ChatTopBarFolding.fold(forRoom: 213, hasMenu: true, hasBell: false)
        #expect(fold.showsInfo)
        #expect(fold.showsTitle)
        let folded = ChatTopBarFolding.fold(forRoom: 190, hasMenu: true, hasBell: false)
        #expect(!folded.showsInfo)
        #expect(folded.showsTitle)
    }
}