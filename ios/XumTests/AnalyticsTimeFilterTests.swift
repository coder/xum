import Foundation
import Testing
@testable import Xum

/// The time-filter placeholder semantics ported from sqlTimeFilter.test.ts: the predicate is a
/// `date` column bound or a tautology, substitution replaces every case/whitespace variant, and
/// SQL without a placeholder passes through untouched.
struct AnalyticsTimeFilterTests {
    private func utcDate(_ year: Int, _ month: Int, _ day: Int) -> Date {
        var components = DateComponents()
        components.year = year
        components.month = month
        components.day = day
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar.date(from: components)!
    }

    @Test func predicateIsATautologyWhenNoBoundariesAreSet() {
        #expect(AnalyticsTimeFilter.predicate(from: nil, to: nil) == "TRUE")
    }

    @Test func buildsAFromOnlyPredicate() {
        #expect(AnalyticsTimeFilter.predicate(from: utcDate(2026, 6, 5), to: nil)
            == "(date >= DATE '2026-06-05')")
    }

    @Test func buildsABoundedPredicateWhenBothBoundariesAreSet() {
        #expect(AnalyticsTimeFilter.predicate(from: utcDate(2026, 6, 1), to: utcDate(2026, 6, 11))
            == "(date >= DATE '2026-06-01' AND date <= DATE '2026-06-11')")
    }

    @Test func substitutionReplacesEveryPlaceholderOccurrence() {
        let sql = "SELECT * FROM events WHERE \(AnalyticsTimeFilter.placeholder) AND model IS NOT NULL AND \(AnalyticsTimeFilter.placeholder)"
        #expect(AnalyticsTimeFilter.substitute(sql, "TRUE")
            == "SELECT * FROM events WHERE TRUE AND model IS NOT NULL AND TRUE")
    }

    @Test func substitutionToleratesCasingAndInnerWhitespace() {
        #expect(AnalyticsTimeFilter.substitute("WHERE {{ TIME_FILTER }}", "TRUE") == "WHERE TRUE")
    }

    @Test func anInvalidBoundaryIsDroppedFromThePredicateNotFatal() {
        let broken = Date(timeIntervalSinceReferenceDate: Double.infinity)
        #expect(AnalyticsTimeFilter.predicate(from: nil, to: broken) == "TRUE")
        #expect(AnalyticsTimeFilter.predicate(from: broken, to: nil) == "TRUE")
        #expect(AnalyticsTimeFilter.predicate(from: utcDate(2026, 6, 5), to: broken)
            == "(date >= DATE '2026-06-05')")
    }

    @Test func substitutionLeavesSQLWithoutAPlaceholderUntouched() {
        let sql = "SELECT model FROM events GROUP BY model"
        #expect(AnalyticsTimeFilter.substitute(sql, "TRUE") == sql)
    }
}
