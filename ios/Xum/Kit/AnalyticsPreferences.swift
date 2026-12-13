import Foundation

/// The web analytics dashboard's three persisted filters (AnalyticsDashboard.tsx:88-93): the
/// phone and every web client share the server's `ui.analytics*` user preferences, so a change
/// made in either place shows in the other. Missing or unknown values fall back to the web's
/// defaults. The project filter is deliberately absent here: the web keeps it in per-mount
/// state, so it never outlives one dashboard view.
enum AnalyticsPreferences {
    static func timeRange(_ config: JSONValue?) -> AnalyticsTimeRange {
        AnalyticsTimeRange.decodePersisted(config?["userPreferences"]?["ui"]?["analyticsTimeRange"]?.string)
    }

    static func utcTimeMode(_ config: JSONValue?) -> Bool {
        config?["userPreferences"]?["ui"]?["analyticsTimeZoneMode"]?.string == "utc"
    }

    static func timingMetric(_ config: JSONValue?) -> AnalyticsTimingMetric {
        AnalyticsTimingMetric(rawValue: config?["userPreferences"]?["ui"]?["analyticsTimingMetric"]?.string ?? "") ?? .duration
    }
}