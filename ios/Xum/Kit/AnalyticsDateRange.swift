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

    private static let utc: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        return calendar
    }()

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
            let monthStart = utc.dateInterval(of: .month, for: now)?.start
            return AnalyticsDateRange(from: monthStart, to: nil, granularity: .day, filterTimeZone: "UTC")
        case .all:
            return AnalyticsDateRange(from: nil, to: nil, granularity: .week, filterTimeZone: timeZone)
        }
    }

    /// `from` is midnight UTC of the calendar day `days` before `now` in `timeZone` — the zone's
    /// calendar day, not the UTC one (dateRange.ts daysAgoInTimeZone).
    private static func daysAgo(_ days: Int, timeZone: String, granularity: AnalyticsGranularity, now: Date) -> AnalyticsDateRange {
        var local = utc
        local.timeZone = TimeZone(identifier: timeZone) ?? .gmt
        let today = utc.date(from: local.dateComponents([.year, .month, .day], from: now))
        return AnalyticsDateRange(
            from: today?.addingTimeInterval(TimeInterval(-days * 86_400)), to: nil,
            granularity: granularity, filterTimeZone: timeZone)
    }
}

/// The SQL time-filter placeholder users embed in saved-panel / SQL-explorer queries so the
/// dashboard's date-range selection applies to their own SQL (sqlTimeFilter.ts). Before execution
/// every placeholder is substituted with a predicate on the events `date` column, or `TRUE` for
/// "All", so a bare `WHERE <placeholder>` clause stays valid for every range selection.
enum AnalyticsTimeFilter {
    static let placeholder = "{{time_filter}}"

    private static let pattern = try! NSRegularExpression(pattern: #"\{\{\s*time_filter\s*\}\}"#, options: .caseInsensitive)

    /// The UTC calendar date of the boundary as a DuckDB DATE literal (sqlTimeFilter.ts).
    private static func literal(_ date: Date) -> String {
        "DATE '\(date.formatted(.iso8601.year().month().day()))'"
    }

    /// Builds the predicate for the dashboard's active date range; no bounds substitutes a
    /// tautology so `WHERE {{time_filter}}` remains valid SQL. An invalid boundary is dropped
    /// from the predicate (the web asserts on a NaN date; on iOS a bad boundary must never
    /// crash the app).
    static func predicate(from: Date?, to: Date?) -> String {
        var conditions: [String] = []
        if let from, from.timeIntervalSinceReferenceDate.isFinite {
            conditions.append("date >= \(literal(from))")
        }
        if let to, to.timeIntervalSinceReferenceDate.isFinite {
            conditions.append("date <= \(literal(to))")
        }
        return conditions.isEmpty ? "TRUE" : "(\(conditions.joined(separator: " AND ")))"
    }

    /// Replaces every time-filter placeholder in user SQL with the predicate.
    static func substitute(_ sql: String, _ predicate: String) -> String {
        let range = NSRange(sql.startIndex..., in: sql)
        return pattern.stringByReplacingMatches(in: sql, options: [], range: range, withTemplate: predicate)
    }
}