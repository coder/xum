import Foundation
import Testing
@testable import Xum

/// The formatting helpers with real branching, mirroring
/// src/browser/features/Analytics/analyticsUtils.ts and TimingChart.tsx. Money and compact numbers
/// pin en-US exactly like the web's Intl constructors.
struct AnalyticsFormatTests {
    @Test func usdFormatsTwoFractionDigitsAndAbsorbsNonFinite() {
        #expect(AnalyticsFormat.usd(1234.5) == "$1,234.50")
        #expect(AnalyticsFormat.usd(0.5) == "$0.50")
        #expect(AnalyticsFormat.usd(1_000_000) == "$1,000,000.00")
        #expect(AnalyticsFormat.usd(.nan) == "$0.00")
        #expect(AnalyticsFormat.usd(.infinity) == "$0.00")
    }

    /// Below $1 the tick keeps two digits past the first non-zero one (analyticsUtils.ts:110-124).
    @Test func subDollarAxisTicksKeepPrecisionPastTheFirstNonZero() {
        #expect(AnalyticsFormat.usdAxisTick(1500) == "$1,500.00")
        #expect(AnalyticsFormat.usdAxisTick(0) == "$0.00")
        // minimumFractionDigits 2 does not pad to the full digit count (verified against the
        // web's Intl formatter: $0.005, not $0.00500).
        #expect(AnalyticsFormat.usdAxisTick(0.005) == "$0.005")
        #expect(AnalyticsFormat.usdAxisTick(0.000001234) == "$0.00000123")
    }

    @Test func simultaneousAxisTicksKeepTheirOwnPrecision() async {
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<32 {
                group.addTask { #expect(AnalyticsFormat.usdAxisTick(0.123456) == "$0.123") }
                group.addTask { #expect(AnalyticsFormat.usdAxisTick(0.000001234) == "$0.00000123") }
            }
        }
    }

    /// Ratios <= 1 are fractions; larger values are assumed already percents.
    @Test func percentHeuristicMatchesTheWeb() {
        #expect(AnalyticsFormat.percent(0.87) == "87.0%")
        #expect(AnalyticsFormat.percent(1) == "100.0%")
        #expect(AnalyticsFormat.percent(1.5) == "1.5%")
        #expect(AnalyticsFormat.percent(0) == "0.0%")
        #expect(AnalyticsFormat.percent(.nan) == "0.0%")
    }

    @Test func compactNumbersUseOneFractionDigit() {
        #expect(AnalyticsFormat.compact(1234) == "1.2K")
        #expect(AnalyticsFormat.compact(12_345) == "12.3K")
        #expect(AnalyticsFormat.compact(2_500_000) == "2.5M")
        #expect(AnalyticsFormat.compact(999) == "999")
        #expect(AnalyticsFormat.compact(0) == "0")
        #expect(AnalyticsFormat.compact(.nan) == "0")
    }

    /// TimingChart.tsx formatDurationForChart: ms/s/m/h with one decimal below 10 units.
    @Test func durationsBranchAtTheWebThresholds() {
        #expect(AnalyticsFormat.durationChart(0) == "0ms")
        #expect(AnalyticsFormat.durationChart(999) == "999ms")
        #expect(AnalyticsFormat.durationChart(-5) == "0ms")
        #expect(AnalyticsFormat.durationChart(.nan) == "0ms")
        #expect(AnalyticsFormat.durationChart(1500) == "1.5s")
        #expect(AnalyticsFormat.durationChart(9500) == "9.5s")
        #expect(AnalyticsFormat.durationChart(59_999) == "60s")
        #expect(AnalyticsFormat.durationChart(90_000) == "1.5m")
        #expect(AnalyticsFormat.durationChart(600_000) == "10m")
        #expect(AnalyticsFormat.durationChart(3_600_000) == "1.0h")
        #expect(AnalyticsFormat.durationChart(36_000_000) == "10h")
    }

    @Test func tpsFormatsTwoFractionDigitsAndTheTokenSuffix() {
        #expect(AnalyticsFormat.metricValue(12.345, metric: .tps) == "12.35 tok/s")
        #expect(AnalyticsFormat.metricValue(.nan, metric: .tps) == "0.00 tok/s")
        #expect(AnalyticsFormat.metricValue(450, metric: .ttft) == "450ms")
        #expect(AnalyticsFormat.metricValue(90_000, metric: .duration) == "1.5m")
    }

    @Test func agentLabelsReadHeadlessSourcesAsBackground() {
        #expect(AnalyticsFormat.agentLabel("main") == "main")
        #expect(AnalyticsFormat.agentLabel("headless:workspace_status") == "workspace status (background)")
        #expect(AnalyticsFormat.agentLabel("headless:local-task") == "local task (background)")
        #expect(AnalyticsFormat.agentLabel("headless:") == "background")
    }

    @Test func projectNamesAreTheLastPathSegment() {
        #expect(AnalyticsFormat.projectDisplayName("/Users/mike/work/duo") == "duo")
        #expect(AnalyticsFormat.projectDisplayName("C:\\repo\\app") == "app")
        #expect(AnalyticsFormat.projectDisplayName("/solo") == "solo")
    }

    private let locale = Locale(identifier: "en_US_POSIX")

    @Test func bucketLabelsRenderWallTimeOrCalendarDay() {
        #expect(AnalyticsFormat.bucketLabel("2026-02-23T14:05", locale: locale) == "Feb 23, 2:05 PM")
        #expect(AnalyticsFormat.bucketLabel("2026-02-23 00:30", locale: locale) == "Feb 23, 12:30 AM")
        #expect(AnalyticsFormat.bucketLabel("2026-02-23T14:05:32", locale: locale) == "Feb 23, 2:05 PM")
        #expect(AnalyticsFormat.bucketLabel("2026-02-01", locale: locale) == "Feb 1")
        #expect(AnalyticsFormat.bucketLabel("not-a-date", locale: locale) == "not-a-date")
        #expect(AnalyticsFormat.bucketLabel("2026-02-30", locale: locale) == "2026-02-30")
    }

    @Test func weeklyBucketTooltipsRenderADateRange() {
        #expect(AnalyticsFormat.bucketTooltipLabel("2026-02-23", granularity: .week, locale: locale) == "Feb 23 – Mar 1")
        #expect(AnalyticsFormat.bucketTooltipLabel("2026-02-23", granularity: .day, locale: locale) == "Feb 23")
        #expect(AnalyticsFormat.bucketTooltipLabel("junk", granularity: .week, locale: locale) == "junk")
    }

    @Test func cachedBucketLabelsFollowTheRequestedLocale() {
        #expect(AnalyticsFormat.bucketLabel("2026-05-01", locale: locale) == "May 1")
        #expect(AnalyticsFormat.bucketLabel("2026-05-01", locale: Locale(identifier: "de_DE")) == "Mai 1")
        #expect(AnalyticsFormat.bucketLabel("2026-05-01", locale: locale) == "May 1")
    }
}