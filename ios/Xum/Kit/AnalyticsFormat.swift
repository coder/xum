import Foundation
import Synchronization

/// Number and bucket formatting for the analytics dashboard, mirroring
/// src/browser/features/Analytics/analyticsUtils.ts and TimingChart.tsx. Money and compact
/// numbers pin en-US exactly like the web's Intl constructors; threshold-based copy branches match
/// the web's helpers so both surfaces read the same numbers.
nonisolated enum AnalyticsFormat {
    private static let us = Locale(identifier: "en_US")

    static func usd(_ value: Double) -> String {
        guard value.isFinite else { return "$0.00" }
        return value.formatted(.currency(code: "USD").locale(us))
    }

    /// Axis ticks: $1 and above render as plain USD; below $1 the tick keeps two digits past the
    /// first non-zero one (analyticsUtils.ts formatUsdAxisTick).
    static func usdAxisTick(_ value: Double) -> String {
        guard value.isFinite, value != 0, abs(value) < 1 else { return usd(value) }
        let digits = min(20, Int(ceil(-log10(abs(value)))) + 2)
        return "$" + value.formatted(.number.locale(us).precision(.fractionLength(2...digits)))
    }

    /// Ratios <= 1 are fractions; larger values are assumed already percents
    /// (analyticsUtils.ts formatPercent).
    static func percent(_ value: Double) -> String {
        guard value.isFinite else { return "0.0%" }
        return String(format: "%.1f", value <= 1 ? value * 100 : value) + "%"
    }

    /// Intl "compact" notation, en-US, one fraction digit (analyticsUtils.ts formatCompactNumber):
    /// thousands get K, millions M, billions B; smaller numbers render plain.
    static func compact(_ value: Double) -> String {
        guard value.isFinite else { return "0" }
        let magnitude = abs(value)
        let (divisor, suffix): (Double, String) =
            magnitude >= 1_000_000_000 ? (1_000_000_000, "B")
            : magnitude >= 1_000_000 ? (1_000_000, "M")
            : magnitude >= 1000 ? (1000, "K") : (1, "")
        let scaled = value / divisor
        if suffix.isEmpty {
            return scaled == scaled.rounded() ? "\(Int(scaled))" : String(format: "%g", scaled)
        }
        var text = String(format: "%.1f", scaled)
        if text.hasSuffix(".0") { text.removeLast(2) }
        return text + suffix
    }

    /// TimingChart.tsx formatDurationForChart: ms/s/m/h with one decimal below 10 units.
    static func durationChart(_ milliseconds: Double) -> String {
        guard milliseconds.isFinite, milliseconds > 0 else { return "0ms" }
        if milliseconds < 1000 { return "\(Int(milliseconds.rounded()))ms" }
        let seconds = milliseconds / 1000
        if seconds < 10 { return oneDecimal(seconds) + "s" }
        if seconds < 60 { return "\(Int(seconds.rounded()))s" }
        let minutes = seconds / 60
        if minutes < 10 { return oneDecimal(minutes) + "m" }
        if minutes < 60 { return "\(Int(minutes.rounded()))m" }
        let hours = minutes / 60
        if hours < 10 { return oneDecimal(hours) + "h" }
        return "\(Int(hours.rounded()))h"
    }

    static func metricValue(_ value: Double, metric: AnalyticsTimingMetric) -> String {
        guard value.isFinite else { return metric == .tps ? "0.00 tok/s" : "0ms" }
        if metric == .tps { return String(format: "%.2f", value) + " tok/s" }
        return durationChart(value)
    }

    /// `headless:<source>` agents read as their source name with " (background)"
    /// (analyticsUtils.ts formatAgentLabel).
    static func agentLabel(_ source: String) -> String {
        guard source.hasPrefix("headless:") else { return source }
        let name = String(source.dropFirst("headless:".count))
            .replacingOccurrences(of: "[_-]+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        return name.isEmpty ? "background" : name + " (background)"
    }

    /// A project's display name is its last path segment (analyticsUtils.ts formatProjectDisplayName).
    static func projectDisplayName(_ path: String) -> String {
        let segments = path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).map(String.init)
        return segments.last ?? path
    }

    private static let timeComponentPattern = try! NSRegularExpression(pattern: "(?:^|[ T])[0-9]{2}:[0-9]{2}")
    // Keep only the last locale for each fixed pattern. Never reconfigure an in-use formatter.
    private static let bucketFormatters = Mutex<[String: DateFormatter]>([:])

    private static func utcFormatter(_ format: String, locale: Locale) -> DateFormatter {
        bucketFormatters.withLock { cache in
            if let formatter = cache[format], formatter.locale == locale { return formatter }
            let formatter = DateFormatter()
            formatter.locale = locale
            formatter.timeZone = .gmt
            formatter.dateFormat = format
            cache[format] = formatter
            return formatter
        }
    }

    /// Buckets contain wall time, not instants. Localizing a label must not shift the day or hour.
    static func bucketLabel(_ bucket: String, locale: Locale) -> String {
        let day = utcFormatter("MMM d", locale: locale)
        if timeComponentPattern.firstMatch(in: bucket, range: NSRange(bucket.startIndex..., in: bucket)) != nil {
            let stamp = bucket.replacingOccurrences(of: "T", with: " ")
            for format in ["yyyy-MM-dd HH:mm", "yyyy-MM-dd HH:mm:ss"] {
                if let date = utcFormatter(format, locale: locale).date(from: stamp) {
                    return day.string(from: date) + ", " + utcFormatter("h:mm a", locale: locale).string(from: date)
                }
            }
            return bucket
        }
        guard let date = utcFormatter("yyyy-MM-dd", locale: locale).date(from: bucket) else { return bucket }
        return day.string(from: date)
    }

    /// Weekly buckets render as a start-end range spanning the bucket's 7 days.
    static func bucketTooltipLabel(_ bucket: String, granularity: AnalyticsGranularity, locale: Locale) -> String {
        guard granularity == .week,
              let start = utcFormatter("yyyy-MM-dd", locale: locale).date(from: bucket) else {
            return bucketLabel(bucket, locale: locale)
        }
        let day = utcFormatter("MMM d", locale: locale)
        return day.string(from: start) + " – " + day.string(from: start.addingTimeInterval(6 * 86_400))
    }

    private static func oneDecimal(_ value: Double) -> String {
        String(format: "%.1f", value)
    }
}