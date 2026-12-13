import Foundation

/// The dashboard's date-range presets, mirroring src/browser/features/Analytics/dateRange.ts: a
/// calendar date in the selected zone becomes a UTC-midnight `from`, `to` stays open, and the
/// month preset always uses UTC calendar bounds (AI Gateway budgets run on the UTC month).
enum AnalyticsTimeRange: String, CaseIterable, Sendable {
    case days7 = "7d"
    case days30 = "30d"
    case days90 = "90d"
    case monthUTC = "month-utc"
    case all

    /// A persisted value the build does not know self-heals to the 30d shape (dateRange.ts).
    static func decodePersisted(_ raw: String?) -> AnalyticsTimeRange {
        raw.flatMap(Self.init(rawValue:)) ?? .days30
    }
}

enum AnalyticsGranularity: String, Sendable {
    case hour, day, week
}

struct AnalyticsDateRange: Equatable, Sendable {
    var from: Date?
    var to: Date?
    var granularity: AnalyticsGranularity
    /// The zone whose calendar dates `from` and `to` bound (dateRange.ts).
    var filterTimeZone: String

    static func compute(_ range: AnalyticsTimeRange, timeZone: String, now: Date) -> AnalyticsDateRange {
        switch range {
        case .days7:
            return daysAgo(6, timeZone: timeZone, granularity: .day, now: now)
        case .days30:
            return daysAgo(29, timeZone: timeZone, granularity: .day, now: now)
        case .days90:
            return daysAgo(89, timeZone: timeZone, granularity: .week, now: now)
        case .monthUTC:
            // AI Gateway budgets run on the UTC calendar month, so this range covers UTC dates
            // from the 1st in both time zone modes; only the spend chart's buckets follow the zone.
            var utc = Calendar(identifier: .gregorian)
            utc.timeZone = TimeZone(identifier: "UTC") ?? .gmt
            let monthStart = utc.date(from: DateComponents(
                timeZone: utc.timeZone, year: utc.component(.year, from: now),
                month: utc.component(.month, from: now), day: 1))
            return AnalyticsDateRange(from: monthStart, to: nil, granularity: .day, filterTimeZone: "UTC")
        case .all:
            return AnalyticsDateRange(from: nil, to: nil, granularity: .week, filterTimeZone: timeZone)
        }
    }

    /// `from` is midnight UTC of the calendar day `days` before `now` in `timeZone` — the zone's
    /// calendar day, not the UTC one (dateRange.ts daysAgoInTimeZone).
    private static func daysAgo(_ days: Int, timeZone: String, granularity: AnalyticsGranularity, now: Date) -> AnalyticsDateRange {
        guard let today = utcMidnight(dateKey(now, timeZone: timeZone)) else {
            return AnalyticsDateRange(from: nil, to: nil, granularity: granularity, filterTimeZone: timeZone)
        }
        return AnalyticsDateRange(
            from: today.addingTimeInterval(TimeInterval(-days * 86_400)), to: nil,
            granularity: granularity, filterTimeZone: timeZone)
    }

    private static func dateKey(_ date: Date, timeZone: String) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: timeZone) ?? .gmt
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }

    private static func utcMidnight(_ key: String) -> Date? {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.date(from: key)
    }
}