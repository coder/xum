import Foundation
import Testing
@testable import Xum

/// The date-range presets and their boundaries mirror src/browser/features/Analytics/dateRange.ts:
/// a calendar date in the selected zone becomes a UTC-midnight `from`, `to` stays open, and the
/// month preset always uses UTC calendar bounds (AI Gateway budgets run on the UTC month).
struct AnalyticsDateRangeTests {
    /// 2026-12-12T15:30:00Z.
    private let now = Date(timeIntervalSince1970: 1_797_094_200)

    private func utcDate(_ s: String) -> Date {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd'T'HH:mm:ssXXX"
        f.timeZone = TimeZone(identifier: "UTC")
        return f.date(from: s)!
    }

    @Test func presetBoundariesFollowTheZoneCalendarDay() {
        let range = AnalyticsDateRange.compute(.days7, timeZone: "UTC", now: now)
        #expect(range.from == utcDate("2026-12-06T00:00:00Z"))
        #expect(range.to == nil)
        #expect(range.granularity == .day)
        #expect(range.filterTimeZone == "UTC")
    }

    @Test func theZonePicksTheCalendarDayNotTheUTCOne() {
        // 15:30Z is still Dec 12 in Los Angeles but already Dec 13 in Tokyo.
        let la = AnalyticsDateRange.compute(.days7, timeZone: "America/Los_Angeles", now: now)
        #expect(la.from == utcDate("2026-12-06T00:00:00Z"))
        #expect(la.filterTimeZone == "America/Los_Angeles")

        let tokyo = AnalyticsDateRange.compute(.days7, timeZone: "Asia/Tokyo", now: now)
        #expect(tokyo.from == utcDate("2026-12-07T00:00:00Z"))
    }

    @Test func eachPresetCarriesItsOwnGranularity() {
        #expect(AnalyticsDateRange.compute(.days30, timeZone: "UTC", now: now).from == utcDate("2026-11-13T00:00:00Z"))
        #expect(AnalyticsDateRange.compute(.days30, timeZone: "UTC", now: now).granularity == .day)

        let ninety = AnalyticsDateRange.compute(.days90, timeZone: "UTC", now: now)
        #expect(ninety.from == utcDate("2026-09-14T00:00:00Z"))
        #expect(ninety.granularity == .week)

        #expect(AnalyticsDateRange.compute(.all, timeZone: "UTC", now: now).from == nil)
        #expect(AnalyticsDateRange.compute(.all, timeZone: "UTC", now: now).granularity == .week)
    }

    @Test func theMonthPresetAlwaysUsesUTCBounds() {
        let range = AnalyticsDateRange.compute(.monthUTC, timeZone: "Asia/Tokyo", now: now)
        #expect(range.from == utcDate("2026-12-01T00:00:00Z"))
        #expect(range.to == nil)
        #expect(range.granularity == .day)
        #expect(range.filterTimeZone == "UTC")
    }

    /// A persisted value the build does not know self-heals to the 30d shape (dateRange.ts).
    @Test func anUnknownPersistedRangeDecodesTo30Days() {
        #expect(AnalyticsTimeRange.decodePersisted("7d") == .days7)
        #expect(AnalyticsTimeRange.decodePersisted("month-utc") == .monthUTC)
        #expect(AnalyticsTimeRange.decodePersisted("fortnight") == .days30)
        #expect(AnalyticsTimeRange.decodePersisted(nil) == .days30)
    }
}